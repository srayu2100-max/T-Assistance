import { createHash } from "node:crypto";
import { constants as FS, type Stats } from "node:fs";
import fs from "node:fs/promises";
import { basename, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { LIMITS, type ErrorCode } from "@t-assistance/protocol";
import { defaultDownloadDir } from "../config.js";

export class FileError extends Error {
  constructor(
    readonly code: ErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "FileError";
  }
}

const RESERVED = /^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/i;
// C0, DEL, C1 controls; bidi controls; zero-width space / BOM / word joiner.

function hasBadChar(name: string): boolean {
  for (const ch of name) {
    const cp = ch.codePointAt(0) ?? 0;
    if (cp <= 0x1f || (cp >= 0x7f && cp <= 0x9f) || cp === 0x61c || (cp >= 0x200b && cp <= 0x200f) || (cp >= 0x202a && cp <= 0x202e) || cp === 0x2060 || (cp >= 0x2066 && cp <= 0x2069) || cp === 0xfeff) return true;
  }
  return false;
}

export type NameCheck = { ok: true; name: string } | { ok: false; reason: string };

/** Design 6.6 item 40. Rejected names fail with `unsafe_path`; nothing is silently rewritten. */
export function validateFileName(input: string): NameCheck {
  const name = input.normalize("NFC");
  if (name === "" || name === "." || name === "..") return { ok: false, reason: "empty or dot name" };
  if (/[/\\:]/.test(name)) return { ok: false, reason: "path separators and colons are not allowed" };
  if (hasBadChar(name)) return { ok: false, reason: "control or direction characters are not allowed" };
  if (name.startsWith(" ") || name.endsWith(" ") || name.endsWith(".")) return { ok: false, reason: "leading or trailing space, or trailing dot" };
  const stem = name.split(".")[0] ?? name;
  if (RESERVED.test(stem.trimEnd())) return { ok: false, reason: "reserved Windows device name" };
  if (Buffer.byteLength(name, "utf8") > LIMITS.fileNameBytes) return { ok: false, reason: "name is too long" };
  return { ok: true, name };
}

async function lstatOrUndefined(p: string): Promise<Stats | undefined> {
  try {
    return await fs.lstat(p);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw err;
  }
}

/**
 * Returns the receive directory (default ~/Downloads/T-Assistance), creating it
 * with mode 0700. Refuses if any component below home is a symlink or junction,
 * or if realpath(dest) is not inside realpath(home).
 */
export async function prepareDestination(home: string, downloadDir: string | null = null): Promise<string> {
  const dest = downloadDir ?? defaultDownloadDir(home);
  const rel = relative(resolve(home), resolve(dest));
  if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) throw new FileError("unsafe_path", "Destination is outside the home directory");
  let cur = resolve(home);
  for (const comp of rel.split(sep)) {
    cur = join(cur, comp);
    let st = await lstatOrUndefined(cur);
    if (!st) {
      await fs.mkdir(cur, { mode: 0o700 });
      st = await fs.lstat(cur);
    }
    if (st.isSymbolicLink()) throw new FileError("unsafe_path", "The receive folder (or a folder above it) is a link; refusing to use it");
    if (!st.isDirectory()) throw new FileError("unsafe_path", "The receive folder path is not a folder");
  }
  const homeReal = await fs.realpath(home);
  const destReal = await fs.realpath(dest);
  if (destReal !== join(homeReal, rel)) throw new FileError("unsafe_path", "The receive folder resolves outside the home directory");
  const partial = join(dest, ".partial");
  const pst = await lstatOrUndefined(partial);
  if (!pst) await fs.mkdir(partial, { mode: 0o700 });
  else if (pst.isSymbolicLink() || !pst.isDirectory()) throw new FileError("unsafe_path", "The partial folder is not a plain folder");
  return dest;
}

function suffixed(name: string, n: number): string {
  if (n === 0) return name;
  const ext = extname(name);
  const stem = ext && ext !== name ? name.slice(0, -ext.length) : name;
  return `${stem} (${n})${ext === name ? "" : ext}`;
}

export interface PushOffer {
  transferId: string;
  name: string;
  size: number;
  sha256: string;
}

export interface PushResult {
  savedAs: string;
  sha256: string;
  bytes: number;
}

/**
 * Receives one file. Bytes go to `<dest>/.partial/<transferId>.part` (flag `wx`),
 * are hashed while written, and the final name is claimed with `link` (fails on
 * EEXIST) so an existing file is never overwritten.
 */
export class PushWriter {
  private received = 0;
  private done = false;
  private readonly hash = createHash("sha256");

  private constructor(
    private readonly dest: string,
    private readonly partPath: string,
    private readonly handle: fs.FileHandle,
    readonly offer: PushOffer & { name: string },
    private readonly platform: NodeJS.Platform,
  ) {}

  static async open(dest: string, offer: PushOffer, maxBytes: number, platform: NodeJS.Platform = process.platform): Promise<PushWriter> {
    const nameCheck = validateFileName(offer.name);
    if (!nameCheck.ok) throw new FileError("unsafe_path", `File name refused: ${nameCheck.reason}`);
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(offer.transferId)) throw new FileError("bad_request", "Bad transfer id");
    if (!/^[0-9a-f]{64}$/.test(offer.sha256)) throw new FileError("bad_request", "Bad hash");
    if (!Number.isInteger(offer.size) || offer.size < 0) throw new FileError("bad_request", "Bad size");
    if (offer.size > maxBytes || offer.size > LIMITS.hardMaxFileBytes) throw new FileError("too_large", "File is larger than this computer accepts");
    const partPath = join(dest, ".partial", `${offer.transferId}.part`);
    let handle: fs.FileHandle;
    try {
      handle = await fs.open(partPath, "wx", 0o600);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "EEXIST") throw new FileError("exists", "A transfer with this id already exists");
      throw err;
    }
    return new PushWriter(dest, partPath, handle, { ...offer, name: nameCheck.name }, platform);
  }

  get bytesReceived(): number {
    return this.received;
  }

  async write(chunk: Uint8Array): Promise<void> {
    if (this.done) throw new FileError("session_ended", "Transfer already finished");
    if (this.received + chunk.length > this.offer.size) {
      await this.abort();
      throw new FileError("too_large", "More data than declared");
    }
    this.hash.update(chunk);
    try {
      await this.handle.write(chunk);
    } catch (err) {
      await this.abort();
      throw err;
    }
    this.received += chunk.length;
  }

  async finish(): Promise<PushResult> {
    if (this.done) throw new FileError("session_ended", "Transfer already finished");
    if (this.received !== this.offer.size) {
      await this.abort();
      throw new FileError("hash_mismatch", "File is shorter than declared");
    }
    const digest = this.hash.digest("hex");
    if (digest !== this.offer.sha256) {
      await this.abort();
      throw new FileError("hash_mismatch", "The received file does not match its checksum");
    }
    await this.handle.sync();
    await this.handle.close();
    this.done = true;
    let savedAs: string | undefined;
    try {
      for (let i = 0; i <= LIMITS.collisionSuffixMax; i++) {
        const candidate = suffixed(this.offer.name, i);
        if (Buffer.byteLength(candidate, "utf8") > LIMITS.fileNameBytes) throw new FileError("unsafe_path", "Name too long after adding a suffix");
        const target = join(this.dest, candidate);
        try {
          await fs.link(this.partPath, target);
          savedAs = candidate;
          break;
        } catch (err) {
          const code = (err as NodeJS.ErrnoException).code;
          if (code === "EEXIST") continue;
          if (code === "EPERM" || code === "ENOSYS" || code === "ENOTSUP" || code === "EXDEV" || code === "EOPNOTSUPP") {
            // Filesystem without hard links: an exclusive copy never overwrites either.
            try {
              await fs.copyFile(this.partPath, target, FS.COPYFILE_EXCL);
              savedAs = candidate;
              break;
            } catch (e2) {
              if ((e2 as NodeJS.ErrnoException).code === "EEXIST") continue;
              throw e2;
            }
          }
          throw err;
        }
      }
      if (!savedAs) throw new FileError("exists", "Too many files with this name");
    } finally {
      await fs.unlink(this.partPath).catch(() => undefined);
    }
    if (this.platform === "win32") {
      // Mark as downloaded from the internet zone so SmartScreen treats it as such (best effort).
      await fs.writeFile(join(this.dest, savedAs) + ":Zone.Identifier", "[ZoneTransfer]\r\nZoneId=3\r\n").catch(() => undefined);
    }
    return { savedAs, sha256: digest, bytes: this.received };
  }

  /** Cancel, revoke, error or session end: the partial file is deleted. */
  async abort(): Promise<void> {
    if (this.done) return;
    this.done = true;
    await this.handle.close().catch(() => undefined);
    await fs.unlink(this.partPath).catch(() => undefined);
  }
}

export interface PullPrepared {
  resolvedPath: string;
  name: string;
  size: number;
  sha256: string;
  dev: number;
  ino: number;
}

export interface PullOptions {
  home: string;
  maxBytes: number;
  /** Directories the agent itself uses (config, logs, device key); files inside are never offered. */
  forbiddenDirs: string[];
  /** Service mode: the file must lie inside this folder after every symlink is resolved (the signed-in person's home). */
  confineTo?: string;
}

function expandHome(p: string, home: string): string {
  if (p === "~") return home;
  if (p.startsWith("~/") || p.startsWith("~\\")) return join(home, p.slice(2));
  return isAbsolute(p) ? p : resolve(home, p);
}

/**
 * Purely textual vetting of a requested pull path. It runs BEFORE anything touches the filesystem and before
 * the employee is asked, so a hostile path can neither reach a network share (a Windows UNC path makes the
 * OS send the user's NTLM response to the named host) nor probe what exists. Refused on every platform:
 * `\\host\share`, `//host/share`, `\\?\` and `\\.\` (device and long-path namespaces), drive-relative
 * `C:foo`, NUL, and, on Windows, `:` anywhere but the drive letter (alternate data streams).
 */
export function vetRequestedPath(raw: string, platform: NodeJS.Platform = process.platform): string {
  const refuse = (): never => {
    throw new FileError("unsafe_path", "That file cannot be sent");
  };
  if (raw.length === 0 || raw.length > LIMITS.pathChars || raw.includes("\0")) return refuse();
  const p = raw.trim();
  if (p.startsWith("\\") || p.startsWith("//")) return refuse();
  if (/^[\\/]{2}/.test(p)) return refuse();
  if (p.includes("\\\\?\\") || p.includes("\\\\.\\") || p.includes("//?/") || p.includes("//./") || /[\\/]{2}[?.][\\/]/.test(p)) return refuse();
  if (/^[A-Za-z]:/.test(p) && !/^[A-Za-z]:[\\/]/.test(p)) return refuse(); // "C:foo" is relative to a per-drive cwd
  if (platform === "win32" && p.slice(2).includes(":")) return refuse();
  return p;
}

/**
 * Resolve and vet a path the technician asked for (design 6.6 item 43). Done
 * BEFORE the employee is asked, so the prompt shows the real path and size.
 */
export async function preparePull(requested: string, opts: PullOptions): Promise<PullPrepared> {
  if (requested.includes("\0")) throw new FileError("unsafe_path", "Invalid path");
  const candidate = expandHome(requested, opts.home);
  let real: string;
  try {
    real = await fs.realpath(candidate);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") throw new FileError("not_found", "No such file");
    throw new FileError("forbidden", "That path cannot be read");
  }
  if (opts.confineTo !== undefined) {
    let root: string;
    try {
      root = await fs.realpath(opts.confineTo);
    } catch {
      throw new FileError("unsafe_path", "The home folder cannot be resolved");
    }
    const rel = relative(root, real);
    if (rel === "" || rel === ".." || rel.startsWith(".." + sep) || isAbsolute(rel)) throw new FileError("unsafe_path", "That file is outside the signed-in person's home folder");
  }
  for (const dir of opts.forbiddenDirs) {
    let d = dir;
    try {
      d = await fs.realpath(dir);
    } catch {
      /* directory does not exist: compare the literal path */
    }
    if (real === d || real.startsWith(d + sep)) throw new FileError("unsafe_path", "That location belongs to the support agent and is never shared");
  }
  const st = await fs.stat(real);
  if (!st.isFile()) throw new FileError("unsafe_path", "Only regular files can be requested (not folders, devices or pipes)");
  try {
    await fs.access(real, FS.R_OK);
  } catch {
    throw new FileError("forbidden", "That file cannot be read");
  }
  if (st.size > opts.maxBytes || st.size > LIMITS.hardMaxFileBytes) throw new FileError("too_large", "File is larger than allowed");
  const hash = createHash("sha256");
  const fh = await fs.open(real, "r");
  try {
    const fst = await fh.stat();
    if (!fst.isFile() || fst.ino !== st.ino || fst.dev !== st.dev) throw new FileError("unsafe_path", "File changed while it was being checked");
    const buf = Buffer.allocUnsafe(64 * 1024);
    for (;;) {
      const { bytesRead } = await fh.read(buf, 0, buf.length, null);
      if (bytesRead === 0) break;
      hash.update(buf.subarray(0, bytesRead));
    }
  } finally {
    await fh.close();
  }
  return { resolvedPath: real, name: basename(real), size: st.size, sha256: hash.digest("hex"), dev: st.dev, ino: st.ino };
}

/** Stream a prepared file in chunks, re-checking that it is still the same file. */
export async function* readChunks(p: PullPrepared, chunkBytes: number = LIMITS.fileChunkBytes): AsyncGenerator<Buffer> {
  const fh = await fs.open(p.resolvedPath, "r");
  try {
    const st = await fh.stat();
    if (!st.isFile() || st.ino !== p.ino || st.dev !== p.dev || st.size !== p.size) {
      throw new FileError("unsafe_path", "The file changed after the employee approved it");
    }
    let sent = 0;
    while (sent < p.size) {
      const buf = Buffer.allocUnsafe(Math.min(chunkBytes, p.size - sent));
      const { bytesRead } = await fh.read(buf, 0, buf.length, sent);
      if (bytesRead === 0) throw new FileError("hash_mismatch", "The file got shorter while it was being sent");
      sent += bytesRead;
      yield buf.subarray(0, bytesRead);
    }
  } finally {
    await fh.close();
  }
}

/** At most 2 concurrent transfers per agent, 1 per participant per direction (design 6.6 item 44). */
export class TransferLimiter {
  private readonly active = new Set<string>();

  acquire(participantId: string, dir: "push" | "pull"): (() => void) | ErrorCode {
    const key = `${participantId}:${dir}`;
    if (this.active.size >= LIMITS.transfersPerAgent || this.active.has(key)) return "busy";
    this.active.add(key);
    let released = false;
    return () => {
      if (!released) {
        released = true;
        this.active.delete(key);
      }
    };
  }

  get count(): number {
    return this.active.size;
  }
}
