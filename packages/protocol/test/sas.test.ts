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

describe("SAS round limits (review N1, V1)", () => {
  it("refuses a too-fast retry without it being a mismatch, but it still uses up an unconfirmed round", () => {
    let t = 1_000_000;
    const l = new SasRoundLimiter({}, () => t);
    expect(l.take("p")).toBe("ok");
    t += 500;
    expect(l.take("p")).toBe("too_fast");
    t += 2000;
    expect(l.take("p")).toBe("ok"); // third unconfirmed round
    t += 2000;
    expect(l.take("p")).toBe("session");
    t += 3600_000;
    expect(l.take("p")).toBe("session"); // time does not give a session more rounds
    expect(l.take("other")).toBe("ok"); // per participant
  });
  it("only a confirmed (correctly typed) round refills the budget", () => {
    let t = 0;
    const l = new SasRoundLimiter({}, () => t);
    for (let cycle = 0; cycle < 10; cycle++) {
      for (let i = 0; i < 3; i++) {
        expect(l.take("p"), `cycle ${cycle} round ${i}`).toBe("ok");
        t += 2100;
      }
      l.confirm("p"); // the employee typed the code
    }
    // without a confirmation the budget stays spent
    for (let i = 0; i < 3; i++) {
      expect(l.take("q")).toBe("ok");
      t += 2100;
    }
    expect(l.take("q")).not.toBe("ok");
    expect(l.take("p")).toBe("ok");
    l.confirm("other"); // confirming someone else refills nobody
    expect(l.take("q")).not.toBe("ok");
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
  it("keeps the chance per unconfirmed streak at about one in a million per round, at most 3 in a million", () => {
    // Each round is one try at a 6-digit collision (1e-6). A streak of unconfirmed rounds is capped at
    // LIMITS.sasRoundsPerSession; a new streak needs the employee to type a correct code (a verified, not
    // an intercepted, connection). Without the cap: ~7.5 % in ten minutes at 130 rounds a second.
    const capped = sasInterceptionBound(LIMITS.sasRoundsPerSession);
    expect(LIMITS.sasRoundsPerSession).toBe(3);
    expect(capped).toBeLessThanOrEqual(3.0001e-6);
    expect(capped).toBeGreaterThan(2.9e-6);
    expect(sasInterceptionBound(130 * 600)).toBeGreaterThan(0.07);
    expect(LIMITS.sasRoundsPerWindow).toBeLessThanOrEqual(LIMITS.sasRoundsPerSession);
  });
});
