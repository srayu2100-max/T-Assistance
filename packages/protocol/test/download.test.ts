import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { crc32 as zcrc } from "node:zlib";
import { describe, expect, it } from "vitest";
import {
  JOIN_TICKET_MAX_BYTES, JoinTicketSchema, PKG_TRAILER_BYTES, PART_MAX_BYTES, crc32, decodePkgTrailer, decodeWinTrailer, encodePkgTrailer, encodeTicket, encodeWinTrailer,
  macMetaProblem, parseTicket, planParts, readZipDirectory, readZipEnd, zipAppendEntry, zipAppendProblem, type MacMeta,
} from "../src/download.js";

const L = "k7Qx_-Zr2Wm9AaBbCcDdEeFfGgHhIiJjKkLlMmNnOo".slice(0, 43).padEnd(43, "A");
const te = new TextEncoder(), td = new TextDecoder();

/** A small zip made by the real `zip` tool, like the package script's. */
function fixtureZip(): { file: string; bytes: Uint8Array; dir: string } {
  const dir = mkdtempSync(join(tmpdir(), "tadl-"));
  const app = join(dir, "src", "T-Assistance Agent.app", "Contents", "Resources");
  mkdirSync(app, { recursive: true });
  writeFileSync(join(app, "agent.config.json"), '{"transport":"talio"}\n');
  writeFileSync(join(app, "blob.bin"), Buffer.alloc(5000, 7));
  const file = join(dir, "f.zip");
  execFileSync("zip", ["-X", "-q", "-r", file, "T-Assistance Agent.app"], { cwd: join(dir, "src") });
  return { file, bytes: new Uint8Array(readFileSync(file)), dir };
}
const end = (b: Uint8Array) => readZipEnd(b.subarray(Math.max(0, b.length - 65_557)), b.length)!;

describe("join ticket", () => {
  it("is compact JSON of 60 bytes and round trips", () => {
    const t = encodeTicket(L);
    expect(td.decode(t)).toBe(`{"v":1,"link":"${L}"}`);
    expect(t.length).toBe(60);
    expect(parseTicket(t)).toEqual({ v: 1, link: L });
  });
  it("refuses a link of the wrong shape", () => {
    expect(() => encodeTicket(L.slice(1))).toThrow();
    expect(() => encodeTicket(L + "A")).toThrow();
    expect(() => encodeTicket(L.slice(1) + "+")).toThrow();
  });
  it("ignores oversize, extra keys (serverUrl, tenant), other versions and non JSON", () => {
    expect(parseTicket(te.encode(`{"v":1,"link":"${L}","serverUrl":"https://evil.example"}`))).toBeNull();
    expect(parseTicket(te.encode(`{"v":1,"link":"${L}","tenant":"AAAAAAAAAAAAAAAA"}`))).toBeNull();
    expect(parseTicket(te.encode(`{"v":2,"link":"${L}"}`))).toBeNull();
    expect(parseTicket(te.encode(`{"v":1,"link":"short"}`))).toBeNull();
    expect(parseTicket(te.encode("not json"))).toBeNull();
    expect(parseTicket(new Uint8Array(0))).toBeNull();
    expect(parseTicket(te.encode(`{"v":1,"link":"${L}"}` + " ".repeat(JOIN_TICKET_MAX_BYTES)))).toBeNull();
    expect(JoinTicketSchema.safeParse({ v: 1, link: L }).success).toBe(true);
  });
});

describe("crc32", () => {
  it("equals node:zlib's", () => {
    for (const s of ["", "a", "123456789", L, "x".repeat(4096)]) expect(crc32(te.encode(s))).toBe(zcrc(Buffer.from(s)));
    const rnd = new Uint8Array(70_000).map((_, i) => (i * 31 + 7) & 255);
    expect(crc32(rnd)).toBe(zcrc(Buffer.from(rnd)));
  });
});

describe("Windows trailers", () => {
  it("the join trailer round trips at the end of a file", () => {
    const body = new Uint8Array(1000).fill(9), tr = encodeWinTrailer(encodeTicket(L));
    const file = new Uint8Array(body.length + tr.length); file.set(body); file.set(tr, body.length);
    const got = decodeWinTrailer(file.subarray(file.length - 600), file.length)!;
    expect(parseTicket(got.ticket)).toEqual({ v: 1, link: L });
    expect(got.bodyEnd).toBe(body.length);
  });
  it("a file without the trailer, or with a lying length, is not parsed", () => {
    const plain = new Uint8Array(200).fill(1);
    expect(decodeWinTrailer(plain, 200)).toBeNull();
    const bad = encodeWinTrailer(encodeTicket(L)); new DataView(bad.buffer).setUint32(60, 9999, true);
    expect(decodeWinTrailer(bad, bad.length)).toBeNull();
  });
  it("the package trailer round trips and has its fixed size", () => {
    const sha = new Uint8Array(32).map((_, i) => i);
    const t = encodePkgTrailer(123_456, 7_890_123, sha);
    expect(t.length).toBe(PKG_TRAILER_BYTES);
    const d = decodePkgTrailer(t)!;
    expect(d.payloadOffset).toBe(123_456); expect(d.payloadLen).toBe(7_890_123); expect([...d.sha256]).toEqual([...sha]);
    expect(decodePkgTrailer(new Uint8Array(PKG_TRAILER_BYTES))).toBeNull();
    expect(() => encodePkgTrailer(1, 1, new Uint8Array(31))).toThrow();
  });
});

describe("zipAppendEntry", () => {
  it("builds a zip the real unzip accepts, with the new entry and every old entry unchanged", () => {
    const { file, bytes, dir } = fixtureZip();
    try {
      const e = end(bytes);
      expect(zipAppendProblem(e, bytes.length)).toBeNull();
      const name = "T-Assistance Agent.app/Contents/Resources/join.json", json = encodeTicket(L);
      const a = zipAppendEntry({ cdOffset: e.cdOffset, cdSize: e.cdSize, entries: e.entries, dosTime: 0x6000, dosDate: 0x5a21 }, name, json);
      const out = new Uint8Array(a.total); let p = 0;
      for (const part of [bytes.subarray(0, e.cdOffset), a.head, bytes.subarray(e.cdOffset, e.cdOffset + e.cdSize), a.tail]) { out.set(part, p); p += part.length; }
      expect(p).toBe(a.total);
      const out2 = join(dir, "out.zip"); writeFileSync(out2, out);
      execFileSync("unzip", ["-tq", out2]);
      const ex = join(dir, "ex"); mkdirSync(ex); execFileSync("unzip", ["-q", out2, "-d", ex]);
      expect(readFileSync(join(ex, name), "utf8")).toBe(`{"v":1,"link":"${L}"}`);
      // the pure reader agrees: one more entry, correct CRC, old entries byte-identical records
      const e2 = end(out); expect(e2.entries).toBe(e.entries + 1); expect(zipAppendProblem(e2, out.length)).toBeNull();
      const list = readZipDirectory(out.subarray(e2.cdOffset, e2.cdOffset + e2.cdSize), e2.entries);
      const mine = list.find((x) => x.name === name)!;
      expect(mine.crc).toBe(zcrc(Buffer.from(json))); expect(mine.size).toBe(json.length); expect(mine.method).toBe(0); expect(mine.localOffset).toBe(e.cdOffset);
      const old = readZipDirectory(bytes.subarray(e.cdOffset, e.cdOffset + e.cdSize), e.entries);
      expect(list.slice(0, old.length)).toEqual(old);
      expect(Buffer.from(out.subarray(0, e.cdOffset)).equals(Buffer.from(bytes.subarray(0, e.cdOffset)))).toBe(true);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  it("total length is known before the first byte: cdOffset + 30 + k + n + cdSize + 46 + k + 22", () => {
    const m = { cdOffset: 1000, cdSize: 300, entries: 4, dosTime: 0, dosDate: 0x21 }, name = "a/join.json", n = 60, k = name.length;
    expect(zipAppendEntry(m, name, new Uint8Array(n)).total).toBe(1000 + 30 + k + n + 300 + 46 + k + 22);
  });
  it("refuses bad names and a zip that is too full", () => {
    const m = { cdOffset: 10, cdSize: 10, entries: 1, dosTime: 0, dosDate: 0 };
    expect(() => zipAppendEntry(m, "../x", new Uint8Array(1))).toThrow();
    expect(() => zipAppendEntry(m, "/x", new Uint8Array(1))).toThrow();
    expect(() => zipAppendEntry(m, "", new Uint8Array(1))).toThrow();
    expect(() => zipAppendEntry({ ...m, entries: 65_534 }, "x", new Uint8Array(1))).toThrow();
  });
  it("the package script's refusals: zip64, a comment, 65 535 entries, 4 GiB", () => {
    const base = { cdOffset: 100, cdSize: 50, entries: 3, commentLength: 0, zip64: false, endOffset: 150 };
    expect(zipAppendProblem(base, 172)).toBeNull();
    expect(zipAppendProblem({ ...base, zip64: true }, 172)).toMatch(/zip64/);
    expect(zipAppendProblem({ ...base, commentLength: 4 }, 176)).toMatch(/comment/);
    expect(zipAppendProblem({ ...base, entries: 65_535 }, 172)).toMatch(/65 535/);
    expect(zipAppendProblem(base, 4 * 1024 ** 3)).toMatch(/4 GiB/);
    expect(zipAppendProblem(null, 0)).toMatch(/no zip end/);
  });
  it("readZipEnd sees a zip64 locator and a comment", () => {
    const { bytes, dir } = fixtureZip();
    try {
      expect(end(bytes).commentLength).toBe(0);
      const withComment = new Uint8Array(bytes.length + 3); withComment.set(bytes); withComment.set([1, 2, 3], bytes.length);
      new DataView(withComment.buffer).setUint16(bytes.length - 2, 3, true);
      expect(end(withComment).commentLength).toBe(3);
      const loc = new Uint8Array(bytes.length + 20), at = bytes.length - 22; loc.set(bytes.subarray(0, at)); new DataView(loc.buffer).setUint32(at, 0x07064b50, true); loc.set(bytes.subarray(at), at + 20);
      expect(end(loc).zip64).toBe(true);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

describe("parts", () => {
  it("planParts ends the data parts at cdOffset and gives the directory its own part", () => {
    const M = 24 * 1024 * 1024, total = 3 * M + 1234 + 300 + 22, cd = 3 * M + 1234;
    const plan = planParts(total, cd);
    expect(plan.map((x) => x.role)).toEqual(["data", "data", "data", "data", "cd", "end"]);
    expect(plan.every((x) => x.end - x.start <= PART_MAX_BYTES)).toBe(true);
    expect(plan[3]).toEqual({ start: 3 * M, end: cd, role: "data" }); expect(plan[4]).toEqual({ start: cd, end: total - 22, role: "cd" }); expect(plan[5]).toEqual({ start: total - 22, end: total, role: "end" });
    expect(planParts(50, null, 20).map((x) => x.end - x.start)).toEqual([20, 20, 10]);
  });
  it("macMetaProblem catches parts that do not add up", () => {
    const h = "0".repeat(64);
    const ok: MacMeta = { file: "f", size: 1000 + 200 + 22, sha256: h, cdOffset: 1000, cdSize: 200, entries: 3, joinPath: "a/join.json", dosTime: 0, dosDate: 0,
      parts: [{ name: "d0", size: 1000, sha256: h, role: "data" }, { name: "cd", size: 200, sha256: h, role: "cd" }, { name: "end", size: 22, sha256: h, role: "end" }] };
    expect(macMetaProblem(ok)).toBeNull();
    expect(macMetaProblem({ ...ok, cdOffset: 999 })).toMatch(/cdOffset/);
    expect(macMetaProblem({ ...ok, parts: [ok.parts[1]!, ok.parts[0]!, ok.parts[2]!] })).not.toBeNull();
    expect(macMetaProblem({ ...ok, parts: ok.parts.slice(0, 2) })).toMatch(/end record/);
    expect(macMetaProblem({ ...ok, size: 5 })).toMatch(/size/);
  });
});
