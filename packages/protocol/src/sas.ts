import { SAS_DOMAIN } from "./limits.js";

/**
 * Normalise a DTLS fingerprint to upper-case hex bytes joined by colons.
 * Accepts an optional leading "sha-256 " token. Returns null if malformed.
 */
export function normalizeFingerprint(fp: string): string | null {
  const m = /^(?:sha-256\s+)?([0-9A-Fa-f]{2}(?::[0-9A-Fa-f]{2}){31})$/.exec(fp.trim());
  return m?.[1] ? m[1].toUpperCase() : null;
}

/**
 * Reads the `a=fingerprint:sha-256 XX:XX:...` attribute from an SDP.
 * Returns null when there is none, when it is malformed, or when the SDP carries
 * several different sha-256 fingerprints (ambiguous, so refused).
 */
export function extractFingerprint(sdp: string): string | null {
  const found = new Set<string>();
  for (const line of sdp.split(/\r?\n/)) {
    const m = /^a=fingerprint:sha-256\s+(\S+)\s*$/i.exec(line);
    if (!m?.[1]) continue;
    const norm = normalizeFingerprint(m[1]);
    if (!norm) return null;
    found.add(norm);
  }
  if (found.size !== 1) return null;
  return [...found][0] ?? null;
}

/**
 * Short authentication string: SHA-256 over "tassist-sas-v1\n" + the two
 * fingerprints sorted and joined by "\n"; first 4 bytes big-endian uint32
 * mod 1 000 000, zero-padded to 6 digits. Symmetric in its arguments.
 */
export async function computeSas(fpA: string, fpB: string): Promise<string> {
  const a = normalizeFingerprint(fpA);
  const b = normalizeFingerprint(fpB);
  if (!a || !b) throw new Error("invalid DTLS fingerprint");
  const [lo, hi] = [a, b].sort();
  const data = new TextEncoder().encode(SAS_DOMAIN + lo + "\n" + hi);
  const digest = new Uint8Array(await globalThis.crypto.subtle.digest("SHA-256", data));
  const n = ((digest[0]! << 24) | (digest[1]! << 16) | (digest[2]! << 8) | digest[3]!) >>> 0;
  return String(n % 1_000_000).padStart(6, "0");
}

/** "482913" -> "482 913" */
export function formatSas(sas: string): string {
  return sas.length === 6 ? `${sas.slice(0, 3)} ${sas.slice(3)}` : sas;
}
