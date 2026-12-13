import { describe, expect, it } from "vitest";
import { createHash, generateKeyPairSync, createVerify, createSign } from "node:crypto";
import {
  DEVICE_COMMIT_DOMAIN,
  DEVICE_PROOF_DOMAIN,
  DevicePolicySchema,
  TaDeviceHeartbeatSchema,
  TaDeviceHelpSchema,
  TaDeviceMailSchema,
  TaDeviceSessionRefuseSchema,
  TaDeviceStateSchema,
  TaEnrolRequestSchema,
  TaEnrolResponseSchema,
  TaJoinRequestSchema,
  bytesToBase64Url,
  deviceCommitMessage,
  deviceEnrolMessage,
  deviceKeyThumbprint,
  deviceProofMessage,
  LIMITS,
} from "../src/index.js";

const key = { kty: "EC", crv: "P-256", x: "x".repeat(43), y: "y".repeat(43) };
const token = "A".repeat(43);
const tenant = "ABCDEFGHIJKLMNOP";
const facts = {
  hostname: "pc-01", platform: "windows", os: "Windows 11", osBuild: "26100", serial: null,
  domainJoined: true, mdmManaged: false, agentVersion: "2.0.0",
};
const policy = {
  whenPresent: "ask", whenNobody: "senior", caps: ["view", "control", "sysinfo", "shell"],
  hours: [{ day: 1, from: "08:00", to: "18:00" }], maxMinutes: 60, requireReason: true,
};
const tech = { displayName: "A", teams: [] };
const participant = {
  id: "p1",
  technician: { id: "oidc:1", displayName: "A", teams: [], roles: ["senior_technician"] },
  isOwner: true, ceiling: ["view"], consent: [], state: "pending_employee", sasConfirmed: false,
  joinedAt: "2026-01-01T00:00:00Z",
};

describe("enrolment", () => {
  const ok = { token, tenant, protocol: 3, deviceKey: key, proof: "P".repeat(86), facts };
  it("accepts a good request and returns pending", () => {
    expect(TaEnrolRequestSchema.safeParse(ok).success).toBe(true);
    expect(TaEnrolRequestSchema.safeParse({ ...ok, facts: { ...facts, platform: "macos", serial: "C02X", domainJoined: null, mdmManaged: true } }).success).toBe(true);
    expect(TaEnrolResponseSchema.safeParse({ assetId: "a1", state: "pending" }).success).toBe(true);
    expect(TaEnrolResponseSchema.safeParse({ assetId: "a1", state: "active" }).success).toBe(false);
  });
  it("refuses protocol 2, a short token, a bad tenant, Linux, extra keys", () => {
    expect(TaEnrolRequestSchema.safeParse({ ...ok, protocol: 2 }).success).toBe(false);
    expect(TaEnrolRequestSchema.safeParse({ ...ok, token: "A".repeat(42) }).success).toBe(false);
    expect(TaEnrolRequestSchema.safeParse({ ...ok, token: "A".repeat(42) + "+" }).success).toBe(false);
    expect(TaEnrolRequestSchema.safeParse({ ...ok, tenant: "short" }).success).toBe(false);
    expect(TaEnrolRequestSchema.safeParse({ ...ok, facts: { ...facts, platform: "linux" } }).success).toBe(false);
    expect(TaEnrolRequestSchema.safeParse({ ...ok, extra: 1 }).success).toBe(false);
    expect(TaEnrolRequestSchema.safeParse({ ...ok, deviceKey: { ...key, crv: "P-384" } }).success).toBe(false);
  });
  it("the enrolment must carry a 64-byte proof of the key and the proof message is fixed", () => {
    expect(TaEnrolRequestSchema.safeParse({ token, tenant, protocol: 3, deviceKey: key, facts }).success).toBe(false);
    expect(TaEnrolRequestSchema.safeParse({ ...ok, proof: "P".repeat(85) }).success).toBe(false);
    expect(deviceEnrolMessage(tenant, "a".repeat(64))).toBe(`tassist-device-enrol-v1\n${tenant}\n${"a".repeat(64)}`);
    expect(() => deviceEnrolMessage(tenant, "A".repeat(64))).toThrow();
    expect(() => deviceEnrolMessage("x\ny", "a".repeat(64))).toThrow();
  });
  it("a protocol 3 agent may join an attended session with protocol 3 (and 2 still works)", () => {
    const j = { code: "123456789", tenant, endpoint: { kind: "agent", platform: "windows" }, deviceKey: key };
    expect(TaJoinRequestSchema.safeParse({ ...j, protocol: 2 }).success).toBe(true);
    expect(TaJoinRequestSchema.safeParse({ ...j, protocol: 3 }).success).toBe(true);
    expect(TaJoinRequestSchema.safeParse({ ...j, protocol: 4 }).success).toBe(false);
    expect(TaJoinRequestSchema.safeParse({ ...j, protocol: 3, endpoint: { kind: "agent", platform: "macos", protocol: 3, mode: "unattended", runsAs: "system" } }).success).toBe(true);
  });
});

describe("policy", () => {
  it("accepts a good policy and refuses out-of-range values", () => {
    expect(DevicePolicySchema.safeParse(policy).success).toBe(true);
    expect(DevicePolicySchema.safeParse({ ...policy, hours: null }).success).toBe(true);
    expect(DevicePolicySchema.safeParse({ ...policy, whenPresent: "hidden" }).success).toBe(false);
    expect(DevicePolicySchema.safeParse({ ...policy, whenNobody: "everyone" }).success).toBe(false);
    expect(DevicePolicySchema.safeParse({ ...policy, maxMinutes: 4 }).success).toBe(false);
    expect(DevicePolicySchema.safeParse({ ...policy, maxMinutes: 721 }).success).toBe(false);
    expect(DevicePolicySchema.safeParse({ ...policy, caps: ["root"] }).success).toBe(false);
    expect(DevicePolicySchema.safeParse({ ...policy, hours: [{ day: 7, from: "08:00", to: "18:00" }] }).success).toBe(false);
    expect(DevicePolicySchema.safeParse({ ...policy, hours: [{ day: 1, from: "8:00", to: "18:00" }] }).success).toBe(false);
    expect(DevicePolicySchema.safeParse({ ...policy, hours: [{ day: 1, from: "08:00", to: "24:00" }] }).success).toBe(false);
    expect(DevicePolicySchema.safeParse({ ...policy, hours: Array(15).fill({ day: 1, from: "08:00", to: "09:00" }) }).success).toBe(false);
    expect(DevicePolicySchema.safeParse({ ...policy, requireReason: "yes" }).success).toBe(false);
    expect(DevicePolicySchema.safeParse({ ...policy, extra: 1 }).success).toBe(false);
  });
  it("there is no hidden mode: whenPresent has only ask and notify", () => {
    expect(DevicePolicySchema.shape.whenPresent.options).toEqual(["ask", "notify"]);
  });
});

describe("device state, heartbeat, help", () => {
  it("state", () => {
    const st = { state: "active", doorbell: "abcdefghijklmnopqrstuvwxyz".slice(0, 26).replace(/[a-z]/g, (c) => (/[a-z2-7]/.test(c) ? c : "a")), connection: "always", policy };
    expect(TaDeviceStateSchema.safeParse(st).success).toBe(true);
    expect(TaDeviceStateSchema.safeParse({ ...st, state: "pending", doorbell: null, policy: null }).success).toBe(true);
    expect(TaDeviceStateSchema.safeParse({ ...st, doorbell: "short" }).success).toBe(false);
    expect(TaDeviceStateSchema.safeParse({ ...st, doorbell: "A".repeat(26) }).success).toBe(false);
    expect(TaDeviceStateSchema.safeParse({ ...st, doorbell: "1".repeat(26) }).success).toBe(false);
    expect(TaDeviceStateSchema.safeParse({ ...st, connection: "sometimes" }).success).toBe(false);
  });
  it("heartbeat", () => {
    const hb = { agentVersion: "2", user: null, presence: "present", uptimeS: 10, os: "Windows 11", ips: ["10.0.0.5"] };
    expect(TaDeviceHeartbeatSchema.safeParse(hb).success).toBe(true);
    expect(TaDeviceHeartbeatSchema.safeParse({ ...hb, ips: Array(9).fill("10.0.0.1") }).success).toBe(false);
    expect(TaDeviceHeartbeatSchema.safeParse({ ...hb, presence: "away" }).success).toBe(false);
    expect(TaDeviceHeartbeatSchema.safeParse({ ...hb, uptimeS: -1 }).success).toBe(false);
  });
  it("help request: 1..500 characters", () => {
    expect(TaDeviceHelpSchema.safeParse({ problem: "printer", user: null }).success).toBe(true);
    expect(TaDeviceHelpSchema.safeParse({ problem: "", user: null }).success).toBe(false);
    expect(TaDeviceHelpSchema.safeParse({ problem: "x".repeat(LIMITS.helpRequestChars), user: "u" }).success).toBe(true);
    expect(TaDeviceHelpSchema.safeParse({ problem: "x".repeat(LIMITS.helpRequestChars + 1), user: null }).success).toBe(false);
  });
  it("session refusal reasons", () => {
    for (const reason of ["policy_denied", "nobody_present", "outside_hours", "declined_by_employee", "local_cap"]) {
      expect(TaDeviceSessionRefuseSchema.safeParse({ sessionId: "s", reason }).success).toBe(true);
    }
    expect(TaDeviceSessionRefuseSchema.safeParse({ sessionId: "s", reason: "bored" }).success).toBe(false);
  });
});

describe("device mailbox", () => {
  const jump = { type: "jump", sessionId: "s1", participant, technician: tech, requested: ["view", "control"], reason: null, queueItemId: null };
  it("accepts the four message types", () => {
    const mail = {
      msgs: [
        { id: 1, msg: jump },
        { id: 2, msg: { type: "policy", policy } },
        { id: 3, msg: { type: "help_update", itemId: "i1", state: "declined" } },
        { id: 4, msg: { type: "revoke" } },
      ],
      next: 4,
    };
    expect(TaDeviceMailSchema.safeParse(mail).success).toBe(true);
    expect(TaDeviceMailSchema.safeParse({ msgs: [], next: 0 }).success).toBe(true);
  });
  it("refuses unknown types, id 0, more than 50 messages, extra keys, long reasons", () => {
    expect(TaDeviceMailSchema.safeParse({ msgs: [{ id: 1, msg: { type: "reboot" } }], next: 1 }).success).toBe(false);
    expect(TaDeviceMailSchema.safeParse({ msgs: [{ id: 0, msg: { type: "revoke" } }], next: 1 }).success).toBe(false);
    expect(TaDeviceMailSchema.safeParse({ msgs: Array.from({ length: 51 }, (_, i) => ({ id: i + 1, msg: { type: "revoke" } })), next: 51 }).success).toBe(false);
    expect(TaDeviceMailSchema.safeParse({ msgs: [{ id: 1, msg: { ...jump, reason: "x".repeat(501) } }], next: 1 }).success).toBe(false);
    expect(TaDeviceMailSchema.safeParse({ msgs: [{ id: 1, msg: { ...jump, extra: 1 } }], next: 1 }).success).toBe(false);
    expect(TaDeviceMailSchema.safeParse({ msgs: [{ id: 1, msg: { type: "revoke", x: 1 } }], next: 1 }).success).toBe(false);
  });
});

describe("signed strings", () => {
  const sha = createHash("sha256").update("{}").digest("hex");
  it("device proof format", () => {
    expect(deviceProofMessage("device.heartbeat", "a1", 5, sha)).toBe(`tassist-device-v1\ndevice.heartbeat\na1\n5\n${sha}`);
    expect(DEVICE_PROOF_DOMAIN).toBe("tassist-device-v1\n");
    expect(() => deviceProofMessage("x", "a1", 1, "ZZ")).toThrow();
    expect(() => deviceProofMessage("x", "a1", -1, sha)).toThrow();
    expect(() => deviceProofMessage("x\ny", "a1", 1, sha)).toThrow();
    expect(() => deviceProofMessage("x", "a\r1", 1, sha)).toThrow();
  });
  it("device commit format", () => {
    expect(deviceCommitMessage("s1", "p1", sha)).toBe(`tassist-device-commit-v1\ns1\np1\n${sha}`);
    expect(DEVICE_COMMIT_DOMAIN).toBe("tassist-device-commit-v1\n");
    expect(() => deviceCommitMessage("s1", "p1", "short")).toThrow();
    expect(() => deviceCommitMessage("s\n1", "p1", sha)).toThrow();
  });
  it("a commit signature made over the string verifies, and any change in a field breaks it (P1363, 86 characters)", () => {
    const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
    const sign = (msg: string) => createSign("SHA256").update(msg).sign({ key: privateKey, dsaEncoding: "ieee-p1363" });
    const verify = (msg: string, sig: Buffer) => createVerify("SHA256").update(msg).verify({ key: publicKey, dsaEncoding: "ieee-p1363" }, sig);
    const sig = sign(deviceCommitMessage("s1", "p1", sha));
    expect(bytesToBase64Url(sig)).toMatch(/^[A-Za-z0-9_-]{86}$/);
    expect(verify(deviceCommitMessage("s1", "p1", sha), sig)).toBe(true);
    expect(verify(deviceCommitMessage("s2", "p1", sha), sig)).toBe(false);
    expect(verify(deviceCommitMessage("s1", "p2", sha), sig)).toBe(false);
    expect(verify(deviceCommitMessage("s1", "p1", "0".repeat(64)), sig)).toBe(false);
    // and a signature over the proof domain is not valid as a commit signature
    const other = sign(deviceProofMessage("a", "b", 1, sha));
    expect(verify(deviceCommitMessage("s1", "p1", sha), other)).toBe(false);
  });
  it("bytesToBase64Url matches Node's encoding for every length", () => {
    for (let n = 0; n < 40; n++) {
      const b = Uint8Array.from({ length: n }, (_, i) => (i * 37 + 11) & 255);
      expect(bytesToBase64Url(b)).toBe(Buffer.from(b).toString("base64url"));
    }
  });
  it("deviceKeyThumbprint is the RFC 7638 value", async () => {
    const { publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
    const jwk = publicKey.export({ format: "jwk" }) as { kty: string; crv: string; x: string; y: string };
    const expected = createHash("sha256").update(JSON.stringify({ crv: jwk.crv, kty: jwk.kty, x: jwk.x, y: jwk.y })).digest("base64url");
    expect(await deviceKeyThumbprint({ kty: "EC", crv: "P-256", x: jwk.x, y: jwk.y })).toBe(expected);
    await expect(deviceKeyThumbprint({ kty: "RSA" } as never)).rejects.toThrow();
  });
});

describe("M4 additions: the accept answer, enrol.json and the person's End", () => {
  it("session-accept answers with a one-time endpoint token", async () => {
    const { TaDeviceSessionAcceptResponseSchema } = await import("../src/index.js");
    const ok = { sessionId: "s1", protocol: 3, pollUrl: "https://x.supabase.co/functions/v1/talio-tassist", endpointToken: "A".repeat(43) };
    expect(TaDeviceSessionAcceptResponseSchema.safeParse(ok).success).toBe(true);
    expect(TaDeviceSessionAcceptResponseSchema.safeParse({ ...ok, endpointToken: undefined }).success).toBe(false);
    expect(TaDeviceSessionAcceptResponseSchema.safeParse({ ...ok, extra: 1 }).success).toBe(false);
  });
  it("enrol.json holds the token, tenant, url, expiry and the policy snapshot, and nothing else", async () => {
    const { EnrolFileSchema } = await import("../src/index.js");
    const ok = { format: "tassist-enrol-v1", token: "B".repeat(43), tenant: "ABCDEFGHIJKLMNOP", url: "https://x.supabase.co/functions/v1/talio-tassist", expiresAt: "2026-12-20T00:00:00.000Z",
      policy: { whenPresent: "ask", whenNobody: "senior", caps: ["view", "chat"], hours: null, maxMinutes: 60, requireReason: false, connection: "always", removeOfflineDays: 90 } };
    expect(EnrolFileSchema.safeParse(ok).success).toBe(true);
    expect(EnrolFileSchema.safeParse({ ...ok, serviceKey: "x" }).success).toBe(false);
    expect(EnrolFileSchema.safeParse({ ...ok, token: "short" }).success).toBe(false);
    expect(EnrolFileSchema.safeParse({ ...ok, policy: { ...ok.policy, secret: 1 } }).success).toBe(false);
  });
  it("the endpoint's end message may say it was the person", async () => {
    const { ClientToServerSchema } = await import("../src/index.js");
    expect(ClientToServerSchema.safeParse({ type: "end" }).success).toBe(true);
    expect(ClientToServerSchema.safeParse({ type: "end", by: "person" }).success).toBe(true);
    expect(ClientToServerSchema.safeParse({ type: "end", by: "admin" }).success).toBe(false);
  });
  it("enrol.json may carry the project's public anon key (for the Realtime doorbell), and only a plain token-like string", async () => {
    const { EnrolFileSchema } = await import("../src/index.js");
    const ok = { format: "tassist-enrol-v1", token: "B".repeat(43), tenant: "ABCDEFGHIJKLMNOP", url: "https://x.supabase.co/functions/v1/talio-tassist", expiresAt: "2026-12-20T00:00:00.000Z",
      policy: { whenPresent: "ask", whenNobody: "senior", caps: ["view", "chat"], hours: null, maxMinutes: 60, requireReason: false, connection: "always", removeOfflineDays: 90 } };
    expect(EnrolFileSchema.safeParse({ ...ok, anonKey: "eyJhbGciOi.test-anon_key.0123456789" }).success).toBe(true);
    expect(EnrolFileSchema.safeParse({ ...ok, anonKey: "has space and \n" }).success).toBe(false);
    expect(EnrolFileSchema.safeParse({ ...ok, anonKey: "short" }).success).toBe(false);
  });
  it("verifyDeviceCommit: true only for this key, session, participant and commitment; never throws", async () => {
    const { verifyDeviceCommit } = await import("../src/index.js");
    const { webcrypto } = await import("node:crypto");
    const pair = (await webcrypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"])) as CryptoKeyPair;
    const j = (await webcrypto.subtle.exportKey("jwk", pair.publicKey)) as { x: string; y: string };
    const jwk = { kty: "EC", crv: "P-256", x: j.x, y: j.y } as const;
    const commitment = "e".repeat(64);
    const sig = bytesToBase64Url(new Uint8Array(await webcrypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, pair.privateKey, new TextEncoder().encode(deviceCommitMessage("s1", "p1", commitment)))));
    expect(await verifyDeviceCommit(jwk, "s1", "p1", commitment, sig)).toBe(true);
    expect(await verifyDeviceCommit(jwk, "s2", "p1", commitment, sig)).toBe(false);
    expect(await verifyDeviceCommit(jwk, "s1", "p2", commitment, sig)).toBe(false);
    expect(await verifyDeviceCommit(jwk, "s1", "p1", "f".repeat(64), sig)).toBe(false);
    const other = (await webcrypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"])) as CryptoKeyPair;
    const oj = (await webcrypto.subtle.exportKey("jwk", other.publicKey)) as { x: string; y: string };
    expect(await verifyDeviceCommit({ kty: "EC", crv: "P-256", x: oj.x, y: oj.y }, "s1", "p1", commitment, sig)).toBe(false);
    expect(await verifyDeviceCommit(jwk, "s1", "p1", commitment, "not a signature")).toBe(false);
    expect(await verifyDeviceCommit({ kty: "RSA" } as never, "s1", "p1", commitment, sig)).toBe(false);
  });
});
