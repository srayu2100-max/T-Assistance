// The import-table check of the Windows launcher (review M1): a PE built here with chosen imports, read back and judged.
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { importedDlls, unsafeImports } from "../lib/peimports.mjs";

/** A minimal PE32+ with one section (RVA = file offset) holding an import directory for `names`. */
function pe(names, { pe32 = false } = {}) {
  const optSize = pe32 ? 224 : 240, head = 0x40 + 4 + 20 + optSize + 40, base = Math.ceil(head / 0x200) * 0x200;
  const table = (names.length + 1) * 20; let namesAt = base + table;
  const body = Buffer.alloc(table + names.reduce((n, s) => n + s.length + 1, 0));
  names.forEach((nm, i) => { body.writeUInt32LE(namesAt, i * 20 + 12); body.write(nm + "\0", namesAt - base, "latin1"); namesAt += nm.length + 1; });
  const b = Buffer.alloc(base + body.length);
  b.write("MZ", 0, "latin1"); b.writeUInt32LE(0x40, 0x3c); b.write("PE\0\0", 0x40, "latin1");
  b.writeUInt16LE(pe32 ? 0x14c : 0x8664, 0x44); b.writeUInt16LE(1, 0x46); b.writeUInt16LE(optSize, 0x54);
  const opt = 0x58; b.writeUInt16LE(pe32 ? 0x10b : 0x20b, opt);
  const dirs = opt + (pe32 ? 96 : 112); b.writeUInt32LE(16, dirs - 4); b.writeUInt32LE(names.length ? base : 0, dirs + 8); b.writeUInt32LE(table, dirs + 12);
  const sec = opt + optSize; b.write(".idata", sec, "latin1"); b.writeUInt32LE(body.length, sec + 8); b.writeUInt32LE(base, sec + 12); b.writeUInt32LE(body.length, sec + 16); b.writeUInt32LE(base, sec + 20);
  body.copy(b, base); return b;
}

describe("importedDlls / unsafeImports", () => {
  it("lists the imports of a PE32+ and of a PE32", () => {
    expect(importedDlls(pe(["KERNEL32.dll", "ntdll.dll", "api-ms-win-core-synch-l1-2-0.dll"]))).toEqual(["KERNEL32.dll", "ntdll.dll", "api-ms-win-core-synch-l1-2-0.dll"]);
    expect(importedDlls(pe(["USER32.dll"], { pe32: true }))).toEqual(["USER32.dll"]);
    expect(importedDlls(pe([]))).toEqual([]);
  });
  it("accepts KnownDLLs and API sets, refuses everything else", () => {
    expect(unsafeImports(["KERNEL32.dll", "ADVAPI32.dll", "ntdll.dll", "SHELL32.dll", "WS2_32.dll", "msvcrt.dll", "api-ms-win-crt-runtime-l1-1-0.dll", "ext-ms-win-ntuser-window-l1-1-0.dll"])).toEqual([]);
    expect(unsafeImports(["KERNEL32.dll", "USERENV.dll", "libgcc_s_seh-1.dll", "libwinpthread-1.dll", "bcryptprimitives.dll", "BCRYPT.dll", "version.dll", "api-ms-win-core/..\\evil.dll"]))
      .toEqual(["USERENV.dll", "libgcc_s_seh-1.dll", "libwinpthread-1.dll", "bcryptprimitives.dll", "BCRYPT.dll", "version.dll", "api-ms-win-core/..\\evil.dll"]);
  });
  it("refuses a file that is not a PE", () => {
    expect(() => importedDlls(Buffer.from("hello"))).toThrow(/not a PE/);
    const b = pe(["KERNEL32.dll"]); b.writeUInt32LE(0x7fffffff, 0x3c);
    expect(() => importedDlls(b)).toThrow();
    const c = pe(["KERNEL32.dll"]).subarray(0, 0x210);
    expect(() => importedDlls(c)).toThrow();
  });
});
describe("scripts/check-pe-imports.mjs", () => {
  const run = (names) => {
    const d = mkdtempSync(join(tmpdir(), "peimp-")); const f = join(d, "x.exe"); writeFileSync(f, pe(names));
    try { execFileSync("node", [join(import.meta.dirname, "..", "check-pe-imports.mjs"), f], { stdio: "pipe" }); return 0; } catch (e) { return e.status; } finally { rmSync(d, { recursive: true, force: true }); }
  };
  it("exits 0 for a clean exe and 1 for one that imports userenv.dll", () => { expect(run(["KERNEL32.dll", "ntdll.dll"])).toBe(0); expect(run(["KERNEL32.dll", "userenv.dll"])).toBe(1); });
});
