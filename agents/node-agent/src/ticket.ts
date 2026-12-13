// The one-time join ticket a downloaded support app carries (docs/design/v2-ways-to-help.md D-W6, checklist 58).
// Where it comes from: `<Resources>/join.json` inside the Mac bundle (added by Talio's Worker while it streamed the zip), or
// `<userdata>/pending-join.json` (written by the Windows launcher from the exe's trailer). Only `link` is ever read from it:
// it can never set serverUrl, a tenant or any other setting (the strict schema refuses extra keys). Next to it lives
// `state.json` (mode 0600): the hashes of used links (a bundle file cannot be deleted, so the app remembers) and the company's
// tenant key from the last link join, for a later code prompt.
import { createHash } from "node:crypto";
import { chmodSync, closeSync, constants, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { JOIN_FILE, JOIN_TICKET_MAX_BYTES, LIMITS, parseTicket } from "@t-assistance/protocol";

export const PENDING_FILE = "pending-join.json";
export const STATE_FILE = "state.json";
/** The environment variable in which the Windows launcher names this download's own file (never the token, never an argument). */
export const PENDING_ENV = "TA_PENDING_JOIN";
const PENDING_NAME_RE = /^pending-join-[0-9a-f]{16}\.json$/;
/** The file name from the launcher's environment variable, or undefined (absent or not exactly the expected shape: no path can get through). */
export function pendingNameFromEnv(env: Record<string, string | undefined> = process.env): string | undefined {
  const v = env[PENDING_ENV];
  return typeof v === "string" && PENDING_NAME_RE.test(v) ? v : undefined;
}
/** Review L6: the Mac ticket sits in the bundle's own Resources folder, next to the BUNDLED agent.config.json, whichever config file was chosen. */
export function bundleResourcesDir(bundledConfigFile: string): string { return dirname(bundledConfigFile); }

/** `%LOCALAPPDATA%\T-Assistance`, `~/Library/Application Support/T-Assistance`, `$XDG_STATE_HOME/t-assistance`. */
export function userDataDir(opts: { platform?: NodeJS.Platform; home: string; env?: Record<string, string | undefined> }): string {
  const platform = opts.platform ?? process.platform, env = opts.env ?? process.env;
  if (platform === "win32") return join(env.LOCALAPPDATA ?? join(opts.home, "AppData", "Local"), "T-Assistance");
  if (platform === "darwin") return join(opts.home, "Library", "Application Support", "T-Assistance");
  return join(env.XDG_STATE_HOME ?? join(opts.home, ".local", "state"), "t-assistance");
}

export const linkHash = (link: string): string => createHash("sha256").update(link).digest("hex");

interface State { v: 1; tenant?: string; usedLinks: string[] }
/** Strict: exactly these keys, nothing else (the file is the agent's own, but it is read back from disk). */
function parseState(x: unknown): State | null {
  if (!x || typeof x !== "object" || Array.isArray(x)) return null;
  const o = x as Record<string, unknown>;
  if (Object.keys(o).some((k) => k !== "v" && k !== "tenant" && k !== "usedLinks") || o.v !== 1) return null;
  if (!Array.isArray(o.usedLinks) || o.usedLinks.length > LIMITS.usedLinksKept || !o.usedLinks.every((h) => typeof h === "string" && /^[0-9a-f]{64}$/.test(h))) return null;
  if (o.tenant !== undefined && !(typeof o.tenant === "string" && /^[A-Za-z2-7]{16}$/.test(o.tenant))) return null;
  return { v: 1, usedLinks: o.usedLinks as string[], ...(o.tenant !== undefined ? { tenant: o.tenant as string } : {}) };
}

/** Reads at most `max` bytes of a regular file (a symbolic link or anything else is refused); null when absent or unfit. */
function readSmall(file: string, max: number): Uint8Array | null {
  try {
    if (!existsSync(file) || !lstatSync(file).isFile()) return null;
    const fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    try {
      const st = fstatSync(fd);
      if (!st.isFile() || st.size > max) return null;
      const buf = Buffer.alloc(st.size); let off = 0;
      while (off < st.size) { const n = readSync(fd, buf, off, st.size - off, off); if (n <= 0) break; off += n; }
      return new Uint8Array(buf.subarray(0, off));
    } finally { closeSync(fd); }
  } catch { return null; }
}

export interface TicketSourceOptions {
  /** The folder holding agent.config.json: on a Mac this is the bundle's Contents/Resources, where join.json sits. */
  resourcesDir: string;
  userDir: string;
  /** Review L2: this download's own pending file (`pending-join-<16 hex>.json`, from TA_PENDING_JOIN). Without it the old shared `pending-join.json` is read. */
  pendingName?: string;
  /** Local-log hook; never receives the token. */
  note?: (what: string) => void;
}

/** What AgentSession needs from the ticket: find it, remember it was used, and keep the tenant. */
export interface JoinTicketSource {
  /** The unused ticket, or null (no file, malformed, oversize, or its hash is in `usedLinks`). */
  current(): { link: string } | null;
  /** Record the hash as used and delete the pending file (a bundle's join.json stays, the hash is what counts). */
  consume(link: string): void;
  saveTenant(tenant: string): void;
  savedTenant(): string | undefined;
}

export class TicketStore implements JoinTicketSource {
  private state: State | undefined;
  constructor(private readonly o: TicketSourceOptions) {}
  private get stateFile() { return join(this.o.userDir, STATE_FILE); }
  private get pendingFile() { return join(this.o.userDir, this.o.pendingName && PENDING_NAME_RE.test(this.o.pendingName) ? this.o.pendingName : PENDING_FILE); }

  private load(): State {
    if (this.state) return this.state;
    const raw = readSmall(this.stateFile, 16 * 1024);
    let st: State = { v: 1, usedLinks: [] };
    if (raw) {
      let p: State | null = null;
      try { p = parseState(JSON.parse(new TextDecoder().decode(raw))); } catch { /* not JSON */ }
      if (p) st = p; else this.o.note?.("state.json ignored (not valid)");
    }
    return (this.state = st);
  }
  private save(): void {
    const st = this.load();
    mkdirSync(this.o.userDir, { recursive: true, mode: 0o700 });
    const tmp = `${this.stateFile}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(st) + "\n", { mode: 0o600 });
    try { chmodSync(tmp, 0o600); } catch { /* Windows */ }
    renameSync(tmp, this.stateFile);
  }

  /** Candidates in order: the file the Windows launcher wrote, then the Mac bundle's own. The first valid, unused one wins. */
  current(): { link: string } | null {
    for (const file of [this.pendingFile, join(this.o.resourcesDir, JOIN_FILE)]) {
      const what = file.endsWith(JOIN_FILE) ? JOIN_FILE : PENDING_FILE;   // the log names the kind of file, not the random name
      const raw = readSmall(file, JOIN_TICKET_MAX_BYTES);
      if (!raw) { if (existsSync(file)) this.o.note?.(`${what} ignored (oversize or not a plain file)`); continue; }
      const t = parseTicket(raw);
      if (!t) { this.o.note?.(`${what} ignored (not a valid ticket)`); continue; }
      if (this.load().usedLinks.includes(linkHash(t.link))) continue;
      return { link: t.link };
    }
    return null;
  }
  consume(link: string): void {
    const st = this.load(), h = linkHash(link);
    if (!st.usedLinks.includes(h)) st.usedLinks = [...st.usedLinks, h].slice(-LIMITS.usedLinksKept);
    this.save();
    rmSync(this.pendingFile, { force: true });
  }
  saveTenant(tenant: string): void {
    if (!/^[A-Za-z2-7]{16}$/.test(tenant)) return;
    const st = this.load();
    if (st.tenant === tenant) return;
    st.tenant = tenant; this.save();
  }
  savedTenant(): string | undefined { return this.load().tenant; }
}
