import { z } from "zod";

/**
 * How a downloaded support app carries its one-time join link (docs/design/v2-ways-to-help.md D-W3, D-W5, D-W6).
 * PURE: bytes in, bytes out; no I/O, no clock, no Node or Worker APIs. The very same file is used by Talio's Cloudflare Worker
 * (vendored; it appends the ticket while it streams the stored package), by the package script (which writes the numbers the
 * Worker needs) and by the agent (which reads the ticket).
 *
 * Mac: the zip holds `T-Assistance Agent.app`; the Worker adds ONE small stored entry, `<app>/Contents/Resources/join.json`, by
 * streaming the stored bytes up to the central directory, the new entry, the stored central directory, one new directory record
 * and a new end record (`zipAppendEntry`). Windows: the release exe is `[launcher][agent zip][package trailer]`; the Worker
 * appends `[join.json][u32 length]["TAJOIN01"]`.
 */

export const JOIN_FILE = "join.json";
export const WIN_JOIN_MAGIC = "TAJOIN01";
export const WIN_PKG_MAGIC = "TAPKG001";
/** The link token: 32 random bytes, base64url. */
export const LINK_RE = /^[A-Za-z0-9_-]{43}$/;
export const JOIN_TICKET_MAX_BYTES = 512;
/** Static assets are capped at 25 MiB a file; parts stay below that. */
export const PART_MAX_BYTES = 24 * 1024 * 1024;
export const ZIP_MAX_ENTRIES = 65_534;

/** `{ v: 1, link }` and nothing else: the ticket can never carry a server address or any other setting (checklist 58). */
export const JoinTicketSchema = z.object({ v: z.literal(1), link: z.string().regex(LINK_RE) }).strict();
export type JoinTicket = z.infer<typeof JoinTicketSchema>;

const te = new TextEncoder();
const td = new TextDecoder("utf-8", { fatal: true });

/** The compact JSON written into the file, `{"v":1,"link":"<L>"}` (60 bytes). Throws on a link that does not match the token shape. */
export function encodeTicket(link: string): Uint8Array {
  if (!LINK_RE.test(link)) throw new Error("not a link token");
  return te.encode(JSON.stringify({ v: 1, link }));
}
/** Reads a ticket file. Anything oversized, not UTF-8 JSON, with extra keys or a malformed link is refused (null). */
export function parseTicket(bytes: Uint8Array): JoinTicket | null {
  if (bytes.length === 0 || bytes.length > JOIN_TICKET_MAX_BYTES) return null;
  try {
    const r = JoinTicketSchema.safeParse(JSON.parse(td.decode(bytes)));
    return r.success ? r.data : null;
  } catch { return null; }
}

// ------------------------------------------------------------------ crc32
let TABLE: Uint32Array | undefined;
export function crc32(bytes: Uint8Array): number {
  if (!TABLE) {
    TABLE = new Uint32Array(256);
    for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; TABLE[n] = c >>> 0; }
  }
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) c = TABLE[(c ^ bytes[i]!) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

const view = (b: Uint8Array) => new DataView(b.buffer, b.byteOffset, b.byteLength);
const ascii = (s: string) => Uint8Array.from(s, (c) => c.charCodeAt(0));
const eqBytes = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((x, i) => x === b[i]);
const u64 = (v: DataView, o: number): number => { const n = v.getBigUint64(o, true); if (n > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error("number too large"); return Number(n); };

// ------------------------------------------------------------------ Windows trailers
/** `[ticket][u32 little-endian length]["TAJOIN01"]`: what the Worker appends after the last byte of the exe. */
export function encodeWinTrailer(ticket: Uint8Array): Uint8Array {
  const out = new Uint8Array(ticket.length + 4 + 8);
  out.set(ticket, 0); view(out).setUint32(ticket.length, ticket.length, true); out.set(ascii(WIN_JOIN_MAGIC), ticket.length + 4);
  return out;
}
/** Looks for the join trailer at the end of `tail` (the last bytes of the file, at least 12 + 512). `bodyEnd` is how many bytes of the file come before it. */
export function decodeWinTrailer(tail: Uint8Array, fileSize: number): { ticket: Uint8Array; bodyEnd: number } | null {
  if (tail.length < 12 || !eqBytes(tail.subarray(tail.length - 8), ascii(WIN_JOIN_MAGIC))) return null;
  const n = view(tail).getUint32(tail.length - 12, true);
  if (n > JOIN_TICKET_MAX_BYTES || n + 12 > tail.length || n + 12 > fileSize) return null;
  return { ticket: tail.subarray(tail.length - 12 - n, tail.length - 12), bodyEnd: fileSize - 12 - n };
}
export const PKG_TRAILER_BYTES = 8 + 8 + 8 + 32;
/** The release exe's own trailer: `"TAPKG001", u64 payloadOffset, u64 payloadLen, 32-byte SHA-256 of the payload` (little endian). */
export function encodePkgTrailer(payloadOffset: number, payloadLen: number, sha256: Uint8Array): Uint8Array {
  if (sha256.length !== 32) throw new Error("sha256 must be 32 bytes");
  const out = new Uint8Array(PKG_TRAILER_BYTES), v = view(out);
  out.set(ascii(WIN_PKG_MAGIC), 0); v.setBigUint64(8, BigInt(payloadOffset), true); v.setBigUint64(16, BigInt(payloadLen), true); out.set(sha256, 24);
  return out;
}
export function decodePkgTrailer(last: Uint8Array): { payloadOffset: number; payloadLen: number; sha256: Uint8Array } | null {
  if (last.length < PKG_TRAILER_BYTES) return null;
  const t = last.subarray(last.length - PKG_TRAILER_BYTES);
  if (!eqBytes(t.subarray(0, 8), ascii(WIN_PKG_MAGIC))) return null;
  try { const v = view(t); return { payloadOffset: u64(v, 8), payloadLen: u64(v, 16), sha256: t.slice(24, 56) }; } catch { return null; }
}

// ------------------------------------------------------------------ zip
export interface ZipEnd { cdOffset: number; cdSize: number; entries: number; commentLength: number; zip64: boolean; endOffset: number }
/**
 * Reads the end record from the LAST bytes of a zip (`tail`; give at least 22 and up to 65 557 bytes) whose total size is
 * `fileSize`. Returns null when none is found. `zip64` is true when a zip64 locator sits before it or a field is saturated.
 */
export function readZipEnd(tail: Uint8Array, fileSize: number): ZipEnd | null {
  const v = view(tail);
  for (let i = tail.length - 22; i >= 0; i--) {
    if (v.getUint32(i, true) !== 0x06054b50) continue;
    const commentLength = v.getUint16(i + 20, true);
    if (i + 22 + commentLength !== tail.length) continue;
    const entries = v.getUint16(i + 10, true), cdSize = v.getUint32(i + 12, true), cdOffset = v.getUint32(i + 16, true);
    const zip64 = entries === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff || (i >= 20 && v.getUint32(i - 20, true) === 0x07064b50);
    return { cdOffset, cdSize, entries, commentLength, zip64, endOffset: fileSize - tail.length + i };
  }
  return null;
}
/** Why a zip cannot take an appended entry (the package script refuses to publish it), or null when it can. */
export function zipAppendProblem(end: ZipEnd | null, fileSize: number): string | null {
  if (!end) return "no zip end record";
  if (end.zip64) return "the zip uses zip64";
  if (end.commentLength !== 0) return "the zip has a comment";
  if (end.entries >= 65_535) return "the zip has 65 535 entries or more";
  if (fileSize >= 4 * 1024 ** 3) return "the zip is 4 GiB or larger";
  if (end.cdOffset + end.cdSize !== end.endOffset) return "the central directory does not end where the end record starts";
  return null;
}
export interface ZipEntry { name: string; method: number; crc: number; compressedSize: number; size: number; localOffset: number; flags: number }
/** The pure reader: lists the central directory records of `cd` (exactly the bytes [cdOffset, cdOffset + cdSize) of the zip). */
export function readZipDirectory(cd: Uint8Array, entries: number): ZipEntry[] {
  const v = view(cd), out: ZipEntry[] = []; let p = 0;
  for (let n = 0; n < entries; n++) {
    if (p + 46 > cd.length || v.getUint32(p, true) !== 0x02014b50) throw new Error("bad central directory record");
    const nameLen = v.getUint16(p + 28, true), extra = v.getUint16(p + 30, true), comment = v.getUint16(p + 32, true);
    if (p + 46 + nameLen > cd.length) throw new Error("bad central directory record");
    out.push({ flags: v.getUint16(p + 8, true), method: v.getUint16(p + 10, true), crc: v.getUint32(p + 16, true), compressedSize: v.getUint32(p + 20, true), size: v.getUint32(p + 24, true), localOffset: v.getUint32(p + 42, true), name: td.decode(cd.subarray(p + 46, p + 46 + nameLen)) });
    p += 46 + nameLen + extra + comment;
  }
  if (p !== cd.length) throw new Error("central directory has trailing bytes");
  return out;
}

export interface ZipAppendMeta { cdOffset: number; cdSize: number; entries: number; dosTime: number; dosDate: number }
export interface ZipAppend {
  /** Written right after `[0, cdOffset)` of the stored zip: the new local header and the entry's bytes. */
  head: Uint8Array;
  /** Written right after the stored central directory: the new directory record and the new end record. */
  tail: Uint8Array;
  /** The exact length of the whole answer. */
  total: number;
}
/** One stored (method 0) UTF-8 entry appended to a zip, see the module comment. `name` has no slash at the start and no "..". */
export function zipAppendEntry(meta: ZipAppendMeta, name: string, bytes: Uint8Array): ZipAppend {
  const nm = te.encode(name), k = nm.length, n = bytes.length;
  if (!k || k > 1024 || name.startsWith("/") || name.split("/").includes("..")) throw new Error("bad entry name");
  if (meta.entries >= 65_534 || meta.cdOffset + 30 + k + n + meta.cdSize + 68 + 2 * k >= 0xffffffff) throw new Error("zip too large for this append");
  const crc = crc32(bytes);
  const head = new Uint8Array(30 + k + n), h = view(head);
  h.setUint32(0, 0x04034b50, true); h.setUint16(4, 20, true); h.setUint16(6, 0x0800, true); h.setUint16(8, 0, true);
  h.setUint16(10, meta.dosTime, true); h.setUint16(12, meta.dosDate, true); h.setUint32(14, crc, true); h.setUint32(18, n, true); h.setUint32(22, n, true);
  h.setUint16(26, k, true); h.setUint16(28, 0, true); head.set(nm, 30); head.set(bytes, 30 + k);
  const tail = new Uint8Array(46 + k + 22), t = view(tail);
  t.setUint32(0, 0x02014b50, true); t.setUint16(4, 0x031e, true); t.setUint16(6, 20, true); t.setUint16(8, 0x0800, true); t.setUint16(10, 0, true);
  t.setUint16(12, meta.dosTime, true); t.setUint16(14, meta.dosDate, true); t.setUint32(16, crc, true); t.setUint32(20, n, true); t.setUint32(24, n, true);
  t.setUint16(28, k, true); t.setUint16(30, 0, true); t.setUint16(32, 0, true); t.setUint16(34, 0, true); t.setUint16(36, 0, true);
  t.setUint32(38, ((0o100644 << 16) >>> 0), true); t.setUint32(42, meta.cdOffset, true); tail.set(nm, 46);
  const e = 46 + k;
  t.setUint32(e, 0x06054b50, true); t.setUint16(e + 4, 0, true); t.setUint16(e + 6, 0, true); t.setUint16(e + 8, meta.entries + 1, true); t.setUint16(e + 10, meta.entries + 1, true);
  t.setUint32(e + 12, meta.cdSize + 46 + k, true); t.setUint32(e + 16, meta.cdOffset + 30 + k + n, true); t.setUint16(e + 20, 0, true);
  return { head, tail, total: meta.cdOffset + head.length + meta.cdSize + tail.length };
}

// ------------------------------------------------------------------ the per-release numbers (written by scripts/package-agent.mjs)
export interface PartInfo { name: string; size: number; sha256: string }
export interface MacMeta {
  file: string; size: number; sha256: string; cdOffset: number; cdSize: number; entries: number; joinPath: string; dosTime: number; dosDate: number;
  /** `data` parts end exactly at cdOffset; `cd` holds the central directory (cdSize bytes); `end` is the old 22-byte end record (only the plain download pipes it). */
  parts: Array<PartInfo & { role: "data" | "cd" | "end" }>;
}
export interface WinMeta { file: string; size: number; sha256: string; parts: PartInfo[] }

/**
 * The split of a file into parts of at most `max` bytes. For a Mac zip (`cdOffset` given) the data parts end exactly at `cdOffset`, the central
 * directory is its own part and the 22-byte end record another: the token download pipes the directory but not the old end record (it writes
 * its own), while the plain download pipes all of them.
 */
export function planParts(total: number, cdOffset: number | null, max = PART_MAX_BYTES, endLen = 22): Array<{ start: number; end: number; role: "data" | "cd" | "end" }> {
  const out: Array<{ start: number; end: number; role: "data" | "cd" | "end" }> = [];
  const dataEnd = cdOffset ?? total;
  for (let s = 0; s < dataEnd; s += max) out.push({ start: s, end: Math.min(dataEnd, s + max), role: "data" });
  if (cdOffset !== null) {
    const cdEnd = total - endLen;
    if (cdEnd - cdOffset > max || cdEnd < cdOffset) throw new Error("the central directory is larger than one part");
    out.push({ start: cdOffset, end: cdEnd, role: "cd" }, { start: cdEnd, end: total, role: "end" });
  }
  return out;
}
/** Sanity check of a Mac meta before the Worker trusts it: the parts add up and the data parts end at cdOffset. */
export function macMetaProblem(m: MacMeta): string | null {
  const data = m.parts.filter((p) => p.role === "data"), cd = m.parts.filter((p) => p.role === "cd"), end = m.parts.filter((p) => p.role === "end");
  if (cd.length !== 1 || cd[0]!.size !== m.cdSize) return "the central directory is not exactly one part";
  if (end.length !== 1 || end[0]!.size !== 22) return "the end record is not exactly one 22-byte part";
  if (data.reduce((a, p) => a + p.size, 0) !== m.cdOffset) return "the data parts do not end at cdOffset";
  if (m.parts.some((p) => p.size > PART_MAX_BYTES || p.size < 1)) return "a part is empty or larger than 24 MiB";
  if (m.parts.length > 8) return "more than 8 parts";
  const order = m.parts.map((p) => p.role).join(",");
  if (!/^(data,)+cd,end$/.test(order)) return "parts are not in order (data..., cd, end)";
  if (m.cdOffset + m.cdSize + 22 !== m.size) return "size does not match the end record";
  if (m.parts.reduce((a, p) => a + p.size, 0) !== m.size) return "parts do not add up to the size";
  return null;
}
