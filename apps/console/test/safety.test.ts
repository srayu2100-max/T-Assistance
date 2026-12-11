import { readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((n: string) => {
    const p = join(dir, n);
    return statSync(p).isDirectory() ? walk(p) : [p];
  });
}

describe("console source safety", () => {
  const files = walk(join(dirname(fileURLToPath(import.meta.url)), "..", "src")).filter((f) => /\.(ts|tsx)$/.test(f));

  it("has source files to check", () => {
    expect(files.length).toBeGreaterThan(10);
  });

  it("never uses dangerouslySetInnerHTML (audit and chat text are rendered as text)", () => {
    const offenders = files.filter((f) => readFileSync(f, "utf8").includes("dangerouslySetInnerHTML"));
    expect(offenders).toEqual([]);
  });

  it("never writes HTML or evaluates strings", () => {
    const bad = /\.innerHTML\s*=|\.outerHTML\s*=|insertAdjacentHTML|document\.write|\beval\(|new Function\(/;
    const offenders = files.filter((f) => bad.test(readFileSync(f, "utf8")));
    expect(offenders).toEqual([]);
  });

  it("never stores tokens in web storage", () => {
    const offenders = files.filter((f) => /localStorage|sessionStorage/.test(readFileSync(f, "utf8")));
    expect(offenders).toEqual([]);
  });
});
