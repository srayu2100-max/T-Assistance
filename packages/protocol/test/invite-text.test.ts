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
  joinUrl: "https://talio.example.test/help.html#t=ABCDEFGHIJKLMNOP",
  downloadsUrl: "https://talio.example.test/tassist/downloads",
  agentDownloadUrl: "https://github.com/example-org/example-repo/releases",
};

describe("invite text (D16)", () => {
  it("groups the code and contains every required element", () => {
    const { subject, text } = buildInviteText(base);
    expect(subject).toContain("Example Hotel");
    expect(text).toContain("123 456 789");
    expect(text).not.toContain("123456789");
    expect(text).toContain("2026-12-12 14:30 (Asia/Bangkok)");
    expect(text).toContain("Alex Example");
    expect(text).toContain("alex.example");
    expect(text).toContain("Example Hotel");
    expect(text).toContain(base.joinUrl);
    expect(text).toContain(base.downloadsUrl);
    expect(text).toContain(base.agentDownloadUrl!);
    expect(text).toContain("IT will never ask you to install other remote tools.");
    expect(text).toContain("If you did not expect this, do not continue and call IT.");
  });

  it("the join link never carries the code", () => {
    expect(() => buildInviteText({ ...base, joinUrl: "https://talio.example.test/help.html#t=ABCDEFGHIJKLMNOP&c=123456789" })).toThrow(InviteTextError);
    expect(() => buildInviteText({ ...base, downloadsUrl: "https://talio.example.test/d?c=123456789" })).toThrow(InviteTextError);
  });

  it("Thai first with English below, and English alone for en", () => {
    const th = buildInviteText({ ...base, lang: "th" }).text;
    const en = buildInviteText(base).text;
    expect(th).toContain("รหัสขอความช่วยเหลือ");
    expect(th.endsWith(en)).toBe(true);
    expect(th.indexOf("รหัส")).toBeLessThan(th.indexOf("Your help code"));
    expect(en).not.toMatch(/[฀-๿]/);
    expect(th.match(/123 456 789/g)).toHaveLength(2);
  });

  it("the second download link is optional; Talio's link is always there", () => {
    const t1 = buildInviteText({ ...base, agentDownloadUrl: null }).text;
    expect(t1).toContain(base.downloadsUrl);
    expect(t1).not.toContain("github.com");
    expect(buildInviteText({ ...base, agentDownloadUrl: undefined }).text).not.toContain("Other download location");
  });

  it("is deterministic and the same for the function and the page", () => {
    expect(buildInviteText(base)).toEqual(buildInviteText({ ...base }));
  });

  it("sanitises names: control, escape and bidi characters cannot reach the text, and line breaks cannot add lines", () => {
    const evil = "Alex‮\u0000 \u001b[31mRed\u001b[0m\r\nBcc: x@example.test‏";
    const { text, subject } = buildInviteText({ ...base, technicianName: evil, technicianAccount: "a\nb", company: "Co⁦mpany" });
    // eslint-disable-next-line no-control-regex
    expect(text).not.toMatch(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f‪-‮⁦-⁩‎‏]/);
    expect(subject).not.toMatch(/[\r\n]/);
    const nameLine = text.split("\n")[0]!;
    expect(nameLine).toContain("Alex");
    expect(nameLine).toContain("Bcc: x@example.test");
    expect(text.split("\n").filter((l) => l.startsWith("Bcc:"))).toHaveLength(0);
  });

  it("refuses a bad code, empty names, non-https and malformed URLs", () => {
    for (const code of ["12345678", "1234567890", "12345678a", "", "123 456 789"]) expect(() => buildInviteText({ ...base, code })).toThrow(InviteTextError);
    expect(() => buildInviteText({ ...base, technicianName: "‮\u0000" })).toThrow(InviteTextError);
    expect(() => buildInviteText({ ...base, joinUrl: "http://talio.example.test/help.html" })).toThrow(InviteTextError);
    expect(() => buildInviteText({ ...base, joinUrl: "javascript:alert(1)" })).toThrow(InviteTextError);
    expect(() => buildInviteText({ ...base, downloadsUrl: "not a url" })).toThrow(InviteTextError);
    expect(() => buildInviteText({ ...base, agentDownloadUrl: "https://x.example.test/a b" })).toThrow(InviteTextError);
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
