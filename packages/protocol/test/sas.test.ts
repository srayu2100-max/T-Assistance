import { describe, expect, it } from "vitest";
import { LIMITS, SasRoundLimiter, computeSas, computeSasCommitment, extractFingerprint, formatSas, newSasNonce, sasInterceptionBound, sha256Hex, verifySasCommitment } from "../src/index.js";

const A = Array.from({ length: 32 }, (_, i) => i.toString(16).padStart(2, "0").toUpperCase()).join(":");
const B = Array.from({ length: 32 }, (_, i) => (255 - i).toString(16).padStart(2, "0").toUpperCase()).join(":");

describe("computeSas", () => {
  it("is symmetric and six digits", async () => {
    const ab = await computeSas(A, B);
    const ba = await computeSas(B, A);
    expect(ab).toBe(ba);
    expect(ab).toMatch(/^\d{6}$/);
  });
  it("matches a stable test vector", async () => {
    expect(await computeSas(A, B)).toBe("259901");
  });
  it("differs when a fingerprint differs", async () => {
    const C = B.replace(/^../, "00");
    expect(await computeSas(A, C)).not.toBe(await computeSas(A, B));
  });
  it("accepts lower case and the sha-256 prefix", async () => {
    expect(await computeSas("sha-256 " + A.toLowerCase(), B)).toBe(await computeSas(A, B));
  });
  it("rejects malformed fingerprints", async () => {
    await expect(computeSas("zz", B)).rejects.toThrow();
  });
  it("formats with a space", () => {
    expect(formatSas("482913")).toBe("482 913");
  });
});

describe("extractFingerprint", () => {
  const sdp = (fp: string) => `v=0\r\no=- 1 2 IN IP4 0.0.0.0\r\ns=-\r\na=fingerprint:sha-256 ${fp}\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\n`;
  it("reads a sha-256 fingerprint", () => {
    expect(extractFingerprint(sdp(A))).toBe(A);
  });
  it("normalises case", () => {
    expect(extractFingerprint(sdp(A.toLowerCase()))).toBe(A);
  });
  it("returns null when absent, malformed or conflicting", () => {
    expect(extractFingerprint("v=0\r\n")).toBeNull();
    expect(extractFingerprint(sdp("AA:BB"))).toBeNull();
    expect(extractFingerprint(sdp(A) + `a=fingerprint:sha-256 ${B}\r\n`)).toBeNull();
  });
});

describe("sha256Hex", () => {
  it("hashes", async () => {
    expect(await sha256Hex("abc")).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
  });
});

describe("SAS commitment (review H1)", () => {
  const fp = Array(32).fill("AB").join(":");
  const other = Array(32).fill("CD").join(":");
  const nonce = "0123456789abcdef0123456789abcdef";
  it("verifies only the exact fingerprint and nonce, and is case-insensitive about the fingerprint", async () => {
    const c = await computeSasCommitment(fp, nonce);
    expect(c).toMatch(/^[0-9a-f]{64}$/);
    expect(await verifySasCommitment(c, fp, nonce)).toBe(true);
    expect(await verifySasCommitment(c, fp.toLowerCase(), nonce)).toBe(true);
    expect(await verifySasCommitment(c, other, nonce)).toBe(false);
    expect(await verifySasCommitment(c, fp, "f".repeat(32))).toBe(false);
    expect(await verifySasCommitment("0".repeat(64), fp, nonce)).toBe(false);
    expect(await verifySasCommitment("short", fp, nonce)).toBe(false);
    expect(await verifySasCommitment(c, "not a fingerprint", nonce)).toBe(false);
  });
  it("rejects malformed inputs and makes fresh nonces", async () => {
    await expect(computeSasCommitment(fp, "xyz")).rejects.toThrow();
    await expect(computeSasCommitment("zz", nonce)).rejects.toThrow();
    const a = newSasNonce();
    expect(a).toMatch(/^[0-9a-f]{32}$/);
    expect(newSasNonce()).not.toBe(a);
  });
});

describe("SAS round limits (review N1)", () => {
  it("allows 3 rounds a session, 3 per 5 minutes and 2 s apart by default", () => {
    let t = 1_000_000;
    const l = new SasRoundLimiter({}, () => t);
    expect(l.take("p")).toBe("ok");
    t += 500;
    expect(l.take("p")).toBe("too_fast");
    t += 2000;
    expect(l.take("p")).toBe("ok");
    t += 2000;
    expect(l.take("p")).toBe("ok");
    t += 2000;
    expect(l.take("p")).toBe("session");
    t += 3600_000;
    expect(l.take("p")).toBe("session"); // time does not give a session more rounds
    expect(l.take("other")).toBe("ok"); // per participant
  });
  it("the window cap bites before the session cap when the session allowance is larger", () => {
    let t = 0;
    const l = new SasRoundLimiter({ perSession: 10 }, () => t);
    for (let i = 0; i < 3; i++) {
      expect(l.take("p")).toBe("ok");
      t += 2100;
    }
    expect(l.take("p")).toBe("window");
    t += 300_000;
    expect(l.take("p")).toBe("ok");
  });
  it("keeps the interception chance per session at about one in a million, at most 3 in a million", () => {
    // Each round is one try at a 6-digit collision (1e-6). Even with a fast attacker (130 rounds a second)
    // only LIMITS.sasRoundsPerSession rounds are answered; without the cap it would be ~7.5 % in ten minutes.
    const capped = sasInterceptionBound(LIMITS.sasRoundsPerSession);
    expect(LIMITS.sasRoundsPerSession).toBe(3);
    expect(capped).toBeLessThanOrEqual(3.0001e-6);
    expect(capped).toBeGreaterThan(2.9e-6);
    const unlimited = sasInterceptionBound(130 * 600);
    expect(unlimited).toBeGreaterThan(0.07);
    // a two-mismatch removal means failed typed attempts never add rounds beyond the cap either
    expect(LIMITS.sasRoundsPerWindow).toBeLessThanOrEqual(LIMITS.sasRoundsPerSession);
  });
});
