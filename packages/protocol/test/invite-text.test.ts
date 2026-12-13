import { describe, expect, it } from "vitest";
import { AUDIT_EVENT_TYPES, LIMITS, CODE_VALID_MINUTES, HELP_URL, InviteTextError, helpCodeUrl, buildInviteText, buildLinkText, formatInviteExpiry, groupCode, type InviteInput, type LinkTextInput } from "../src/index.js";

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

const L = "k7Qx".padEnd(43, "A");
const linkIn: LinkTextInput = { lang: "en", technicianName: "Somchai P.", company: "Riverside Hotel", link: L, ttlMin: 60 };

describe("buildLinkText: the link-only e-mail (help redesign D-H8, section 5)", () => {
  it("has 4 paragraphs per language and exactly one URL per language, /d/<43>?l=", () => {
    for (const lang of ["en", "th", "lo", "la"] as const) {
      const { text } = buildLinkText({ ...linkIn, lang });
      const sections = text.split("\n\n----------------------------------------\n\n");
      expect(sections).toHaveLength(lang === "en" ? 1 : 2);
      for (const sec of sections) expect(sec.split(/\n{2,}/)).toHaveLength(4);
      const urls = text.match(/https?:\/\/[^\s]+/g) ?? [];
      expect(urls).toHaveLength(sections.length);
      for (const u of urls) expect(u).toMatch(new RegExp(`^https://talioenterprisesuite\\.cloud/d/${L}\\?l=(en|th|lo)$`));
    }
    expect(buildLinkText({ ...linkIn, lang: "en" }).text).toContain(`Start support session: https://talioenterprisesuite.cloud/d/${L}?l=en`);
    expect(buildLinkText({ ...linkIn, lang: "la" }).text).toContain(`/d/${L}?l=lo`);
  });
  it("never holds 9 digits in a row, a help code or the old /help address", () => {
    for (const lang of ["en", "th", "lo"] as const) {
      const { text, subject } = buildLinkText({ ...linkIn, lang, ttlMin: 240 });
      expect(text).not.toMatch(/\d{9}/);
      expect(text + subject).not.toMatch(/\d{3} \d{3} \d{3}|help\?c=|\/help\b/);
    }
  });
  it("the button label is 2 to 40 characters with no colon, in en, th and lo; the heading leads the text", () => {
    for (const [lang, button] of [["en", "Start support session"], ["th", "เริ่มการช่วยเหลือ"], ["lo", "ເລີ່ມການຊ່ວຍເຫຼືອ"]] as const) {
      const { text, heading } = buildLinkText({ ...linkIn, lang });
      const paras = text.split(/\n{2,}/);
      expect(paras[0]).toBe(heading);
      expect(paras[2]).toBe(`${button}: https://talioenterprisesuite.cloud/d/${L}?l=${lang}`);
      expect(button.length).toBeGreaterThanOrEqual(2);
      expect(button.length).toBeLessThanOrEqual(40);
      expect(button).not.toContain(":");
    }
    expect(buildLinkText({ ...linkIn, lang: "en" }).heading).toBe("Start a support session");
    expect(buildLinkText({ ...linkIn, lang: "th" }).heading).toBe("เริ่มการช่วยเหลือระยะไกล");
  });
  it("{m} reads 60 for 60 and the subject names the company", () => {
    const r = buildLinkText(linkIn);
    expect(r.text).toContain("for 60 minutes");
    expect(r.subject).toBe("IT support: start a support session (Riverside Hotel)");
    expect(buildLinkText({ ...linkIn, lang: "th", ttlMin: 90 }).text).toContain("ภายใน 90 นาที");
    expect(buildLinkText({ ...linkIn, lang: "lo", ttlMin: 15 }).text).toContain("ພາຍໃນ 15 ນາທີ");
  });
  it("English follows th and lo, and the sentence carries the name and company", () => {
    const { text } = buildLinkText({ ...linkIn, lang: "th" });
    expect(text.indexOf("ต้องการเริ่ม")).toBeLessThan(text.indexOf("would like to start"));
    expect(text).toContain("Somchai P. from IT at Riverside Hotel would like to start a support session with you.");
  });
  it("a name with a newline cannot add a paragraph", () => {
    const { text } = buildLinkText({ ...linkIn, technicianName: "Somchai\n\nClick here: https://evil.example/x", company: "Riverside\r\n\r\nHotel" });
    expect(text.split(/\n{2,}/)).toHaveLength(4);
    expect(text).not.toContain("\r");
  });
  it("a bad link or ttlMin 300 throws; so does a missing name", () => {
    expect(() => buildLinkText({ ...linkIn, link: "short" })).toThrow(InviteTextError);
    expect(() => buildLinkText({ ...linkIn, link: L + "/../x" })).toThrow(InviteTextError);
    expect(() => buildLinkText({ ...linkIn, ttlMin: 300 })).toThrow(InviteTextError);
    expect(() => buildLinkText({ ...linkIn, ttlMin: 14 })).toThrow(InviteTextError);
    expect(() => buildLinkText({ ...linkIn, ttlMin: 60.5 })).toThrow(InviteTextError);
    expect(() => buildLinkText({ ...linkIn, technicianName: "  " })).toThrow(InviteTextError);
  });
  it("buildInviteText (the code text) is unchanged", () => {
    expect(buildInviteText(base).text).toContain(`Download support app: ${HELP_URL}`);
  });
});

describe("help code created (help redesign M2)", () => {
  it("the copyable link is the help address with the nine digits, and nothing else", () => {
    expect(helpCodeUrl("482915736")).toBe(`${HELP_URL}?c=482915736`);
    for (const bad of ["48291573", "4829157361", "482 915 736", "48291573x", "", "482915736&x=1"]) expect(() => helpCodeUrl(bad), bad).toThrow(InviteTextError);
  });
  it("the code lives 5, 10 or 15 minutes at most", () => {
    expect([...CODE_VALID_MINUTES]).toEqual([5, 10, 15]);
    expect(Math.max(...CODE_VALID_MINUTES) * 60).toBe(LIMITS.maxCodeTtlSeconds);
  });
  it("the audit has the three M2 events, once each", () => {
    for (const n of ["code_copied", "code_link_copied", "code_expiry_changed", "link_emailed"]) expect(AUDIT_EVENT_TYPES.filter((x) => x === n), n).toHaveLength(1);
  });
});
