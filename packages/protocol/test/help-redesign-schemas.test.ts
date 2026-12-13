import { describe, expect, it } from "vitest";
import { HelpLogoRequestSchema, HelpLogoResponseSchema, HelpLookupResponseSchema, LIMITS, LOGO_REF_RE, LinkStatusResponseSchema, LogoRefSchema } from "../src/index.js";

const REF = "3-" + "A".repeat(22);
const lookup = { tenant: "AAAAAAAAAAAAAAAA", company: "Riverside Hotel", technician: { displayName: "Somchai P.", account: "somchai.p" }, link: "k".repeat(43), linkExpiresAt: "2026-12-14T08:15:00.000Z" };
const status = { valid: true as const, company: "Riverside Hotel", technicianName: "Somchai P.", expiresAt: "2026-12-14T09:00:00.000Z" };

describe("LogoRefSchema (help redesign D-H2, section 3)", () => {
  it("accepts a same-origin /help/logo/<ref> path with sane sizes", () => {
    expect(LogoRefSchema.safeParse({ src: `/help/logo/${REF}`, w: 180, h: 72 }).success).toBe(true);
    expect(LogoRefSchema.safeParse({ src: `/help/logo/${REF}`, w: 420, h: 1 }).success).toBe(true);
  });
  it("refuses another host, a traversal, a query, a bad ref, an unknown key and out-of-range sizes", () => {
    for (const src of ["https://evil.example/help/logo/" + REF, "//evil.example/help/logo/" + REF, "/help/logo/../x", `/help/logo/${REF}?x=1`, "/help/logo/abc", `/help/logo/${REF}/`, `help/logo/${REF}`, "/help/logo/12345-" + "A".repeat(22), "data:image/png;base64,AAAA"])
      expect(LogoRefSchema.safeParse({ src, w: 10, h: 10 }).success, src).toBe(false);
    expect(LogoRefSchema.safeParse({ src: `/help/logo/${REF}`, w: 0, h: 10 }).success).toBe(false);
    expect(LogoRefSchema.safeParse({ src: `/help/logo/${REF}`, w: 421, h: 10 }).success).toBe(false);
    expect(LogoRefSchema.safeParse({ src: `/help/logo/${REF}`, w: 1.5, h: 10 }).success).toBe(false);
    expect(LogoRefSchema.safeParse({ src: `/help/logo/${REF}`, w: 10, h: 10, alt: "x" }).success).toBe(false);
  });
});

describe("the optional response fields (D-H10)", () => {
  it("help.lookup accepts the old shape and the new one, and still refuses an unknown key", () => {
    expect(HelpLookupResponseSchema.safeParse(lookup).success).toBe(true);
    expect(HelpLookupResponseSchema.safeParse({ ...lookup, timeZone: "Asia/Vientiane", logo: { src: `/help/logo/${REF}`, w: 180, h: 72 } }).success).toBe(true);
    expect(HelpLookupResponseSchema.safeParse({ ...lookup, logo: { src: "https://evil/x", w: 1, h: 1 } }).success).toBe(false);
    expect(HelpLookupResponseSchema.safeParse({ ...lookup, token: "x" }).success).toBe(false);
  });
  it("link.status accepts the old shape and the new one, and still refuses an unknown key", () => {
    expect(LinkStatusResponseSchema.safeParse(status).success).toBe(true);
    expect(LinkStatusResponseSchema.safeParse({ ...status, technicianAccount: "somchai.p", timeZone: "UTC", logo: { src: `/help/logo/${REF}`, w: 10, h: 10 } }).success).toBe(true);
    expect(LinkStatusResponseSchema.safeParse({ ...status, extra: 1 }).success).toBe(false);
  });
});

describe("help.logo request and response", () => {
  it("the request is exactly {ref} and the ref must match", () => {
    expect(LOGO_REF_RE.test(REF)).toBe(true);
    expect(HelpLogoRequestSchema.safeParse({ ref: REF }).success).toBe(true);
    expect(HelpLogoRequestSchema.safeParse({ ref: REF, x: 1 }).success).toBe(false);
    expect(HelpLogoRequestSchema.safeParse({ ref: "3-short" }).success).toBe(false);
    expect(HelpLogoRequestSchema.safeParse({ ref: "../" + REF }).success).toBe(false);
  });
  it("the response carries base64 bytes only, no data: prefix, and png or jpeg", () => {
    expect(HelpLogoResponseSchema.safeParse({ mime: "image/png", data: "iVBORw0KGgo=", w: 10, h: 10 }).success).toBe(true);
    expect(HelpLogoResponseSchema.safeParse({ mime: "image/svg+xml", data: "AAAA", w: 10, h: 10 }).success).toBe(false);
    expect(HelpLogoResponseSchema.safeParse({ mime: "image/png", data: "data:image/png;base64,AAAA", w: 10, h: 10 }).success).toBe(false);
    expect(HelpLogoResponseSchema.safeParse({ mime: "image/png", data: "A".repeat(LIMITS.logoMaxDataChars + 1), w: 10, h: 10 }).success).toBe(false);
  });
});
