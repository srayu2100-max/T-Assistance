import { describe, expect, it } from "vitest";
import { CPU_TYPE_ARM64, CPU_TYPE_X86_64, FAT_MAGIC, buildFat, readFat, thinInfo, verifyFat } from "../lib/macho.mjs";
import { APP_NAME, BUNDLE_ID, MIN_MACOS, appExecutable, compatCommand, infoPlist, runAgentCommand } from "../lib/macapp.mjs";

/** Synthetic thin 64-bit Mach-O: header + filler bytes that differ per arch. */
function thin(cputype, cpusubtype, size, fill) {
  const b = Buffer.alloc(size, fill);
  b.writeUInt32LE(0xfeedfacf, 0);
  b.writeUInt32LE(cputype, 4);
  b.writeUInt32LE(cpusubtype, 8);
  b.writeUInt32LE(2, 12); // MH_EXECUTE
  return b;
}
const arm = thin(CPU_TYPE_ARM64, 0, 40000, 0xa1);
const x64 = thin(CPU_TYPE_X86_64, 3, 5000, 0xb2);

describe("fat Mach-O merge", () => {
  it("writes a lipo-style header with both slices, aligned, byte-identical", () => {
    const fat = buildFat([arm, x64]); // input order must not matter
    expect(fat.readUInt32BE(0)).toBe(FAT_MAGIC);
    expect(fat.readUInt32BE(4)).toBe(2);
    const slices = readFat(fat);
    expect(slices.map((s) => s.name)).toEqual(["x86_64", "arm64"]);
    const [sx, sa] = slices;
    expect(sx).toMatchObject({ cputype: CPU_TYPE_X86_64, cpusubtype: 3, size: x64.length, align: 12 });
    expect(sa).toMatchObject({ cputype: CPU_TYPE_ARM64, cpusubtype: 0, size: arm.length, align: 14 });
    expect(sx.offset % 4096).toBe(0);
    expect(sa.offset % 16384).toBe(0);
    expect(sa.offset).toBeGreaterThanOrEqual(sx.offset + sx.size);
    expect(Buffer.compare(sx.data, x64)).toBe(0);
    expect(Buffer.compare(sa.data, arm)).toBe(0);
    expect(fat.length).toBe(sa.offset + arm.length);
    expect(verifyFat(fat, [arm, x64])).toBe(true);
    expect(thinInfo(sa.data).cputype).toBe(CPU_TYPE_ARM64);
  });

  it("detects a corrupted slice", () => {
    const fat = buildFat([arm, x64]);
    fat[fat.length - 1] ^= 0xff;
    expect(verifyFat(fat, [arm, x64])).toBe(false);
  });

  it("rejects bad inputs", () => {
    expect(() => buildFat([arm])).toThrow(/two slices/);
    expect(() => buildFat([arm, thin(CPU_TYPE_ARM64, 0, 100, 1)])).toThrow(/duplicate/);
    expect(() => buildFat([arm, Buffer.from("not macho, not macho, not macho, not macho")])).toThrow(/Mach-O/);
    expect(() => buildFat([arm, buildFat([arm, x64])])).toThrow(/thin/); // already fat
    expect(() => readFat(arm)).toThrow(/fat/);
  });
});

describe("app bundle contents", () => {
  const plist = infoPlist("1.2.3");
  const key = (k) => new RegExp(`<key>${k}</key>\\s*<(string|true|false)\\s*/?>([^<]*)`).exec(plist);

  it("has the required Info.plist keys", () => {
    expect(plist.startsWith('<?xml version="1.0" encoding="UTF-8"?>')).toBe(true);
    expect(key("CFBundleIdentifier")[2]).toBe("cloud.talioenterprisesuite.tassist.agent");
    expect(BUNDLE_ID).toBe("cloud.talioenterprisesuite.tassist.agent");
    expect(key("LSMinimumSystemVersion")[2]).toBe("13.3");
    expect(MIN_MACOS).toBe("13.3");
    expect(key("CFBundleExecutable")[2]).toBe(APP_NAME);
    expect(key("CFBundlePackageType")[2]).toBe("APPL");
    expect(key("CFBundleShortVersionString")[2]).toBe("1.2.3");
    expect(key("CFBundleVersion")[2]).toBe("1.2.3");
    expect(key("LSUIElement")[1]).toBe("true");
  });

  it("escapes XML in values", () => {
    expect(infoPlist("1<2&3")).toContain("<string>1&lt;2&amp;3</string>");
  });

  it("launchers are valid shell scripts pointing at Resources", () => {
    for (const s of [appExecutable, runAgentCommand, compatCommand]) expect(s.startsWith("#!/bin/sh\n")).toBe(true);
    expect(appExecutable).toContain("../Resources");
    expect(runAgentCommand).toContain("./node/node ./app/main.mjs");
    expect(compatCommand).toContain("Contents/Resources/run-agent.command");
  });
});
