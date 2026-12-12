import { describe, expect, it } from "vitest";
import { InviteTextError, buildInviteText, formatInviteExpiry, groupCode, type InviteInput } from "../src/index.js";

const base: InviteInput = {
  lang: "en",
  technicianName: "Alex Example",
  technicianAccount: "alex.example",
  company: "Example Hotel",
  code: "123456789",
  expiresAt: "2026-12-12T07:30:00Z",
  timeZone: "Asia/Bangkok",
  joinUrl: "https://talioenterprisesuite.cloud/help.html#t=ABCDEFGHIJKLMNOP",
};

describe("invite text (D16, short form)", () => {
  it("has the grouped code, expiry, join link, Talio download links and 4 steps", () => {
    const { subject, text } = buildInviteText(base);
    expect(subject).toContain("Example Hotel");
    expect(text).toContain("123 456 789");
    expect(text).not.toContain("123456789");
    expect(text).toContain("2026-12-12 14:30 (Asia/Bangkok)");
    expect(text).toContain("Alex Example");
    expect(text).toContain("alex.example");
    expect(text).toContain(base.joinUrl);
    expect(text).toContain("https://talioenterprisesuite.cloud/download/agent-windows");
    expect(text).toContain("https://talioenterprisesuite.cloud/download/agent-mac\n");
    expect(text).toContain("https://talioenterprisesuite.cloud/download/agent-mac-intel");
    expect(text).toContain("IT will never ask you to install other remote tools.");
    expect(text.match(/^[1-4]\. /gm)).toHaveLength(4);
    expect(text).not.toMatch(/github/i);
  });

  it("is laid out for Talio's mail frame: one paragraph per item, join line is a button line", () => {
    for (const [lang, button] of [["en", "Join and type the code"], ["th", "เข้าร่วมแล้วพิมพ์รหัส"], ["lo", "ເຂົ້າຮ່ວມ ແລ້ວພິມລະຫັດ"]] as const) {
      const { text } = buildInviteText({ ...base, lang });
      expect(text).not.toContain("Join link");
      const paras = text.split(/\n{2,}/);
      const sections = lang === "en" ? 1 : 2;
      expect(paras).toHaveLength(sections * 6 + (sections - 1));
      const sec = paras.slice(0, 6);
      expect(sec[1]).toMatch(/^[^:\n]+: 123 456 789$/);
      expect(sec[2]).toMatch(/^[^:\n]+: 2026-12-12 14:30 \(Asia\/Bangkok\)$/);
      expect(sec[3]).toBe(`${button}: ${base.joinUrl}`);
      expect(button.length).toBeGreaterThanOrEqual(2);
      expect(button.length).toBeLessThanOrEqual(40);
      expect(button).not.toContain(":");
      expect(sec[4]!.split("\n")).toHaveLength(8);
      expect(sec[4]).toContain("Mac (Apple): https://talioenterprisesuite.cloud/download/agent-mac\n");
      expect(sec[4]).toContain("Mac (Intel): https://talioenterprisesuite.cloud/download/agent-mac-intel");
      expect(sec[5]).toMatch(/IT|ไอที|ໄອທີ/);
    }
  });

  it("is short: under 1 000 characters in English", () => {
    expect(buildInviteText(base).text.length).toBeLessThan(1000);
  });

  it("every link in the text is on the Talio host", () => {
    for (const lang of ["en", "th", "lo", "la"] as const) {
      const urls = buildInviteText({ ...base, lang }).text.match(/https?:\/\/[^\s]+/g) ?? [];
      expect(urls.length).toBe(lang === "en" ? 4 : 8);
      for (const u of urls) expect(new URL(u).hostname).toBe("talioenterprisesuite.cloud");
    }
  });

  it("rejects join links that are not on the Talio site", () => {
    for (const joinUrl of [
      "https://github.com/example-org/example-repo/releases",
      "https://example.test/help.html#t=A",
      "https://talioenterprisesuite.cloud.example.test/help.html",
      "https://nottalioenterprisesuite.cloud/help.html",
      "https://talioenterprisesuite.cloud@example.test/help.html",
      "https://user:pw@talioenterprisesuite.cloud/help.html",
      "https://talioenterprisesuite.cloud:8443/help.html",
      "http://talioenterprisesuite.cloud/help.html",
      "javascript:alert(1)",
      "not a url",
      "https://talioenterprisesuite.cloud/a b",
    ]) {
      expect(() => buildInviteText({ ...base, joinUrl }), joinUrl).toThrow(InviteTextError);
    }
    expect(buildInviteText({ ...base, joinUrl: "https://acme.talioenterprisesuite.cloud/help.html#t=A" }).text).toContain("acme.talioenterprisesuite.cloud");
  });

  it("the join link never carries the code, in any form (L6)", () => {
    const h = "https://talioenterprisesuite.cloud/help.html";
    for (const tail of ["#t=A&c=123456789", "?c=123%20456%20789", "?c=123-456-789", "#123.456.789", "?c=123+456+789", "?c=%31%32%33%34%35%36%37%38%39", "?c=123%2520456%2520789"]) {
      expect(() => buildInviteText({ ...base, joinUrl: h + tail }), tail).toThrow(InviteTextError);
    }
    expect(() => buildInviteText({ ...base, joinUrl: h + "#t=ABC12345678" })).not.toThrow();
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
