import { describe, expect, it } from "vitest";
import { downloadPath, detectOs, foundFromLookup, foundFromStatus, groupCode, groupInput, helpLookup, linkStatus, prefillFromSearch } from "../src/help-lookup.js";

const found = { tenant: "AAAAAAAAAAAAAAAA", company: "Riverside Hotel", technician: { displayName: "Somchai P.", account: "somchai.p" }, link: "k7Qx".padEnd(43, "A"), linkExpiresAt: "2026-12-14T08:15:00.000Z" };
const reply = (status: number, body?: unknown) => (async () => new Response(body === undefined ? null : JSON.stringify(body), { status })) as unknown as typeof fetch;

describe("detectOs", () => {
  it("gives mac, win, phone or other (D-H7)", () => {
    expect(detectOs({ userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64)", platform: "Win32" })).toBe("win");
    expect(detectOs({ userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)", platform: "MacIntel", maxTouchPoints: 0 })).toBe("mac");
    expect(detectOs({ userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X)", platform: "iPhone", maxTouchPoints: 5 })).toBe("phone");
    expect(detectOs({ userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)", platform: "MacIntel", maxTouchPoints: 5 })).toBe("phone");   // an iPad that says Macintosh
    expect(detectOs({ userAgent: "Mozilla/5.0 (iPad; CPU OS 17_0 like Mac OS X)", platform: "iPad" })).toBe("phone");
    expect(detectOs({ userAgent: "Mozilla/5.0 (Linux; Android 14; Pixel)", platform: "Linux armv8l" })).toBe("phone");
    expect(detectOs({ userAgent: "x", userAgentData: { platform: "Android", mobile: true } })).toBe("phone");
    expect(detectOs({ userAgent: "Mozilla/5.0 (X11; Linux x86_64)", platform: "Linux x86_64" })).toBe("other");
    expect(detectOs({ userAgent: "Mozilla/5.0 (X11; CrOS x86_64 14541.0.0)", platform: "Linux x86_64" })).toBe("other");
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

describe("groupInput (live 3-3-3 grouping)", () => {
  it("groups digits and keeps the caret after the same digit", () => {
    expect(groupInput("482915736")).toEqual({ value: "482 915 736", caret: 11 });
    expect(groupInput("4829", 4)).toEqual({ value: "482 9", caret: 5 });
    expect(groupInput("4829", 2)).toEqual({ value: "482 9", caret: 2 });
    expect(groupInput("4829", 3)).toEqual({ value: "482 9", caret: 3 });
    expect(groupInput("482 915", 4)).toEqual({ value: "482 915", caret: 3 });   // the caret was after the space: it stays after the 3rd digit
    expect(groupInput("", 0)).toEqual({ value: "", caret: 0 });
  });
  it("pasting 482-915 736 gives the same result; letters and extra digits are dropped", () => {
    expect(groupInput("482-915 736").value).toBe("482 915 736");
    expect(groupInput(" 482 915 736 ").value).toBe("482 915 736");
    expect(groupInput("48a2b9").value).toBe("482 9");
    expect(groupInput("12345678901234").value).toBe("123 456 789");
  });
});

describe("prefillFromSearch (?c=, D-H9)", () => {
  it("accepts exactly nine digits", () => {
    expect(prefillFromSearch("?c=482915736")).toBe("482 915 736");
    expect(prefillFromSearch("?l=th&c=482915736")).toBe("482 915 736");
  });
  it("anything else gives nothing", () => {
    expect(prefillFromSearch("?c=12345")).toBeUndefined();
    expect(prefillFromSearch("?c=48291573x")).toBeUndefined();
    expect(prefillFromSearch("?c=4829157361")).toBeUndefined();
    expect(prefillFromSearch("?c=482%20915%20736")).toBeUndefined();
    expect(prefillFromSearch("")).toBeUndefined();
    expect(prefillFromSearch("?x=482915736")).toBeUndefined();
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
    expect(await msg(reply(200, { ...found, timeZone: "Asia/Vientiane" }))).toBe("");   // the new optional fields parse
    expect(await msg(reply(429, {}))).toMatch(/Too many.*Wait/);
    expect(await msg(reply(429, { error: "rate_limited", message: "Too many download links for this session" }))).toBe("This code has been looked up too many times. Ask IT for a new code.");
    expect(await msg(reply(500))).toMatch(/refused/);
    expect(await msg((async () => { throw new Error("offline"); }) as unknown as typeof fetch)).toMatch(/Could not reach/);
    expect(await msg(reply(200, { ...found, token: "x" }))).toMatch(/Unexpected/);
    expect(await msg(reply(200, { tenant: "bad" }))).toMatch(/Unexpected/);
  });
});

describe("linkStatus (the e-mailed /d/<L> page)", () => {
  const L = "k7Qx".padEnd(43, "A");
  const okBody = { valid: true, company: "Riverside Hotel", technicianName: "Somchai P.", expiresAt: "2026-12-14T09:00:00.000Z" };
  it("posts the link in the body to link.status and nothing else", async () => {
    let seen: { url: string; init: RequestInit } | undefined;
    const f = (async (url: string, init: RequestInit) => ((seen = { url, init }), new Response(JSON.stringify(okBody), { status: 200 }))) as unknown as typeof fetch;
    const r = await linkStatus(f, "https://fn.example/functions/v1/talio-tassist/", L);
    expect(r).toEqual({ ok: true, status: okBody });
    expect(seen!.url).toBe("https://fn.example/functions/v1/talio-tassist/link.status");
    expect(JSON.parse(String(seen!.init.body))).toEqual({ link: L });
    expect(seen!.init.referrerPolicy).toBe("no-referrer");
    expect(seen!.init.credentials).toBe("omit");
  });
  it("a 404 is badLink and a 429 is tooMany", async () => {
    const k = async (f: typeof fetch) => { const r = await linkStatus(f, "https://x", L); return r.ok ? "" : r.key; };
    expect(await k(reply(404, { error: "not_found" }))).toBe("badLink");
    expect(await k(reply(429, {}))).toBe("tooMany");
    expect(await k(reply(500))).toBe("offline");
    expect(await k((async () => { throw new Error("offline"); }) as unknown as typeof fetch)).toBe("offline");
    const bad = await linkStatus(reply(404, {}), "https://x", L);
    expect(!bad.ok && bad.message).toMatch(/expired or was already used/);
  });
  it("the strict parse accepts the old shape and the new shape and refuses an unknown key", async () => {
    const REF = "3-" + "A".repeat(22);
    expect((await linkStatus(reply(200, okBody), "https://x", L)).ok).toBe(true);
    expect((await linkStatus(reply(200, { ...okBody, technicianAccount: "somchai.p", timeZone: "Asia/Vientiane", logo: { src: `/help/logo/${REF}`, w: 180, h: 72 } }), "https://x", L)).ok).toBe(true);
    expect((await linkStatus(reply(200, { ...okBody, token: "x" }), "https://x", L)).ok).toBe(false);
    expect((await linkStatus(reply(200, { ...okBody, logo: { src: "https://evil/x", w: 1, h: 1 } }), "https://x", L)).ok).toBe(false);
    expect((await linkStatus(reply(200, { ...okBody, valid: false }), "https://x", L)).ok).toBe(false);
  });
  it("both answers become the same Found shape", () => {
    const a = foundFromLookup(found);
    const b = foundFromStatus(found.link, { valid: true, company: found.company, technicianName: "Somchai P.", technicianAccount: "somchai.p", expiresAt: found.linkExpiresAt });
    expect(a.company).toBe(b.company); expect(a.technicianName).toBe(b.technicianName); expect(a.technicianAccount).toBe(b.technicianAccount);
    expect(a.link).toBe(b.link); expect(a.expiresAt).toBe(b.expiresAt);
    expect(a.tenant).toBe("AAAAAAAAAAAAAAAA"); expect(b.tenant).toBeUndefined();
  });
});
