// Talio licence report (owner, 23 Dec 2026: "make all the apps communicate with the licence control"; "Detect install
// without licence"). Only the installed agent (service mode) reports: once at start and once a day it tells the Talio
// Licensing Portal (talio-app-checkin) that T-Assistance is installed on this computer, with this install's own random
// number (kept in the service's data folder, private to SYSTEM/root), the computer's name, the system, the agent's version
// and the licence file IT put in the Talio licence folder (tassist.lic), if any. It is checked here too, with Talio's public
// keys, and written to the local log. Nothing is locked, nothing is received but an answer, and no session, user, file
// or command is ever sent. Offline, or with TASSIST_NO_LICENCE_CHECKIN=1, nothing is sent.
// Same rules as Talio-Enterprise-Suite apps-licence/talio-licence.cjs.
import { randomUUID, webcrypto } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { hostname, release, type } from "node:os";
import { join, win32 } from "node:path";

export const CHECKIN_URL = "https://fanxtlynaooxywfgtird.supabase.co/functions/v1/talio-app-checkin";
type Jwk = { kty: string; crv: string; x: string; y: string };
// The Licensing Portal's key, and the older licence generator's (owner: "Both keys"). Public halves only.
export const TALIO_PUBLIC_KEYS: Jwk[] = [
  { kty: "EC", crv: "P-256", x: "AQ_xvbSy20gK6bzC0_Tgnn9fMgvwA_-Imw7Fb9qjUm4", y: "YBYHjsg_kJj7_q83LvEL0SdL4qttWI5WROpKlSI8Wzw" },
  { kty: "EC", crv: "P-256", x: "S9jonpg2HzCUUQ3AfIXYI1n3GZL-q1oD-twkfV11gjU", y: "gPQf4Of8d2hGmc4I6Rf-Kfnalv1ZkYmxKxgYWh_JkHE" },
];
const DAY = 86400000;

/** The Talio licence folder of this computer (IT puts tassist.lic there). */
export function licenceDir(platform: NodeJS.Platform = process.platform, env: Record<string, string | undefined> = process.env): string {
  if (env.TALIO_LICENCE_TEST_DIR) return env.TALIO_LICENCE_TEST_DIR;
  if (platform === "win32") return win32.join(env.ProgramData ?? "C:\\ProgramData", "Talio", "licence");
  if (platform === "darwin") return "/Library/Application Support/Talio/licence";
  return "/etc/talio/licence";
}

export type LicenceState = { state: "licensed" | "expiring" | "grace" | "ended" | "none" | "invalid" | "other_app"; id?: string; customer?: string; expires?: string | null };

/** What the licence file says for T-Assistance, offline. */
export async function readLicence(text: string, keys: Jwk[] = TALIO_PUBLIC_KEYS, now = Date.now()): Promise<LicenceState> {
  if (!text.trim()) return { state: "none" };
  let f: { talio_licence?: number; payload?: string; sig?: string }, l: Record<string, unknown>;
  try { f = JSON.parse(text); l = JSON.parse(Buffer.from(String(f.payload), "base64url").toString("utf8")); } catch { return { state: "invalid" }; }
  if (f.talio_licence !== 1 || typeof f.payload !== "string" || typeof f.sig !== "string") return { state: "invalid" };
  let good = false;
  for (const k of keys) {
    try {
      const key = await webcrypto.subtle.importKey("jwk", { ...k, ext: true }, { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
      if (await webcrypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, key, Buffer.from(f.sig, "base64url"), new TextEncoder().encode(f.payload))) { good = true; break; }
    } catch { /* next key */ }
  }
  if (!good) return { state: "invalid" };
  const id = typeof l.id === "string" ? l.id : undefined, customer = typeof l.customer === "string" ? l.customer : undefined, expires = typeof l.expires === "string" ? l.expires : null;
  const forThis = l.app === 1 ? l.product === "tassist" : Array.isArray(l.apps) && l.apps.includes("tassist");
  if (!forThis) return { state: "other_app", id, customer, expires };
  if (!expires) return { state: "licensed", id, customer, expires };
  const days = Math.ceil((Date.parse(`${expires}T23:59:59Z`) - now) / DAY);
  return { state: days > 30 ? "licensed" : days > 0 ? "expiring" : days > -7 ? "grace" : "ended", id, customer, expires };
}

/** This install's own number, made once and kept in the service's private data folder. */
export function installId(dataDir: string): string {
  const f = join(dataDir, "talio-install-id");
  try { const v = readFileSync(f, "utf8").trim(); if (/^[A-Za-z0-9-]{8,64}$/.test(v)) return v; } catch { /* make one */ }
  const id = randomUUID();
  try { mkdirSync(dataDir, { recursive: true }); writeFileSync(f, `${id}\n`, { mode: 0o600 }); } catch { /* still report with it */ }
  return id;
}

export type Report = { log?: (e: { type: string; outcome?: "success" | "failure"; detail?: Record<string, string | number | boolean | null> }) => void; fetchImpl?: typeof fetch; url?: string; version: string; dataDir: string };

/** One report: check the file, tell the Portal. Answers what the Portal said, or { ok: false } offline. */
export async function reportOnce(o: Report): Promise<{ ok: boolean; state?: string; local: LicenceState }> {
  const file = join(licenceDir(), "tassist.lic");
  let text = ""; try { if (existsSync(file)) text = readFileSync(file, "utf8").slice(0, 8000); } catch { text = ""; }
  const local = await readLicence(text);
  const body = { product: "tassist", install: installId(o.dataDir), device: hostname().slice(0, 80), os: `${type()} ${release()}`.slice(0, 40), version: o.version.slice(0, 30), site: "", licence: text };
  try {
    const r = await (o.fetchImpl ?? fetch)(o.url ?? CHECKIN_URL, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(10000) });
    const j = (await r.json().catch(() => ({}))) as { state?: string };
    o.log?.({ type: "talio.licence", outcome: r.ok ? "success" : "failure", detail: { local: local.state, portal: j.state ?? null, licence: local.id ?? null } });
    return { ok: r.ok, state: j.state, local };
  } catch {
    o.log?.({ type: "talio.licence", outcome: "failure", detail: { local: local.state, portal: "offline", licence: local.id ?? null } });
    return { ok: false, local };
  }
}

/** Report now and once a day, for as long as the service runs. */
export function startLicenceReport(o: Report): { stop: () => void } {
  if (process.env.TASSIST_NO_LICENCE_CHECKIN === "1") return { stop: () => {} };
  let timer: NodeJS.Timeout | null = null, wait = 60000;
  const loop = async () => { const r = await reportOnce(o).catch(() => ({ ok: false })); wait = r.ok ? DAY : Math.min(wait * 2, 3600000); timer = setTimeout(loop, wait); timer.unref(); };
  void loop();
  return { stop: () => { if (timer) clearTimeout(timer); } };
}
