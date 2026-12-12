import { sha256Hex, toHex } from "./hash.js";
import { LIMITS, SAS_COMMIT_DOMAIN, SAS_DOMAIN } from "./limits.js";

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

/**
 * Commit-before-reveal (ZRTP style). The endpoint fixes its DTLS certificate first and sends
 * `commitment = SHA-256(domain + fingerprint + "\n" + nonce)` through signaling BEFORE the technician
 * creates an offer. The nonce is revealed with the answer, and the technician refuses an answer whose
 * fingerprint and nonce do not hash to the commitment. A relay that wants the two SAS values to match
 * must therefore pick its certificate toward the technician before it can see the technician's
 * fingerprint, and its certificate toward the endpoint before it can see the endpoint's.
 */
export function newSasNonce(): string {
  return toHex(globalThis.crypto.getRandomValues(new Uint8Array(16)));
}

export async function computeSasCommitment(fingerprint: string, nonce: string): Promise<string> {
  const fp = normalizeFingerprint(fingerprint);
  if (!fp) throw new Error("invalid DTLS fingerprint");
  if (!/^[0-9a-f]{32}$/.test(nonce)) throw new Error("invalid SAS nonce");
  return sha256Hex(SAS_COMMIT_DOMAIN + fp + "\n" + nonce);
}

export async function verifySasCommitment(commitment: string, fingerprint: string, nonce: string): Promise<boolean> {
  try {
    const expected = await computeSasCommitment(fingerprint, nonce);
    // Public values: a plain comparison is fine, but keep it length-checked.
    return expected.length === commitment.length && expected === commitment;
  } catch {
    return false;
  }
}

export interface SasRoundLimits {
  minGapMs: number;
  perWindow: number;
  windowMs: number;
  perSession: number;
}

export const DEFAULT_SAS_ROUND_LIMITS: SasRoundLimits = {
  minGapMs: LIMITS.sasRoundMinGapMs,
  perWindow: LIMITS.sasRoundsPerWindow,
  windowMs: LIMITS.sasRoundWindowSeconds * 1000,
  perSession: LIMITS.sasRoundsPerSession,
};

/**
 * Upper bound on the chance that an interceptor who gets `rounds` commit/offer rounds ends up with matching
 * 6-digit codes in one of them: 1 - (1 - 1e-6)^rounds, about rounds x 1e-6.
 */
export function sasInterceptionBound(rounds: number): number {
  return 1 - Math.pow(1 - 1e-6, rounds);
}

/**
 * Rations UNCONFIRMED commit/offer rounds per participant (review N1, V1: a typed-correct code refills it). Without a limit a compromised server could run
 * ~100 rounds a second against the endpoint until two codes collide. Used by the agent and the web endpoint.
 */
export class SasRoundLimiter {
  private readonly rounds = new Map<string, number[]>();
  private readonly totals = new Map<string, number>();
  private readonly limits: SasRoundLimits;

  constructor(
    limits: Partial<SasRoundLimits> = {},
    private readonly now: () => number = () => Date.now(),
  ) {
    this.limits = { ...DEFAULT_SAS_ROUND_LIMITS, ...limits };
  }

  /**
   * Counts a round against the UNCONFIRMED budget. "too_fast" (inside the minimum gap) is refused and counted,
   * but is only a retry to be ignored, never a mismatch. "window" and "session" mean the budget of rounds
   * that no human has confirmed is spent: that alone is a suspected interception.
   */
  take(participantId: string): "ok" | "too_fast" | "window" | "session" {
    const t = this.now();
    const recent = (this.rounds.get(participantId) ?? []).filter((x) => t - x < this.limits.windowMs);
    const total = this.totals.get(participantId) ?? 0;
    if (total >= this.limits.perSession) return "session";
    if (recent.length >= this.limits.perWindow) return "window";
    const last = recent[recent.length - 1];
    recent.push(t);
    this.rounds.set(participantId, recent);
    this.totals.set(participantId, total + 1);
    if (last !== undefined && t - last < this.limits.minGapMs) return "too_fast";
    return "ok";
  }

  /**
   * The employee typed the correct code for this participant's round: refill the budget. This is the only
   * way to get more rounds, and it costs a correctly typed code that only a real connection can produce.
   */
  confirm(participantId: string): void {
    this.rounds.delete(participantId);
    this.totals.delete(participantId);
  }

  forget(participantId: string): void {
    this.rounds.delete(participantId);
    this.totals.delete(participantId);
  }
}
