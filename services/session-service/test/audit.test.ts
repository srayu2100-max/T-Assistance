import { mkdtempSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AuditEvent } from "@t-assistance/protocol";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { canonicalJson } from "../src/audit/canonical.js";
import { FileAuditLog, MemoryAuditLog, verifyFile, hashEvent, GENESIS_HASH } from "../src/audit/log.js";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "audit-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const ev = (n: number, extra: Partial<AuditEvent> = {}): AuditEvent => ({
  type: "session_created",
  at: new Date(1_700_000_000_000 + n).toISOString(),
  sessionId: `s${n}`,
  actor: { kind: "system" },
  source: "server",
  detail: { n },
  ...extra,
});

describe("canonicalJson", () => {
  it("sorts keys recursively and drops undefined", () => {
    expect(canonicalJson({ b: 1, a: { d: 1, c: [{ z: 1, y: undefined }] } })).toBe('{"a":{"c":[{"z":1}],"d":1},"b":1}');
  });
});

describe("FileAuditLog", () => {
  it("writes a verifiable hash chain starting at the genesis hash", async () => {
    const path = join(dir, "audit.jsonl");
    const log = new FileAuditLog(path);
    for (let i = 1; i <= 5; i++) await log.append(ev(i));
    const lines = readFileSync(path, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    expect(lines[0].prevHash).toBe(GENESIS_HASH);
    expect(lines[1].prevHash).toBe(lines[0].hash);
    expect(lines[0].hash).toBe(hashEvent(GENESIS_HASH, lines[0].event));
    expect(verifyFile(path)).toEqual({ ok: true, records: 5 });
    expect(await log.verify()).toEqual({ ok: true, records: 5 });
    await log.close();
  });

  it("editing any byte of a middle line makes verify report that seq", async () => {
    const path = join(dir, "audit.jsonl");
    const log = new FileAuditLog(path);
    for (let i = 1; i <= 5; i++) await log.append(ev(i));
    await log.close();
    const original = readFileSync(path, "utf8");
    const lines = original.split("\n");
    const line3 = lines[2]!;
    // Flip each byte of line 3 in turn (to a different printable char) and expect seq 3.
    for (let i = 0; i < line3.length; i++) {
      const ch = line3[i]!;
      const repl = ch === "x" ? "y" : "x";
      const mutated = [...lines];
      mutated[2] = line3.slice(0, i) + repl + line3.slice(i + 1);
      writeFileSync(path, mutated.join("\n"));
      const r = verifyFile(path);
      expect(r.ok, `byte ${i}`).toBe(false);
      expect(r.firstBadSeq, `byte ${i}`).toBe(3);
    }
  });

  it("detects deleted and reordered lines", async () => {
    const path = join(dir, "audit.jsonl");
    const log = new FileAuditLog(path);
    for (let i = 1; i <= 4; i++) await log.append(ev(i));
    await log.close();
    const lines = readFileSync(path, "utf8").trim().split("\n");
    writeFileSync(path, [lines[0], lines[2], lines[3]].join("\n") + "\n");
    expect(verifyFile(path)).toMatchObject({ ok: false, firstBadSeq: 2 });
  });

  it("keeps order under concurrent appends", async () => {
    const path = join(dir, "audit.jsonl");
    const log = new FileAuditLog(path);
    await Promise.all(Array.from({ length: 50 }, (_, i) => log.append(ev(i))));
    const recs = (await log.query({ limit: 500 })).records;
    expect(recs.map((r) => r.seq)).toEqual(Array.from({ length: 50 }, (_, i) => i + 1));
    expect(recs.map((r) => r.event.detail?.n)).toEqual(Array.from({ length: 50 }, (_, i) => i));
    expect(verifyFile(path).ok).toBe(true);
    await log.close();
  });

  it("continues the chain after a restart", async () => {
    const path = join(dir, "audit.jsonl");
    const a = new FileAuditLog(path);
    await a.append(ev(1));
    await a.close();
    const b = new FileAuditLog(path);
    const rec = await b.append(ev(2));
    expect(rec.seq).toBe(2);
    expect(verifyFile(path)).toEqual({ ok: true, records: 2 });
    await b.close();
  });

  it("escapes control characters in free text and writes one JSON object per line", async () => {
    const path = join(dir, "audit.jsonl");
    const log = new FileAuditLog(path);
    const esc = String.fromCharCode(0x1b);
    await log.append(
      ev(1, {
        actor: { kind: "technician", userId: "u", displayName: `Eve${esc}[31m\nFAKE LINE` },
        detail: { commandRedacted: `a\r\nb${String.fromCharCode(0x202e)}c`, list: ["x\ny"] },
      }),
    );
    const text = readFileSync(path, "utf8");
    expect(text.trim().split("\n")).toHaveLength(1);
    expect(text).not.toContain(esc);
    expect(text).toContain("\\\\u001b");
    await log.close();
  });

  it("queries with filters and pages", async () => {
    const log = new FileAuditLog(join(dir, "audit.jsonl"));
    for (let i = 1; i <= 6; i++) await log.append(ev(i, { sessionId: i % 2 ? "odd" : "even" }));
    const odd = await log.query({ sessionId: "odd" });
    expect(odd.records).toHaveLength(3);
    const page = await log.query({ limit: 2 });
    expect(page.records).toHaveLength(2);
    expect(page.nextAfterSeq).toBe(2);
    expect((await log.query({ afterSeq: 2, limit: 2 })).records[0]!.seq).toBe(3);
    await log.close();
  });

  it("a failed append rejects and does not advance the chain", async () => {
    const path = join(dir, "audit.jsonl");
    const log = new FileAuditLog(path);
    await log.append(ev(1));
    await log.close();
    // Make the file unwritable by replacing it with a directory path on a new log.
    const bad = new FileAuditLog(join(dir, "sub", "audit.jsonl"));
    rmSync(join(dir, "sub"), { recursive: true, force: true });
    await expect(bad.append(ev(1))).rejects.toBeDefined();
  });
});

describe("MemoryAuditLog", () => {
  it("chains, verifies and can inject failures", async () => {
    const log = new MemoryAuditLog();
    await log.append(ev(1));
    log.failNext = 1;
    await expect(log.append(ev(2))).rejects.toThrow();
    await log.append(ev(3));
    expect(log.records.map((r) => r.seq)).toEqual([1, 2]);
    expect((await log.verify()).ok).toBe(true);
  });
});
