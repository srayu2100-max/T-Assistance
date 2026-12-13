// Way 1 (docs/design/v2-ways-to-help.md D-W1) and the help redesign (docs/design/help-redesign.md): the code-first help page.
// Pure helpers, so they are tested without a browser.
import { HelpLookupResponseSchema, LinkStatusResponseSchema, safeParse, type HelpLookupResponse, type LinkStatusResponse, type LogoRef } from "@t-assistance/protocol";
import { STRINGS, type Key } from "./help-i18n.js";

export type Os = "mac" | "win" | "phone" | "other";
export interface NavLike { userAgent?: string; platform?: string; maxTouchPoints?: number; userAgentData?: { platform?: string; mobile?: boolean } }
/**
 * What the browser says it is (D-H7). `phone`: an iPhone, iPod, iPad (also one that calls itself a Mac but has touch points), Android, or
 * userAgentData.mobile. `other`: Linux, ChromeOS and anything unknown. The support app runs on Mac and Windows only.
 */
/** Chrome or Edge (not Opera, not Firefox): the browsers that may warn about an unsigned download and offer "Keep". */
export function warnsOnDownload(ua: string): boolean { return /\b(Chrome|Edg|EdgA|EdgiOS)\//.test(ua) && !/OPR\/|Firefox\//.test(ua); }

export function detectOs(nav: NavLike): Os {
  const ua = nav.userAgent ?? "", p = (nav.userAgentData?.platform ?? nav.platform ?? "").toLowerCase();
  if (nav.userAgentData?.mobile === true) return "phone";
  if (/iphone|ipod|ipad|android/i.test(ua) || p === "iphone" || p === "ipad") return "phone";
  const mac = p.includes("mac") || /macintosh|mac os x/i.test(ua);
  if (mac && (nav.maxTouchPoints ?? 0) > 1) return "phone";   // an iPad in desktop mode
  if (/cros|linux|x11/i.test(ua) && !/windows/i.test(ua) && !p.includes("win")) return "other";
  if (p.includes("win") || /windows/i.test(ua)) return "win";
  if (mac) return "mac";
  return "other";
}
/**
 * The per-person download on Talio's own address (W1b): `/d/<L>/<os>` streams the support app with this help link's one-time token
 * inside it, so the app joins by itself. `L` is the link from help.lookup (43 characters, base64url: safe in a path).
 */
export function downloadPath(link: string, os: "win" | "mac"): string { return `/d/${encodeURIComponent(link)}/${os}`; }

/** `482915736` or `482 915-736` becomes `482 915 736`; anything that is not nine digits is returned trimmed, unchanged. */
export function groupCode(input: string): string {
  const d = input.replace(/[\s-]/g, "");
  return /^\d{9}$/.test(d) ? `${d.slice(0, 3)} ${d.slice(3, 6)} ${d.slice(6)}` : input.trim();
}

/**
 * Live 3-3-3 grouping while typing or pasting (D-H7, section 2.3). Keeps only digits (spaces and dashes are separators), at most nine,
 * and puts the caret after the same number of digits it was after. `caret` is the position in `value` before grouping.
 */
export function groupInput(value: string, caret: number = value.length): { value: string; caret: number } {
  const at = Math.max(0, Math.min(caret, value.length));
  const digitsBefore = value.slice(0, at).replace(/\D/g, "").length;
  const digits = value.replace(/\D/g, "").slice(0, 9);
  const grouped = [digits.slice(0, 3), digits.slice(3, 6), digits.slice(6, 9)].filter(Boolean).join(" ");
  let seen = 0, pos = 0;
  const keep = Math.min(digitsBefore, digits.length);
  while (pos < grouped.length && seen < keep) { if (grouped[pos] !== " ") seen++; pos++; }
  return { value: grouped, caret: pos };
}

/** `?c=482915736` gives `482 915 736`. Anything but exactly nine digits gives nothing (D-H9). */
export function prefillFromSearch(search: string): string | undefined {
  const c = new URLSearchParams(search).get("c");
  return c !== null && /^\d{9}$/.test(c) ? groupCode(c) : undefined;
}

/** What the found card shows, from either answer. */
export interface Found {
  /** Code mode only: the company key for the browser-share path. */
  tenant?: string;
  company: string;
  technicianName: string;
  technicianAccount?: string;
  link: string;
  /** ISO time the link stops working. */
  expiresAt: string;
  timeZone?: string;
  logo?: LogoRef;
}
export function foundFromLookup(r: HelpLookupResponse): Found {
  return { tenant: r.tenant, company: r.company, technicianName: r.technician.displayName, ...(r.technician.account ? { technicianAccount: r.technician.account } : {}), link: r.link, expiresAt: r.linkExpiresAt, ...(r.timeZone ? { timeZone: r.timeZone } : {}), ...(r.logo ? { logo: r.logo } : {}) };
}
export function foundFromStatus(link: string, r: LinkStatusResponse): Found {
  return { company: r.company, technicianName: r.technicianName, ...(r.technicianAccount ? { technicianAccount: r.technicianAccount } : {}), link, expiresAt: r.expiresAt, ...(r.timeZone ? { timeZone: r.timeZone } : {}), ...(r.logo ? { logo: r.logo } : {}) };
}

/** `message` is the English text; `key` names the same text in every language (help-i18n). */
export type Failure = { ok: false; message: string; key: Key };
export type LookupOutcome = { ok: true; found: HelpLookupResponse } | Failure;
export type LinkOutcome = { ok: true; status: LinkStatusResponse } | Failure;
const fail = (key: Key, message: string = STRINGS.en[key]): Failure => ({ ok: false, key, message });

async function post(fetchFn: typeof fetch, baseUrl: string, action: string, body: unknown): Promise<Response | undefined> {
  try {
    return await fetchFn(`${baseUrl.replace(/\/+$/, "")}/${action}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
      credentials: "omit", cache: "no-store", referrerPolicy: "no-referrer", signal: AbortSignal.timeout(15_000) });
  } catch { return undefined; }
}
/** The same words for both public calls: 404 is a bad code or link, 429 depends on the server's message, anything else is "offline". */
async function failure(res: Response, bad: Key): Promise<Failure> {
  if (res.status === 404) return fail(bad);
  if (res.status === 429) {
    // The function says "download links" when THIS code was looked up too often (five links per session): waiting does not help, IT must start a new session.
    const b = (await res.json().catch(() => null)) as { message?: unknown } | null;
    if (b && typeof b.message === "string" && /download links/i.test(b.message)) return fail("usedUp");
    return fail("tooMany");
  }
  return fail("offline", `The support server refused the request (${res.status}).`);
}

/**
 * Asks the function which company and technician a code belongs to. The code travels in the request BODY only: never in an
 * address, so never in history, a referrer or a log. It does not use the code up.
 */
export async function helpLookup(fetchFn: typeof fetch, baseUrl: string, code: string): Promise<LookupOutcome> {
  const digits = code.replace(/[\s-]/g, "");
  if (!/^\d{9}$/.test(digits)) return fail("nine");
  const res = await post(fetchFn, baseUrl, "help.lookup", { code: digits });
  if (!res) return fail("offline");
  if (!res.ok) return failure(res, "badCode");
  const parsed = safeParse(HelpLookupResponseSchema, await res.json().catch(() => null));
  if (!parsed.ok) return fail("offline", "Unexpected answer from the support server.");
  return { ok: true, found: parsed.value };
}

/** What the page shows for an e-mailed link `/d/<L>`: the same card as after a code (D-H5). A 404 is one plain "expired or already used". */
export async function linkStatus(fetchFn: typeof fetch, baseUrl: string, link: string): Promise<LinkOutcome> {
  const res = await post(fetchFn, baseUrl, "link.status", { link });
  if (!res) return fail("offline");
  if (!res.ok) return failure(res, "badLink");
  const parsed = safeParse(LinkStatusResponseSchema, await res.json().catch(() => null));
  if (!parsed.ok) return fail("offline", "Unexpected answer from the support server.");
  return { ok: true, status: parsed.value };
}
