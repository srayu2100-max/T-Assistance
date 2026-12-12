import { describe, expect, it } from "vitest";
import { downloadPath, detectOs, groupCode, helpLookup } from "../src/help-lookup.js";

const found = { tenant: "AAAAAAAAAAAAAAAA", company: "Riverside Hotel", technician: { displayName: "Somchai P.", account: "somchai.p" }, link: "k7Qx".padEnd(43, "A"), linkExpiresAt: "2026-12-14T08:15:00.000Z" };
const reply = (status: number, body?: unknown) => (async () => new Response(body === undefined ? null : JSON.stringify(body), { status })) as unknown as typeof fetch;

describe("detectOs", () => {
  it("tells Windows and Mac apart; everything else is 'other'", () => {
    expect(detectOs({ userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64)", platform: "Win32" })).toBe("win");
    expect(detectOs({ userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)", platform: "MacIntel" })).toBe("mac");
    expect(detectOs({ userAgent: "Mozilla/5.0 (X11; Linux x86_64)", platform: "Linux x86_64" })).toBe("other");
    expect(detectOs({ userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X)", platform: "iPhone" })).toBe("other");
    expect(detectOs({ userAgent: "Mozilla/5.0 (Linux; Android 14)", platform: "Linux armv8l" })).toBe("other");
    expect(detectOs({})).toBe("other");
  });
  it("prefers userAgentData.platform", () => {
    expect(detectOs({ userAgent: "x", userAgentData: { platform: "macOS" } })).toBe("mac");
    expect(detectOs({ userAgent: "x", userAgentData: { platform: "Windows" } })).toBe("win");
  });
  it("downloads are Talio's own per-person paths /d/<link>/<os>, never GitHub, and never hold the code", () => {
    const L = "k7Qx".padEnd(43, "A");
    expect(downloadPath(L, "win")).toBe(`/d/${L}/win`);
    expect(downloadPath(L, "mac")).toBe(`/d/${L}/mac`);
    expect(downloadPath(L, "mac")).not.toMatch(/\d{9}|github/i);
  });
});

describe("groupCode", () => {
  it("groups nine digits, leaves anything else alone", () => {
    expect(groupCode("482915736")).toBe("482 915 736");
    expect(groupCode(" 482-915 736 ")).toBe("482 915 736");
    expect(groupCode("4829")).toBe("4829");
  });
});

describe("helpLookup", () => {
  it("posts the code in the body to help.lookup, nothing else, and never in the address", async () => {
    let seen: { url: string; init: RequestInit } | undefined;
    const f = (async (url: string, init: RequestInit) => ((seen = { url, init }), new Response(JSON.stringify(found), { status: 200 }))) as unknown as typeof fetch;
    const r = await helpLookup(f, "https://fn.example/functions/v1/talio-tassist/", "482 915 736");
    expect(r).toEqual({ ok: true, found });
    expect(seen!.url).toBe("https://fn.example/functions/v1/talio-tassist/help.lookup");
    expect(seen!.url).not.toMatch(/\d{9}/);
    expect(JSON.parse(String(seen!.init.body))).toEqual({ code: "482915736" });
    expect(seen!.init.method).toBe("POST");
    expect(seen!.init.referrerPolicy).toBe("no-referrer");
    expect(seen!.init.credentials).toBe("omit");
  });
  it("refuses a code that is not nine digits without calling the server", async () => {
    let n = 0;
    const f = (async () => (n++, new Response("{}"))) as unknown as typeof fetch;
    expect((await helpLookup(f, "https://x", "12345")).ok).toBe(false);
    expect(n).toBe(0);
  });
  it("maps 404, 429, other statuses, network errors and odd answers to one plain message each", async () => {
    const msg = async (f: typeof fetch) => { const r = await helpLookup(f, "https://x", "482915736"); return r.ok ? "" : r.message; };
    expect(await msg(reply(404, { error: "not_found" }))).toMatch(/not valid|expired|already used/);
    expect(await msg(reply(429, {}))).toMatch(/Too many.*Wait/);
    expect(await msg(reply(429, { error: "rate_limited", message: "Too many download links for this session" }))).toBe("This code has been looked up too many times. Ask IT for a new code.");
    expect(await msg(reply(500))).toMatch(/refused/);
    expect(await msg((async () => { throw new Error("offline"); }) as unknown as typeof fetch)).toMatch(/Could not reach/);
    expect(await msg(reply(200, { ...found, token: "x" }))).toMatch(/Unexpected/);
    expect(await msg(reply(200, { tenant: "bad" }))).toMatch(/Unexpected/);
  });
});
