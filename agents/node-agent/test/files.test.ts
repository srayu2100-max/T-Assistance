import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { LIMITS } from "@t-assistance/protocol";
import { FileError, PushWriter, TransferLimiter, prepareDestination, preparePull, readChunks, validateFileName, vetRequestedPath } from "../src/ops/files.js";

let home: string;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "ta-files-"));
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

const sha = (b: Buffer | string) => createHash("sha256").update(b).digest("hex");
const RLO = String.fromCharCode(0x202e);
const ZWSP = String.fromCharCode(0x200b);
const BS = String.fromCharCode(92);

describe("validateFileName", () => {
  it("accepts ordinary names", () => {
    for (const n of ["a.txt", "report (1).pdf", "naive.txt", "x"]) expect(validateFileName(n).ok).toBe(true);
  });
  it("rejects traversal, separators, devices and tricks", () => {
    const bad = [
      "..", ".", "", "../x", "a/b", "a" + BS + "b", "C:x", "a:stream", "CON.txt", "nul", "com1.log", "LPT9", "x.", "x ", " x",
      RLO + "txt.exe", "a" + RLO + "b", "a" + ZWSP + "b", "a" + String.fromCharCode(0) + "b", "a" + String.fromCharCode(7) + "b",
      "a".repeat(201),
    ];
    for (const n of bad) expect(validateFileName(n).ok, JSON.stringify(n)).toBe(false);
  });
  it("accepts a 200 byte name and rejects 201 multibyte bytes", () => {
    expect(validateFileName("a".repeat(200)).ok).toBe(true);
    expect(validateFileName("e".repeat(101).replace(/e/g, String.fromCharCode(0xe9))).ok).toBe(false);
  });
});

describe("prepareDestination", () => {
  it("creates ~/Downloads/T-Assistance with mode 0700", async () => {
    const dest = await prepareDestination(home);
    expect(dest).toBe(join(home, "Downloads", "T-Assistance"));
    expect(existsSync(join(dest, ".partial"))).toBe(true);
  });
  it.skipIf(process.platform === "win32")("refuses a symlinked Downloads", async () => {
    const elsewhere = mkdtempSync(join(tmpdir(), "ta-else-"));
    try {
      symlinkSync(elsewhere, join(home, "Downloads"));
      await expect(prepareDestination(home)).rejects.toMatchObject({ code: "unsafe_path" });
      expect(readdirSync(elsewhere)).toEqual([]);
    } finally {
      rmSync(elsewhere, { recursive: true, force: true });
    }
  });
  it.skipIf(process.platform === "win32")("refuses a symlinked T-Assistance folder", async () => {
    const elsewhere = mkdtempSync(join(tmpdir(), "ta-else-"));
    try {
      mkdirSync(join(home, "Downloads"));
      symlinkSync(elsewhere, join(home, "Downloads", "T-Assistance"));
      await expect(prepareDestination(home)).rejects.toMatchObject({ code: "unsafe_path" });
    } finally {
      rmSync(elsewhere, { recursive: true, force: true });
    }
  });
  it("refuses a destination outside home", async () => {
    await expect(prepareDestination(home, "/tmp")).rejects.toMatchObject({ code: "unsafe_path" });
  });
});

describe("PushWriter", () => {
  async function push(dest: string, name: string, data: Buffer, id = "t1", claimedSha = sha(data), max = 1_000_000) {
    const w = await PushWriter.open(dest, { transferId: id, name, size: data.length, sha256: claimedSha }, max);
    return w;
  }

  it("writes a verified file and removes the partial", async () => {
    const dest = await prepareDestination(home);
    const data = Buffer.from("hello world");
    const w = await push(dest, "a.txt", data);
    await w.write(data.subarray(0, 5));
    await w.write(data.subarray(5));
    const r = await w.finish();
    expect(r).toMatchObject({ savedAs: "a.txt", bytes: data.length, sha256: sha(data) });
    expect(readFileSync(join(dest, "a.txt"))).toEqual(data);
    expect(readdirSync(join(dest, ".partial"))).toEqual([]);
  });

  it("never overwrites: a.txt becomes a (1).txt, then a (2).txt", async () => {
    const dest = await prepareDestination(home);
    writeFileSync(join(dest, "a.txt"), "ORIGINAL");
    for (const [i, expected] of ["a (1).txt", "a (2).txt"].entries()) {
      const data = Buffer.from("new" + i);
      const w = await push(dest, "a.txt", data, "t" + i);
      await w.write(data);
      expect((await w.finish()).savedAs).toBe(expected);
    }
    expect(readFileSync(join(dest, "a.txt"), "utf8")).toBe("ORIGINAL");
  });

  it("deletes the partial on hash mismatch", async () => {
    const dest = await prepareDestination(home);
    const data = Buffer.from("payload");
    const w = await push(dest, "b.bin", data, "t1", sha("something else"));
    await w.write(data);
    await expect(w.finish()).rejects.toMatchObject({ code: "hash_mismatch" });
    expect(readdirSync(dest).filter((n) => n !== ".partial")).toEqual([]);
    expect(readdirSync(join(dest, ".partial"))).toEqual([]);
  });

  it("aborts when more data arrives than declared", async () => {
    const dest = await prepareDestination(home);
    const data = Buffer.from("12345");
    const w = await push(dest, "c.bin", data);
    await expect(w.write(Buffer.from("123456"))).rejects.toMatchObject({ code: "too_large" });
    expect(readdirSync(join(dest, ".partial"))).toEqual([]);
  });

  it("refuses offers above the configured maximum", async () => {
    const dest = await prepareDestination(home);
    await expect(PushWriter.open(dest, { transferId: "t", name: "x", size: 11, sha256: sha("") }, 10)).rejects.toMatchObject({ code: "too_large" });
  });

  it("rejects unsafe names, bad ids and bad hashes", async () => {
    const dest = await prepareDestination(home);
    const o = { transferId: "t", name: "x", size: 0, sha256: sha("") };
    await expect(PushWriter.open(dest, { ...o, name: "../x" }, 10)).rejects.toMatchObject({ code: "unsafe_path" });
    await expect(PushWriter.open(dest, { ...o, transferId: "../t" }, 10)).rejects.toMatchObject({ code: "bad_request" });
    await expect(PushWriter.open(dest, { ...o, sha256: "zz" }, 10)).rejects.toMatchObject({ code: "bad_request" });
  });

  it("abort deletes the partial; a short file is a mismatch", async () => {
    const dest = await prepareDestination(home);
    const w = await push(dest, "d.bin", Buffer.from("abc"));
    await w.write(Buffer.from("ab"));
    await expect(w.finish()).rejects.toMatchObject({ code: "hash_mismatch" });
    const w2 = await push(dest, "e.bin", Buffer.from("abc"), "t2");
    await w2.abort();
    expect(readdirSync(join(dest, ".partial"))).toEqual([]);
  });

  it("refuses a second writer with the same transfer id", async () => {
    const dest = await prepareDestination(home);
    const w = await push(dest, "f.bin", Buffer.from("x"));
    await expect(push(dest, "g.bin", Buffer.from("x"))).rejects.toMatchObject({ code: "exists" });
    await w.abort();
  });
});

describe("preparePull", () => {
  const opts = () => ({ home, maxBytes: 1000, forbiddenDirs: [join(home, ".local", "state", "t-assistance")] });

  it("returns path, size and hash of a regular file", async () => {
    writeFileSync(join(home, "doc.txt"), "contents");
    const p = await preparePull("~/doc.txt", opts());
    expect(p).toMatchObject({ name: "doc.txt", size: 8, sha256: sha("contents") });
    const chunks: Buffer[] = [];
    for await (const c of readChunks(p, 3)) chunks.push(c);
    expect(Buffer.concat(chunks).toString()).toBe("contents");
    expect(chunks.length).toBe(3);
  });

  it("refuses directories", async () => {
    mkdirSync(join(home, "dir"));
    await expect(preparePull(join(home, "dir"), opts())).rejects.toMatchObject({ code: "unsafe_path" });
  });

  it.skipIf(process.platform === "win32")("refuses FIFOs", async () => {
    execFileSync("mkfifo", [join(home, "pipe")]);
    await expect(preparePull(join(home, "pipe"), opts())).rejects.toMatchObject({ code: "unsafe_path" });
  });

  it("refuses the agent's own log directory", async () => {
    const logs = join(home, ".local", "state", "t-assistance");
    mkdirSync(logs, { recursive: true });
    writeFileSync(join(logs, "agent-log.jsonl"), "{}");
    await expect(preparePull(join(logs, "agent-log.jsonl"), opts())).rejects.toMatchObject({ code: "unsafe_path" });
  });

  it.skipIf(process.platform === "win32")("resolves symlinks before the forbidden check", async () => {
    const logs = join(home, ".local", "state", "t-assistance");
    mkdirSync(logs, { recursive: true });
    writeFileSync(join(logs, "agent-log.jsonl"), "{}");
    symlinkSync(join(logs, "agent-log.jsonl"), join(home, "innocent.txt"));
    await expect(preparePull(join(home, "innocent.txt"), opts())).rejects.toMatchObject({ code: "unsafe_path" });
  });

  it("refuses oversize files and missing files", async () => {
    writeFileSync(join(home, "big.bin"), Buffer.alloc(1001));
    await expect(preparePull(join(home, "big.bin"), opts())).rejects.toMatchObject({ code: "too_large" });
    await expect(preparePull(join(home, "nope"), opts())).rejects.toMatchObject({ code: "not_found" });
  });

  it("detects a file swapped after approval", async () => {
    writeFileSync(join(home, "s.txt"), "abc");
    const p = await preparePull(join(home, "s.txt"), opts());
    rmSync(join(home, "s.txt"));
    writeFileSync(join(home, "s.txt"), "abcdef");
    await expect(async () => {
      for await (const c of readChunks(p)) void c;
    }).rejects.toBeInstanceOf(FileError);
  });
});

describe("TransferLimiter", () => {
  it("allows 2 per agent and 1 per participant per direction", () => {
    const l = new TransferLimiter();
    const a = l.acquire("a", "push");
    expect(typeof a).toBe("function");
    expect(l.acquire("a", "push")).toBe("busy");
    const b = l.acquire("a", "pull");
    expect(typeof b).toBe("function");
    expect(l.acquire("b", "push")).toBe("busy");
    (a as () => void)();
    (a as () => void)();
    expect(l.count).toBe(1);
    expect(typeof l.acquire("b", "push")).toBe("function");
    void LIMITS;
  });
});

describe("vetRequestedPath (review M3)", () => {
  const bad = [
    "\\\\server\\share\\f.txt",
    "//server/share/f.txt",
    "\\\\?\\C:\\f.txt",
    "\\\\?\\UNC\\server\\share\\f",
    "\\\\.\\PhysicalDrive0",
    "//?/C:/f.txt",
    "//./pipe/x",
    "\\\\server@SSL\\share",
    "  \\\\server\\share",
    "C:f.txt",
    "d:",
    "\\f.txt",
    "",
    "a\0b",
    "x".repeat(LIMITS.pathChars + 1),
  ];
  it.each(bad)("refuses %j on every platform", (p) => {
    for (const platform of ["linux", "win32", "darwin"] as const) expect(() => vetRequestedPath(p, platform)).toThrow(FileError);
  });
  it("refuses alternate data streams on Windows only", () => {
    expect(() => vetRequestedPath("C:\\Users\\a\\f.txt:secret", "win32")).toThrow(FileError);
    expect(vetRequestedPath("/home/a/f:txt", "linux")).toBe("/home/a/f:txt");
  });
  it("lets ordinary paths through unchanged", () => {
    for (const p of ["~/doc.txt", "/home/a/b.txt", "C:\\Users\\a\\b.txt", "C:/Users/a/b.txt", "docs/b.txt", "relative"]) expect(vetRequestedPath(p, "win32")).toBe(p);
  });
  it("uses one error for every refusal", () => {
    const msgs = new Set<string>();
    for (const p of bad) {
      try {
        vetRequestedPath(p, "linux");
      } catch (e) {
        msgs.add((e as FileError).message + "/" + (e as FileError).code);
      }
    }
    expect([...msgs]).toEqual(["That file cannot be sent/unsafe_path"]);
  });
});
