import { describe, expect, it } from "vitest";
import { HELP_URL, InviteTextError, buildInviteText, formatInviteExpiry, groupCode, type InviteInput } from "../src/index.js";

const base: InviteInput = {
  lang: "en",
  technicianName: "Alex Example",
  technicianAccount: "alex.example",
  company: "Example Hotel",
  code: "123456789",
  expiresAt: "2026-12-12T07:30:00Z",
  timeZone: "Asia/Bangkok",
};

describe("invite text (v2 ways to help: one button, three steps)", () => {
  it("has the grouped code, expiry, the one help link and 3 steps; no company key", () => {
    const { subject, text } = buildInviteText(base);
    expect(subject).toBe("IT support: your help code (Example Hotel)");
    expect(text).toContain("123 456 789");
    expect(text).not.toContain("123456789");
    expect(text).toContain("2026-12-12 14:30 (Asia/Bangkok)");
    expect(text).toContain("Alex Example");
    expect(text).toContain("alex.example");
    expect(text).toContain(`Download support app: ${HELP_URL}`);
    expect(HELP_URL).toBe("https://talioenterprisesuite.cloud/help");
    expect(text).toContain("IT will never ask you to install other remote tools.");
    expect(text.match(/^[1-3]\. /gm)).toHaveLength(3);
    expect(text).not.toMatch(/^4\. /m);
    expect(text).not.toMatch(/github/i);
    expect(text).not.toContain("/download/agent-");
    expect(text).not.toMatch(/#t=|[A-Z2-7]{16}/);
  });

  it("is laid out for Talio's mail frame: one paragraph per item, the button line, the large-box line", () => {
    for (const [lang, button] of [["en", "Download support app"], ["th", "ดาวน์โหลดแอปช่วยเหลือ"], ["lo", "ດາວໂຫຼດແອັບຊ່ວຍເຫຼືອ"]] as const) {
      const { text } = buildInviteText({ ...base, lang });
      const paras = text.split(/\n{2,}/);
      const sections = lang === "en" ? 1 : 2;
      expect(paras).toHaveLength(sections * 6 + (sections - 1));
      const sec = paras.slice(0, 6);
      expect(sec[1]).toMatch(/^[^:\n]+: 123 456 789$/);
      expect(sec[2]).toMatch(/^[^:\n]+: 2026-12-12 14:30 \(Asia\/Bangkok\)$/);
      expect(sec[3]).toBe(`${button}: ${HELP_URL}`);
      expect(button.length).toBeGreaterThanOrEqual(2);
      expect(button.length).toBeLessThanOrEqual(40);
      expect(button).not.toContain(":");
      expect(sec[4]!.split("\n")).toHaveLength(3);
      expect(sec[5]).toMatch(/IT|ไอที|ໄອທີ/);
    }
  });

  it("is short: under 900 characters in English", () => {
    expect(buildInviteText(base).text.length).toBeLessThan(900);
  });

  it("exactly one https URL per language block, equal to HELP_URL", () => {
    for (const lang of ["en", "th", "lo", "la"] as const) {
      const urls = buildInviteText({ ...base, lang }).text.match(/https?:\/\/[^\s]+/g) ?? [];
      expect(urls).toHaveLength(lang === "en" ? 1 : 2);
      for (const u of urls) expect(u).toBe(HELP_URL);
    }
  });

  it("the code is in the box line only, never in any address", () => {
    const { text } = buildInviteText(base);
    for (const line of text.split("\n")) if (/https?:\/\//.test(line)) expect(line).not.toMatch(/\d{3}/);
    expect(text.match(/123 456 789/g)).toHaveLength(1);
  });

  it("Thai first with English below; Lao the same", () => {
    const en = buildInviteText(base).text;
    for (const [lang, marker] of [["th", "รหัส"], ["lo", "ລະຫັດ"], ["la", "ລະຫັດ"]] as const) {
      const t = buildInviteText({ ...base, lang }).text;
      expect(t.endsWith(en)).toBe(true);
      expect(t.indexOf(marker)).toBeLessThan(t.indexOf("Your help code"));
      expect(t.match(/123 456 789/g)).toHaveLength(2);
    }
    expect(en).not.toMatch(/[\u0E00-\u0EFF]/);
    expect(buildInviteText({ ...base, lang: "lo" }).subject).toContain("ລະຫັດ");
  });

  it("is deterministic", () => {
    expect(buildInviteText(base)).toEqual(buildInviteText({ ...base }));
  });

  it("sanitises names: control, escape and bidi characters cannot reach the text, and line breaks cannot add lines", () => {
    const evil = "Alex\u202e\u0000 \u001b[31mRed\u001b[0m\r\nBcc: x@example.test\u200f";
    const { text, subject } = buildInviteText({ ...base, technicianName: evil, technicianAccount: "a\nb", company: "Co\u2066mpany" });
    // eslint-disable-next-line no-control-regex
    expect(text).not.toMatch(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069\u200e\u200f]/);
    expect(subject).not.toMatch(/[\r\n]/);
    const nameLine = text.split("\n")[0]!;
    expect(nameLine).toContain("Alex");
    expect(nameLine).toContain("Bcc: x@example.test");
    expect(text.split("\n").filter((l) => l.startsWith("Bcc:"))).toHaveLength(0);
  });

  it("refuses a bad code, empty names and a bad expiry", () => {
    for (const code of ["12345678", "1234567890", "12345678a", "", "123 456 789"]) expect(() => buildInviteText({ ...base, code })).toThrow(InviteTextError);
    expect(() => buildInviteText({ ...base, technicianName: "\u202e\u0000" })).toThrow(InviteTextError);
    expect(() => buildInviteText({ ...base, expiresAt: "tomorrow" })).toThrow(InviteTextError);
  });

  it("subject is at most 200 characters", () => {
    expect(buildInviteText({ ...base, lang: "th", company: "C".repeat(100) }).subject.length).toBeLessThanOrEqual(200);
  });
});

describe("groupCode and expiry", () => {
  it("groups nine digits", () => {
    expect(groupCode("000000001")).toBe("000 000 001");
    expect(() => groupCode("1")).toThrow(InviteTextError);
  });
  it("formats in the company's time zone, independent of the machine", () => {
    expect(formatInviteExpiry("2026-12-12T07:30:00Z", "Asia/Bangkok")).toBe("2026-12-12 14:30 (Asia/Bangkok)");
    expect(formatInviteExpiry("2026-12-12T07:30:00Z", "UTC")).toBe("2026-12-12 07:30 (UTC)");
    expect(formatInviteExpiry("2026-12-12T23:59:00Z", "Asia/Bangkok")).toBe("2026-12-13 06:59 (Asia/Bangkok)");
    expect(formatInviteExpiry("2026-12-12T00:05:00Z", "America/New_York")).toBe("2026-12-11 19:05 (America/New_York)");
  });
  it("an unknown zone falls back to UTC and says so", () => {
    expect(formatInviteExpiry("2026-12-12T07:30:00Z", "Not/AZone")).toBe("2026-12-12 07:30 (UTC)");
  });
  it("midnight prints 00:00, not 24:00", () => {
    expect(formatInviteExpiry("2026-12-12T17:00:00Z", "Asia/Bangkok")).toBe("2026-12-13 00:00 (Asia/Bangkok)");
  });
});
