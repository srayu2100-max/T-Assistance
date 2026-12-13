// The pure parts of the support variant (design v2-ways-to-help D-W3, D-W5): mac.meta.json against the real zip end record, parts, the
// Windows exe layout, the refusals. No network.
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildWinExe, dosStamp, launcherVersionProblem, loadDownload, macSupport, sha256Hex, supportConfig, winSupport, writeParts } from "../lib/support.mjs";

const APP = "T-Assistance Agent";
const dirs = [];
const tmp = () => { const d = mkdtempSync(join(tmpdir(), "ta-sup-")); dirs.push(d); return d; };
afterEach(() => dirs.splice(0).forEach((d) => rmSync(d, { recursive: true, force: true })));

/** A support-shaped zip: the .app at the top, a few files, one big incompressible one so several parts exist. */
function appZip(extra = {}) {
  const d = tmp(), res = join(d, "src", `${APP}.app`, "Contents", "Resources");
  mkdirSync(join(res, "app"), { recursive: true });
  writeFileSync(join(res, "agent.config.json"), supportConfig("https://fn.example/functions/v1/talio-tassist"));
  writeFileSync(join(res, "app", "main.mjs"), "console.log(1)\n");
  const big = randomBytes(300_000);
  writeFileSync(join(res, "node.bin"), big);
  for (const [k, v] of Object.entries(extra)) writeFileSync(join(d, "src", k), v);
  const zip = join(d, "support-mac.zip");
  execFileSync("zip", ["-X", "-q", "-r", zip, `${APP}.app`, ...Object.keys(extra)], { cwd: join(d, "src") });
  return { d, zip };
}

describe("supportConfig", () => {
  it("bakes the server address in and has no tenant", () => {
    const c = JSON.parse(supportConfig("https://fn.example/functions/v1/talio-tassist/"));
    expect(c).toEqual({ transport: "talio", serverUrl: "https://fn.example/functions/v1/talio-tassist", requireSas: true });
    expect("tenant" in c).toBe(false);
  });
  it("refuses a placeholder or a non-https address", () => {
    expect(() => supportConfig("https://talio.example.invalid/functions/v1/talio-tassist")).toThrow();
    expect(() => supportConfig("http://fn.example/f")).toThrow();
    expect(() => supportConfig("")).toThrow();
  });
});

describe("macSupport", () => {
  it("mac.meta.json matches the zip's end record; parts are <= the limit and join back to the zip's SHA-256", async () => {
    const dl = await loadDownload(), { d, zip } = appZip(), out = join(d, "out");
    const meta = await macSupport({ zipPath: zip, outDir: out, appName: APP, maxPart: 100_000, now: new Date(Date.UTC(2026, 11, 14, 8, 30, 10)) });
    const buf = readFileSync(zip);
    const tail = new Uint8Array(buf.subarray(buf.length - 22));
    const end = dl.readZipEnd(tail, buf.length);
    expect(meta).toMatchObject({ cdOffset: end.cdOffset, cdSize: end.cdSize, entries: end.entries, size: buf.length, sha256: sha256Hex(buf) });
    expect(meta.joinPath).toBe(`${APP}.app/Contents/Resources/join.json`);
    expect(meta.dosDate).toBe(((2026 - 1980) << 9) | (12 << 5) | 14); expect(meta.dosTime).toBe((8 << 11) | (30 << 5) | 5);
    expect(meta.parts.every((p) => p.size <= 100_000)).toBe(true);
    expect(meta.parts.filter((p) => p.role === "data").length).toBeGreaterThan(2);
    expect(meta.parts.at(-2)).toMatchObject({ role: "cd", size: end.cdSize }); expect(meta.parts.at(-1)).toMatchObject({ role: "end", size: 22 });
    expect(dl.macMetaProblem(meta)).toBeNull();
    const joined = Buffer.concat(meta.parts.map((p) => readFileSync(join(out, p.name))));
    expect(sha256Hex(joined)).toBe(meta.sha256);
    expect(joined.equals(buf)).toBe(true);
    for (const p of meta.parts) expect(sha256Hex(readFileSync(join(out, p.name)))).toBe(p.sha256);
    expect(JSON.parse(readFileSync(join(out, "mac.meta.json"), "utf8"))).toEqual(meta);
  });
  it("the support zip has the .app at the top and agent.config.json without a tenant", async () => {
    const { d, zip } = appZip();
    const ex = join(d, "ex"); mkdirSync(ex); execFileSync("unzip", ["-q", zip, "-d", ex]);
    const cfg = JSON.parse(readFileSync(join(ex, `${APP}.app`, "Contents", "Resources", "agent.config.json"), "utf8"));
    expect("tenant" in cfg).toBe(false);
    expect(execFileSync("unzip", ["-Z1", zip], { encoding: "utf8" }).split("\n").filter(Boolean).every((n) => n.startsWith(`${APP}.app/`))).toBe(true);
  });
  it("refuses a zip with anything beside the app, a zip comment, or a join.json already inside", async () => {
    const a = appZip({ "README.txt": "x" });
    await expect(macSupport({ zipPath: a.zip, outDir: join(a.d, "o"), appName: APP })).rejects.toThrow(/nothing else/);
    const b = appZip();
    execFileSync("zip", ["-z", b.zip], { input: "a comment\n", stdio: ["pipe", "ignore", "ignore"] });
    await expect(macSupport({ zipPath: b.zip, outDir: join(b.d, "o"), appName: APP })).rejects.toThrow(/comment/);
    const c = appZip();
    writeFileSync(join(c.d, "src", `${APP}.app`, "Contents", "Resources", "join.json"), "{}");
    execFileSync("zip", ["-X", "-q", c.zip, `${APP}.app/Contents/Resources/join.json`], { cwd: join(c.d, "src") });
    await expect(macSupport({ zipPath: c.zip, outDir: join(c.d, "o"), appName: APP })).rejects.toThrow(/already holds/);
  });
});

describe("Windows exe", () => {
  it("is launcher + payload + the package trailer, and the parts add up", async () => {
    const dl = await loadDownload();
    const launcher = Buffer.concat([Buffer.from("MZ"), Buffer.alloc(998, 7)]), payload = Buffer.alloc(250_000, 3);
    const exe = await buildWinExe(launcher, payload);
    expect(exe.length).toBe(launcher.length + payload.length + 56);
    expect(exe.subarray(0, launcher.length).equals(launcher)).toBe(true);
    const t = dl.decodePkgTrailer(new Uint8Array(exe.subarray(exe.length - 56)));
    expect(t.payloadOffset).toBe(launcher.length); expect(t.payloadLen).toBe(payload.length);
    expect(Buffer.from(t.sha256).toString("hex")).toBe(sha256Hex(payload));
    const d = tmp(), meta = await winSupport({ exe, outDir: d, maxPart: 100_000 });
    expect(meta.parts.every((p) => p.size <= 100_000)).toBe(true);
    expect(sha256Hex(Buffer.concat(meta.parts.map((p) => readFileSync(join(d, p.name)))))).toBe(meta.sha256);
    expect(meta.size).toBe(exe.length);
  });
  it("refuses a launcher that is not a Windows program", async () => {
    await expect(buildWinExe(Buffer.from("#!/bin/sh\n".padEnd(100)), Buffer.alloc(10))).rejects.toThrow(/MZ/);
  });
});

describe("helpers", () => {
  it("launcherVersionProblem", () => {
    expect(launcherVersionProblem('[package]\nname = "ta-launch"\nversion = "0.1.0"\n', "0.1.0")).toBeNull();
    expect(launcherVersionProblem('[package]\nversion = "0.2.0"\n', "0.1.0")).toMatch(/equal/);
  });
  it("writeParts names data parts in order and the directory .cd", () => {
    const d = tmp(), buf = Buffer.alloc(25, 1);
    const parts = writeParts(buf, [{ start: 0, end: 10, role: "data" }, { start: 10, end: 20, role: "data" }, { start: 20, end: 23, role: "cd" }, { start: 23, end: 25, role: "end" }], d, "x");
    expect(parts.map((p) => p.name)).toEqual(["x.part000", "x.part001", "x.cd", "x.end"]);
  });
  it("dosStamp", () => { expect(dosStamp(new Date(Date.UTC(1980, 0, 1, 0, 0, 0)))).toEqual({ dosDate: (0 << 9) | (1 << 5) | 1, dosTime: 0 }); });
});
