import { z } from "zod";
import { DEVICE_COMMIT_DOMAIN, DEVICE_ENROL_DOMAIN, DEVICE_PROOF_DOMAIN } from "./constants.js";
import { LIMITS } from "./limits.js";
import { CapabilityListSchema, DeviceKeySchema, ParticipantSchema, VerifiedTechnicianSchema } from "./schemas.js";

/**
 * Protocol 3, device envelopes for the Talio transport (docs/design/v2-complete.md section 3.5, D4, D5, D6):
 * enrolment of a company computer, heartbeat, the device mailbox, help requests, and the signed messages.
 * Pure code: schemas and string builders, no I/O.
 */
const so = z.strictObject;
const text = (max: number = LIMITS.shortTextChars) => z.string().max(max);
const id = () => z.string().min(1).max(LIMITS.idChars);
const nonNegInt = () => z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const posInt = () => z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const tenantKey = z.string().regex(/^[A-Za-z2-7]{16}$/);
const hhmm = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/);

/** The device's key, as in the `deviceKey` of a join (EC P-256 public JWK). */
export { DeviceKeySchema };

/** What an unattended session may do on one computer or group (design D4). */
export const DevicePolicySchema = so({
  whenPresent: z.enum(["ask", "notify"]),
  whenNobody: z.enum(["senior", "nobody"]),
  caps: CapabilityListSchema,
  /** An allowed weekly window; day 0 = Sunday. null = always. */
  // Overnight windows are two entries (day D from..23:59 and day D+1 00:00..to); from must be before to.
  hours: z
    .array(so({ day: z.number().int().min(0).max(6), from: hhmm, to: hhmm }).refine((h) => h.from < h.to, { message: "from must be before to", path: ["to"] }))
    .max(14)
    .nullable(),
  maxMinutes: z.number().int().min(5).max(720),
  requireReason: z.boolean(),
});
export type DevicePolicy = z.infer<typeof DevicePolicySchema>;

export const TaEnrolRequestSchema = so({
  /** The enrolment token: 256 random bits, base64url. */
  token: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
  tenant: tenantKey,
  protocol: z.literal(3),
  deviceKey: DeviceKeySchema,
  /** Proof that the sender holds the private half of `deviceKey`: ECDSA over deviceEnrolMessage(tenant, sha256(token)), IEEE P1363, 64 bytes, base64url. */
  proof: z.string().regex(/^[A-Za-z0-9_-]{86}$/),
  facts: so({
    hostname: text(),
    platform: z.enum(["windows", "macos"]),
    os: text(),
    osBuild: text(),
    serial: text().nullable(),
    domainJoined: z.boolean().nullable(),
    mdmManaged: z.boolean().nullable(),
    agentVersion: text(64),
  }),
});
export type TaEnrolRequest = z.infer<typeof TaEnrolRequestSchema>;

export const TaEnrolResponseSchema = so({ assetId: id(), state: z.enum(["pending"]) });
export type TaEnrolResponse = z.infer<typeof TaEnrolResponseSchema>;

export const TaDeviceHeartbeatSchema = so({
  agentVersion: text(64),
  user: text().nullable(),
  presence: z.enum(["present", "nobody", "unknown"]),
  uptimeS: nonNegInt(),
  os: text(),
  ips: z.array(text(64)).max(8),
});
export type TaDeviceHeartbeat = z.infer<typeof TaDeviceHeartbeatSchema>;

export const TaDeviceStateSchema = so({
  state: z.enum(["pending", "active", "disabled", "removed"]),
  /** 128 random bits in base32 (26 characters); only sent while active. */
  doorbell: z.string().regex(/^[a-z2-7]{26}$/).nullable(),
  connection: z.enum(["always", "standby"]),
  policy: DevicePolicySchema.nullable(),
});
export type TaDeviceState = z.infer<typeof TaDeviceStateSchema>;

export const TaDeviceMailMsgSchema = z.discriminatedUnion("type", [
  so({
    type: z.literal("jump"),
    sessionId: id(),
    participant: ParticipantSchema,
    technician: VerifiedTechnicianSchema,
    requested: CapabilityListSchema,
    reason: text(500).nullable(),
    queueItemId: id().nullable(),
  }),
  so({ type: z.literal("policy"), policy: DevicePolicySchema }),
  so({ type: z.literal("help_update"), itemId: id(), state: z.enum(["accepted", "declined", "expired"]) }),
  so({ type: z.literal("revoke") }),
]);
export type TaDeviceMailMsg = z.infer<typeof TaDeviceMailMsgSchema>;

export const TaDeviceMailSchema = so({
  msgs: z.array(so({ id: posInt(), msg: TaDeviceMailMsgSchema })).max(50),
  next: nonNegInt(),
});
export type TaDeviceMail = z.infer<typeof TaDeviceMailSchema>;

export const TaDevicePollRequestSchema = so({ after: nonNegInt() });

export const TaDeviceHelpSchema = so({
  problem: z.string().min(1).max(LIMITS.helpRequestChars),
  user: text().nullable(),
});
export type TaDeviceHelp = z.infer<typeof TaDeviceHelpSchema>;
export const TaDeviceHelpResponseSchema = so({ itemId: id() });
export const TaDeviceHelpCancelSchema = so({ itemId: id() });

export const TaDeviceSessionAcceptSchema = so({ sessionId: id() });
export const TaDeviceSessionAcceptResponseSchema = so({
  sessionId: id(),
  protocol: z.number().int(),
  pollUrl: z.string().url(),
  /** The session's endpoint token (256 random bits, base64url), shown once. It is the bearer of `endpoint.poll|send|ice-servers`; every request is still signed with the device key. */
  endpointToken: z.string().min(32).max(LIMITS.tokenChars),
});
export const DEVICE_REFUSE_REASONS = [
  "policy_denied",
  "nobody_present",
  "outside_hours",
  "declined_by_employee",
  "local_cap",
] as const;
export const TaDeviceSessionRefuseSchema = so({ sessionId: id(), reason: z.enum(DEVICE_REFUSE_REASONS) });

/**
 * The `enrol.json` an administrator hands to a computer next to the generic installer (design D4, D11): the enrolment token, the company's tenant key,
 * the function URL and a snapshot of the installer's policy (what the agent copies into `agent.config.json` as the local cap). Nothing else is secret.
 */
export const EnrolFileSchema = so({
  format: z.literal("tassist-enrol-v1"),
  token: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
  tenant: tenantKey,
  url: z.string().url().max(300),
  expiresAt: z.string().max(40),
  /** The project's public (anon) API key, which the device needs for the Realtime doorbell (design D5). It is public by design, never a secret; optional so a key baked into agent.config.json also works. */
  anonKey: z.string().min(20).max(2048).regex(/^[A-Za-z0-9._-]+$/).optional(),
  policy: DevicePolicySchema.extend({ connection: z.enum(["always", "standby"]), removeOfflineDays: z.union([z.literal(90), z.null()]) }).strict(),
});
export type EnrolFile = z.infer<typeof EnrolFileSchema>;

// ---------- request headers and signed strings (design D4) ----------
export const DEVICE_HEADERS = { asset: "X-TA-Asset", counter: "X-TA-Counter", proof: "X-TA-Proof" } as const;

/**
 * The exact string a device signs for a request (ECDSA P-256 SHA-256, IEEE P1363):
 * "tassist-device-v1\n" + action + "\n" + assetId + "\n" + ctr + "\n" + sha256(body) (lowercase hex).
 */
export function deviceProofMessage(action: string, assetId: string, ctr: number, bodySha256Hex: string): string {
  if (!/^[0-9a-f]{64}$/.test(bodySha256Hex)) throw new RangeError("body hash must be 64 lowercase hex characters");
  if (!Number.isInteger(ctr) || ctr < 0) throw new RangeError("bad counter");
  if (/[\n\r]/.test(action) || /[\n\r]/.test(assetId)) throw new RangeError("line break in a signed field");
  return `${DEVICE_PROOF_DOMAIN}${action}\n${assetId}\n${ctr}\n${bodySha256Hex}`;
}

/** The exact string the new device key signs when it enrols: "tassist-device-enrol-v1\n" + tenant + "\n" + lowercase hex sha256 of the token. */
export function deviceEnrolMessage(tenant: string, tokenSha256Hex: string): string {
  if (!/^[0-9a-f]{64}$/.test(tokenSha256Hex)) throw new RangeError("token hash must be 64 lowercase hex characters");
  if (/[\n\r]/.test(tenant)) throw new RangeError("line break in a signed field");
  return `${DEVICE_ENROL_DOMAIN}${tenant}\n${tokenSha256Hex}`;
}

/**
 * The exact string the device key signs in the `commit` message of an unattended session:
 * "tassist-device-commit-v1\n" + sessionId + "\n" + participantId + "\n" + commitment.
 */
export function deviceCommitMessage(sessionId: string, participantId: string, commitment: string): string {
  if (!/^[0-9a-f]{64}$/.test(commitment)) throw new RangeError("commitment must be 64 lowercase hex characters");
  if (/[\n\r]/.test(sessionId) || /[\n\r]/.test(participantId)) throw new RangeError("line break in a signed field");
  return `${DEVICE_COMMIT_DOMAIN}${sessionId}\n${participantId}\n${commitment}`;
}

const B64URL = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
export function bytesToBase64Url(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i += 3) {
    const n = (bytes[i]! << 16) | ((bytes[i + 1] ?? 0) << 8) | (bytes[i + 2] ?? 0);
    out += B64URL[(n >> 18) & 63]! + B64URL[(n >> 12) & 63]!;
    if (i + 1 < bytes.length) out += B64URL[(n >> 6) & 63]!;
    if (i + 2 < bytes.length) out += B64URL[n & 63]!;
  }
  return out;
}

/** RFC 7638 thumbprint of an EC P-256 public JWK: base64url SHA-256 of {"crv","kty","x","y"} (the value shown in audit records and pins). */
export async function deviceKeyThumbprint(key: z.infer<typeof DeviceKeySchema>): Promise<string> {
  const k = DeviceKeySchema.parse(key);
  const canonical = `{"crv":"${k.crv}","kty":"${k.kty}","x":"${k.x}","y":"${k.y}"}`;
  const digest = await globalThis.crypto.subtle.digest("SHA-256", new TextEncoder().encode(canonical));
  return bytesToBase64Url(new Uint8Array(digest));
}

/**
 * Console side of design 4.5: does `deviceSig` verify against the asset's key (from `assets.get`) for exactly this session, participant and commitment?
 * `deviceSig` is the 64 byte IEEE P1363 ECDSA signature, base64url. Pure; never throws.
 */
export async function verifyDeviceCommit(key: z.infer<typeof DeviceKeySchema>, sessionId: string, participantId: string, commitment: string, deviceSig: string): Promise<boolean> {
  try {
    const k = DeviceKeySchema.parse(key);
    if (!/^[A-Za-z0-9_-]{86}$/.test(deviceSig)) return false;
    const pub = await globalThis.crypto.subtle.importKey("jwk", { kty: k.kty, crv: k.crv, x: k.x, y: k.y, ext: true }, { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
    const raw = Uint8Array.from(atob(deviceSig.replace(/-/g, "+").replace(/_/g, "/") + "=="), (c) => c.charCodeAt(0));
    if (raw.length !== 64) return false;
    return await globalThis.crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, pub, raw, new TextEncoder().encode(deviceCommitMessage(sessionId, participantId, commitment)));
  } catch {
    return false;
  }
}
