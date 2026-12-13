import { describe, expect, it } from "vitest";
import {
  CtlEventSchema,
  LIMITS,
  packFsListParts,
  packJsonParts,
  packRegListParts,
  packRegSearchParts,
  packSysinfoParts,
  parseJsonText,
  type FsEntry,
  type RegValue,
} from "../src/index.js";

const bytes = (o: unknown) => new TextEncoder().encode(JSON.stringify(o)).length;
function roundTrip(msg: unknown) {
  const text = JSON.stringify(msg);
  const raw = parseJsonText(text, LIMITS.ctlMessageBytes);
  expect(raw.ok).toBe(true);
  const r = CtlEventSchema.safeParse(raw.ok ? raw.value : null);
  expect(r.success, r.success ? "" : JSON.stringify(r.error.issues[0])).toBe(true);
}

describe("packJsonParts (review M1)", () => {
  it("2 000 registry keys with long names pack into several parts under the cap, each parsing", () => {
    const keys = Array.from({ length: 2000 }, (_, i) => `Software\\Vendor${i}\\Component\\${"x".repeat(30)}`);
    const parts = packRegListParts("1", "HKCR", "", keys, [], false);
    expect(parts.length).toBeGreaterThan(1);
    parts.forEach((p, i) => {
      expect(bytes(p)).toBeLessThanOrEqual(LIMITS.ctlMessageBytes);
      expect(p.seq).toBe(i);
      expect(p.last).toBe(i === parts.length - 1);
      roundTrip(p);
    });
    expect(parts.flatMap((p) => p.keys)).toEqual(keys);
  });

  it("500 fs entries with long Windows paths pack into several parts", () => {
    const entries: FsEntry[] = Array.from({ length: 500 }, (_, i) => ({
      name: `file-${i}.txt`, path: `C:\\Users\\someone\\Documents\\${"d".repeat(120)}\\file-${i}.txt`,
      kind: "file", size: i, mtime: "2026-12-12T00:00:00Z", hidden: false, readOnly: false,
    }));
    const parts = packFsListParts("1", "C:\\", entries, true);
    expect(parts.length).toBeGreaterThan(1);
    for (const p of parts) { expect(bytes(p)).toBeLessThanOrEqual(LIMITS.ctlMessageBytes); roundTrip(p); }
    expect(parts.at(-1)!.truncated).toBe(true);
    expect(parts[0]!.truncated).toBe(false);
    expect(parts.flatMap((p) => p.entries)).toHaveLength(500);
  });

  it("wide sysinfo rows pack by bytes; the count limit still applies", () => {
    const rows = Array.from({ length: 500 }, (_, i) => ({ a: "x".repeat(900), b: "y".repeat(900), c: i }));
    const parts = packSysinfoParts("1", "programs", rows, ["w"]);
    expect(parts.length).toBeGreaterThan(1);
    for (const p of parts) { expect(bytes(p)).toBeLessThanOrEqual(LIMITS.ctlMessageBytes); roundTrip(p); }
    const small = packSysinfoParts("1", "os", Array.from({ length: 1200 }, () => ({ a: 1 })));
    expect(small.length).toBe(3);
    expect(small.every((p) => p.rows.length <= LIMITS.sysinfoPartRows)).toBe(true);
  });

  it("a single 70 KB row becomes a truncation marker", () => {
    const huge = { a: "x".repeat(900), pad: "y".repeat(900) };
    const rows: Array<Record<string, string | number | boolean>> = [{ a: 1 }, huge, { a: 2 }];
    // force "does not fit" with a small cap so the row is not accepted by the schema's own 1 000 char limit
    const parts = packJsonParts(rows, (r, seq, last) => ({ t: "sysinfo.part", id: "1", section: "os", seq, last, rows: r }), {
      maxBytes: 600,
      marker: () => ({ truncated: true }),
    });
    expect(parts.flatMap((p) => p.rows)).toEqual([{ a: 1 }, { truncated: true }, { a: 2 }]);
    const big = packJsonParts([{ k: "z".repeat(70_000) }], (r, seq, last) => ({ seq, last, rows: r }), {
      marker: (): { k: string } => ({ k: "" }),
    });
    expect(big[0]!.rows).toEqual([{ k: "" }]);
  });

  it("a registry value that cannot fit is replaced by a marked value", () => {
    const v: RegValue = { name: "n".repeat(900), type: "REG_SZ", data: "z".repeat(16_000), truncated: false };
    const parts = packRegListParts("1", "HKCU", "S", [], [v, v, v, v, v], false, 20_000);
    expect(parts.flatMap((p) => p.values).length).toBe(5);
    expect(parts.length).toBeGreaterThan(1);
    const marked = packRegListParts("1", "HKCU", "S", [], [v], false, 5_000);
    expect(marked[0]!.values[0]!.truncated).toBe(true);
    expect(marked[0]!.values[0]!.data).toBe("");
  });

  it("an empty listing is one empty last page", () => {
    const parts = packRegSearchParts("1", [], false);
    expect(parts).toHaveLength(1);
    expect(parts[0]).toMatchObject({ seq: 0, last: true, hits: [] });
    roundTrip(parts[0]);
  });

  it("registry search pages carry seq and last and parse", () => {
    const hits = Array.from({ length: 500 }, (_, i) => ({ path: `HKLM\\${"p".repeat(1000)}${i}`.slice(0, 1024), name: "v" }));
    const parts = packRegSearchParts("1", hits, true);
    expect(parts.length).toBeGreaterThan(1);
    parts.forEach((p, i) => { expect(p.seq).toBe(i); roundTrip(p); });
    expect(parts.flatMap((p) => p.hits)).toHaveLength(500);
  });

  it("refuses to build when the envelope alone is too big", () => {
    expect(() => packJsonParts([1], (r, seq, last) => ({ seq, last, r, pad: "x".repeat(100) }), { maxBytes: 50, marker: (x) => x })).toThrow(RangeError);
  });
});
