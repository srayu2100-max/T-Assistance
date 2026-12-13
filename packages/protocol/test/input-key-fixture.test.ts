import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { INPUT_KEY_CODES } from "../src/index.js";

// The helper (Rust) reads this file in its own test and checks that its key table covers exactly these codes.
describe("input key allow-list fixture", () => {
  it("is the same list as INPUT_KEY_CODES", () => {
    const f = JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), "fixtures", "input-key-codes.json"), "utf8"));
    expect([...f].sort()).toEqual([...INPUT_KEY_CODES].sort());
  });
});
