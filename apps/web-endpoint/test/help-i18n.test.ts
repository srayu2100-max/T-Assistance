import { describe, expect, it } from "vitest";
import { LANGS, STRINGS, fill, pickLang, type Key } from "../src/help-i18n.js";

const keys = Object.keys(STRINGS.en) as Key[];
const placeholders = (s: string) => [...s.matchAll(/\{([A-Za-z]+)\}/g)].map((m) => m[1]).sort().join(",");

describe("help page strings", () => {
  it("every key exists in en, th and lo and none is empty", () => {
    expect(keys.length).toBeGreaterThan(30);
    for (const l of LANGS) {
      expect(Object.keys(STRINGS[l]).sort()).toEqual([...keys].sort());
      for (const k of keys) expect(STRINGS[l][k].trim().length, `${l}.${k}`).toBeGreaterThan(0);
    }
  });
  it("the {...} placeholders are the same in every language", () => {
    for (const k of keys) for (const l of LANGS) expect(placeholders(STRINGS[l][k]), `${l}.${k}`).toBe(placeholders(STRINGS.en[k]));
    expect(placeholders(STRINGS.en.until)).toBe("time,zone");
    expect(placeholders(STRINGS.en.techLine)).toBe("account,company");
  });
  it("Thai and Lao are really Thai and Lao (not copies of English)", () => {
    for (const k of keys) { if (k === "mark") continue; expect(STRINGS.th[k]).not.toBe(STRINGS.en[k]); expect(STRINGS.lo[k]).not.toBe(STRINGS.en[k]); }
    expect(STRINGS.th.title).toMatch(/[\u0E00-\u0E7F]/);
    expect(STRINGS.lo.title).toMatch(/[\u0E80-\u0EFF]/);
  });
  it("fill replaces placeholders and leaves unknown ones", () => {
    expect(fill(STRINGS.en.until, { time: "14:30", zone: "Asia/Vientiane" })).toBe("Link valid until 14:30 (Asia/Vientiane). You can end the session at any time.");
    expect(fill("{a} {b}", { a: "x" })).toBe("x {b}");
  });
});

describe("pickLang", () => {
  it("?l= wins; la is Lao", () => {
    expect(pickLang("?l=lo", ["en"])).toBe("lo");
    expect(pickLang("?l=th", ["en-US"])).toBe("th");
    expect(pickLang("?l=la", [])).toBe("lo");
    expect(pickLang("?c=482915736&l=en", ["th"])).toBe("en");
  });
  it("?l=xx is ignored, then the browser languages decide, then English", () => {
    expect(pickLang("?l=xx", ["en"])).toBe("en");
    expect(pickLang("?l=xx", ["fr-FR", "th-TH", "en"])).toBe("th");
    expect(pickLang("", ["lo-LA"])).toBe("lo");
    expect(pickLang("?l=%3Cscript%3E", ["de"])).toBe("en");
    expect(pickLang("", [])).toBe("en");
  });
});
