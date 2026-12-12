// Way 1 (docs/design/v2-ways-to-help.md D-W1): the code-first help page. Pure helpers, so they are tested without a browser.
import { HelpLookupResponseSchema, safeParse, type HelpLookupResponse } from "@t-assistance/protocol";

export type Os = "win" | "mac" | "other";
/** Windows or Mac from the browser's own words. A phone, tablet, Linux or an unknown system is "other" (the page then shows both downloads). */
export function detectOs(nav: { userAgent?: string; platform?: string; userAgentData?: { platform?: string } }): Os {
  const ua = nav.userAgent ?? "", p = (nav.userAgentData?.platform ?? nav.platform ?? "").toLowerCase();
  if (/android|iphone|ipod|ipad|cros|linux|x11/i.test(ua) && !/windows/i.test(ua)) return "other";
  if (p.includes("win") || /windows/i.test(ua)) return "win";
  if (p.includes("mac") || /macintosh|mac os x/i.test(ua)) return "mac";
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

export type LookupOutcome = { ok: true; found: HelpLookupResponse } | { ok: false; message: string };
/**
 * Asks the function which company and technician a code belongs to. The code travels in the request BODY only: never in an
 * address, so never in history, a referrer or a log. It does not use the code up.
 */
export async function helpLookup(fetchFn: typeof fetch, baseUrl: string, code: string): Promise<LookupOutcome> {
  const digits = code.replace(/[\s-]/g, "");
  if (!/^\d{9}$/.test(digits)) return { ok: false, message: "The code has 9 digits." };
  let res: Response;
  try {
    res = await fetchFn(`${baseUrl.replace(/\/+$/, "")}/help.lookup`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ code: digits }),
      credentials: "omit", cache: "no-store", referrerPolicy: "no-referrer", signal: AbortSignal.timeout(15_000) });
  } catch { return { ok: false, message: "Could not reach the support server." }; }
  if (res.status === 404) return { ok: false, message: "That code is not valid, has expired, or was already used. Ask IT for a new code." };
  if (res.status === 429) {
    // The function says "download links" when THIS code was looked up too often (five links per session): waiting does not help, IT must start a new session.
    const b = (await res.json().catch(() => null)) as { message?: unknown } | null;
    if (b && typeof b.message === "string" && /download links/i.test(b.message)) return { ok: false, message: "This code has been looked up too many times. Ask IT for a new code." };
    return { ok: false, message: "Too many attempts. Wait a few minutes and try again, or ask IT for a new code." };
  }
  if (!res.ok) return { ok: false, message: `The support server refused the request (${res.status}).` };
  const parsed = safeParse(HelpLookupResponseSchema, await res.json().catch(() => null));
  if (!parsed.ok) return { ok: false, message: "Unexpected answer from the support server." };
  return { ok: true, found: parsed.value };
}
