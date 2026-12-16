import { mkdtempSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { drainHelpSpool } from "../src/service/helpspool.js";

const dirs: string[] = [];
afterEach(() => dirs.splice(0).forEach((d) => rmSync(d, { recursive: true, force: true })));
const uid = process.getuid!();

describe("help spool", () => {
  it("takes the console user's request, bounds it, and deletes it", () => {
    const d = mkdtempSync(join(tmpdir(), "ta-sp-"));
    dirs.push(d);
    writeFileSync(join(d, `help-${uid}-1.json`), JSON.stringify({ problem: "x".repeat(900) }));
    const r = drainHelpSpool(d, uid);
    expect(r).toHaveLength(1);
    expect(r[0]!.problem).toHaveLength(500);
    expect(existsSync(join(d, `help-${uid}-1.json`))).toBe(false);
  });
  it("ignores other users' files, junk and everything when nobody is signed in", () => {
    const d = mkdtempSync(join(tmpdir(), "ta-sp-"));
    dirs.push(d);
    writeFileSync(join(d, `help-${uid + 1}-1.json`), JSON.stringify({ problem: "x" }));
    writeFileSync(join(d, `help-${uid}-2.json`), "not json");
    writeFileSync(join(d, "other.txt"), "x");
    expect(drainHelpSpool(d, uid)).toEqual([]);
    writeFileSync(join(d, `help-${uid}-3.json`), JSON.stringify({ problem: "y" }));
    expect(drainHelpSpool(d, undefined)).toEqual([]);
    expect(existsSync(join(d, "other.txt"))).toBe(true);
  });
  it("at most three per round; the rest wait", () => {
    const d = mkdtempSync(join(tmpdir(), "ta-sp-"));
    dirs.push(d);
    for (let i = 1; i <= 5; i++) writeFileSync(join(d, `help-${uid}-${i}.json`), JSON.stringify({ problem: `p${i}` }));
    expect(drainHelpSpool(d, uid)).toHaveLength(3);
    expect(drainHelpSpool(d, uid)).toHaveLength(2);
  });
});
