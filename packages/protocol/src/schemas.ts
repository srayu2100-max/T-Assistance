import { z } from "zod";
import type {
  ClientToServer,
  CtlEvent,
  CtlRequest,
  ServerToClient,
  Session,
  SystemInfo,
  AuditEvent,
  Capability,
} from "./index.js";
import { AUDIT_EVENT_TYPES } from "./constants.js";
import { LIMITS } from "./limits.js";

/**
 * Strict runtime schemas for every message that crosses a trust boundary.
 * Objects are `.strict()` (unknown keys fail), strings have maximum lengths
 * from limits.ts. Receivers MUST parse with these and drop what fails.
 */

const so = z.strictObject;
const text = (max: number = LIMITS.shortTextChars) => z.string().max(max);
const id = () => z.string().min(1).max(LIMITS.idChars);
/** Ids used in data-channel labels: restricted alphabet. */
const labelId = () => z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);
const iso = () => z.string().max(40);
const nonNegInt = () => z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const finite = () => z.number().finite();
const sha256 = () => z.string().regex(/^[0-9a-f]{64}$/);
const sasNonce = () => z.string().regex(/^[0-9a-f]{32}$/);

export const CapabilitySchema = z.enum(["view", "chat", "sysinfo", "shell", "files_push", "files_pull"]);
export const CapabilityListSchema = z.array(CapabilitySchema).max(6);
export const UserRoleSchema = z.enum(["technician", "senior_technician", "auditor"]);
export const ShellKindSchema = z.enum(["cmd", "powershell", "sh", "bash", "zsh"]);
export const ErrorCodeSchema = z.enum([
  "bad_request",
  "unauthenticated",
  "forbidden",
  "not_found",
  "conflict",
  "rate_limited",
  "expired",
  "not_granted",
  "not_authorized_by_server",
  "sas_required",
  "sas_commitment_failed",
  "busy",
  "too_large",
  "timeout",
  "unsafe_path",
  "hash_mismatch",
  "exists",
  "declined_by_employee",
  "session_ended",
  "internal",
  "not_implemented",
]);
export const EndReasonSchema = z.enum([
  "owner",
  "endpoint",
  "timeout",
  "expired",
  "error",
  "server_shutdown",
]);

export const TechnicianSchema = so({
  id: id(),
  displayName: text(LIMITS.displayNameChars),
  email: text().optional(),
  department: text().optional(),
  teams: z.array(text()).max(50),
  roles: z.array(UserRoleSchema).max(3),
});

export const VerifiedTechnicianSchema = so({
  displayName: text(LIMITS.displayNameChars),
  email: text().optional(),
  department: text().optional(),
  teams: z.array(text()).max(50),
  /** Protocol 2: the immutable account name at the company's directory (Talio username), shown on the approval prompt. */
  account: text().optional(),
  /** Protocol 2: the company the technician works for. */
  company: text().optional(),
});

export const EndpointInfoSchema = so({
  kind: z.enum(["agent", "web"]),
  platform: z.enum(["windows", "macos", "android", "ios", "web", "linux"]),
  hostname: text().optional(),
  osUser: text().optional(),
  agentVersion: text(64).optional(),
});

export const ParticipantSchema = so({
  id: id(),
  technician: TechnicianSchema,
  isOwner: z.boolean(),
  ceiling: CapabilityListSchema,
  consent: CapabilityListSchema,
  state: z.enum(["pending_employee", "active", "left", "removed", "rejected"]),
  sasConfirmed: z.boolean(),
  joinedAt: iso(),
  leftAt: iso().optional(),
});

export const SessionSchema = so({
  id: id(),
  status: z.enum(["waiting_for_endpoint", "waiting_for_consent", "connected", "ended", "declined", "expired"]),
  ownerParticipantId: id(),
  participants: z.array(ParticipantSchema).max(LIMITS.maxParticipantEntries),
  endpoint: EndpointInfoSchema.optional(),
  requested: CapabilityListSchema,
  createdAt: iso(),
  expiresAt: iso(),
  endedAt: iso().optional(),
  endReason: EndReasonSchema.optional(),
});

export const InvitationTargetSchema = z.discriminatedUnion("kind", [
  so({ kind: z.literal("user"), userId: id() }),
  so({ kind: z.literal("team"), team: text() }),
]);

export const InvitationSchema = so({
  id: id(),
  sessionId: id(),
  invitedBy: TechnicianSchema,
  target: InvitationTargetSchema,
  caps: CapabilityListSchema,
  status: z.enum(["pending", "accepted", "declined", "revoked", "expired"]),
  createdAt: iso(),
  expiresAt: iso(),
});

export const IceCandidateInitSchema = so({
  candidate: z.string().max(LIMITS.iceCandidateChars),
  sdpMid: z.string().max(64).nullable().optional(),
  sdpMLineIndex: z.number().int().min(0).max(64).nullable().optional(),
});

const sdp = () => z.string().min(1).max(LIMITS.sdpBytes);

export const OpSummarySchema = z.discriminatedUnion("op", [
  so({ op: z.literal("sysinfo.get") }),
  so({
    op: z.literal("shell.exec"),
    shell: ShellKindSchema,
    commandRedacted: text(LIMITS.commandRedactedChars),
    commandSha256: sha256(),
    commandLength: nonNegInt(),
  }),
  so({ op: z.literal("file.push"), name: text(LIMITS.pathChars), size: nonNegInt(), sha256: sha256() }),
  so({ op: z.literal("file.pull"), path: text(LIMITS.pathChars), size: nonNegInt(), sha256: sha256() }),
  so({
    op: z.literal("chat"),
    direction: z.enum(["to_endpoint", "to_technician"]),
    length: nonNegInt(),
  }),
]);

const helloSchema = z.discriminatedUnion("as", [
  so({
    type: z.literal("hello"),
    as: z.literal("technician"),
    sessionId: id(),
    ticket: z.string().min(1).max(LIMITS.tokenChars),
  }),
  so({
    type: z.literal("hello"),
    as: z.literal("endpoint"),
    sessionId: id(),
    token: z.string().min(1).max(LIMITS.tokenChars),
    proof: z.string().min(1).max(LIMITS.tokenChars),
  }),
]);

export const OpAuthorizeSchema = so({
  type: z.literal("op_authorize"),
  opId: id(),
  participantId: id(),
  capability: z.enum(["chat", "sysinfo", "shell", "files_push", "files_pull"]),
  op: z.enum(["sysinfo.get", "shell.exec", "file.push", "file.pull", "chat"]),
  summary: OpSummarySchema,
});

export const OpResultSchema = so({
  type: z.literal("op_result"),
  opId: id(),
  outcome: z.enum(["completed", "failed", "cancelled", "timed_out", "declined_by_employee"]),
  detail: so({
    exitCode: z.number().int().nullable().optional(),
    signal: text(32).nullable().optional(),
    durationMs: nonNegInt().optional(),
    stdoutBytes: nonNegInt().optional(),
    stderrBytes: nonNegInt().optional(),
    truncated: z.boolean().optional(),
    savedAs: text(LIMITS.pathChars).optional(),
    sha256: sha256().optional(),
    bytes: nonNegInt().optional(),
    errorCode: ErrorCodeSchema.optional(),
  }),
});

export const ConsentDecisionSchema = so({
  type: z.literal("consent"),
  participantId: id(),
  granted: CapabilityListSchema.nullable(),
  askEachCommand: z.boolean().optional(),
});

export const ClientToServerSchema: z.ZodType<ClientToServer> = z.discriminatedUnion("type", [
  helloSchema,
  so({ type: z.literal("offer"), to: z.literal("endpoint"), sdp: sdp() }),
  so({ type: z.literal("commit_request"), to: z.literal("endpoint") }),
  so({ type: z.literal("commit"), to: id(), commitment: sha256() }),
  so({ type: z.literal("answer"), to: id(), sdp: sdp(), nonce: sasNonce() }),
  so({ type: z.literal("ice"), to: id(), candidate: IceCandidateInitSchema }),
  ConsentDecisionSchema,
  so({ type: z.literal("sas_result"), participantId: id(), matched: z.boolean() }),
  so({ type: z.literal("sas_reset"), participantId: id() }),
  OpAuthorizeSchema,
  OpResultSchema,
  so({ type: z.literal("end") }),
  so({ type: z.literal("pong") }),
]) as unknown as z.ZodType<ClientToServer>;

export const ServerToClientSchema: z.ZodType<ServerToClient> = z.discriminatedUnion("type", [
  so({ type: z.literal("challenge"), nonce: z.string().min(1).max(128) }),
  so({
    type: z.literal("welcome"),
    you: so({ participantId: id().optional(), endpoint: z.literal(true).optional() }),
    session: SessionSchema,
  }),
  so({ type: z.literal("session"), session: SessionSchema }),
  so({
    type: z.literal("participant_request"),
    participant: ParticipantSchema,
    technician: VerifiedTechnicianSchema,
    requested: CapabilityListSchema,
  }),
  so({ type: z.literal("consent_request"), participantId: id(), requested: CapabilityListSchema }),
  so({ type: z.literal("offer"), from: id(), sdp: sdp() }),
  so({ type: z.literal("commit_request"), from: id() }),
  so({ type: z.literal("commit"), from: z.literal("endpoint"), commitment: sha256() }),
  so({ type: z.literal("answer"), from: z.literal("endpoint"), sdp: sdp(), nonce: sasNonce() }),
  so({ type: z.literal("ice"), from: id(), candidate: IceCandidateInitSchema }),
  so({ type: z.literal("op_authorized"), opId: id(), ok: z.boolean(), reason: ErrorCodeSchema.optional() }),
  so({
    type: z.literal("participant_gone"),
    participantId: id(),
    reason: z.enum(["left", "removed", "rejected"]),
  }),
  so({ type: z.literal("end"), reason: EndReasonSchema }),
  so({ type: z.literal("error"), code: ErrorCodeSchema, message: text(500) }),
  so({ type: z.literal("ping") }),
]) as unknown as z.ZodType<ServerToClient>;

// ---------- data channel ----------
export const CtlRequestSchema: z.ZodType<CtlRequest> = z.discriminatedUnion("t", [
  so({ t: z.literal("sysinfo.get"), id: id() }),
  so({
    t: z.literal("shell.exec"),
    id: id(),
    shell: ShellKindSchema,
    // The exact byte limit (LIMITS.commandBytes) is enforced by the agent so it can answer `too_large`.
    command: z.string().min(1).max(LIMITS.ctlMessageBytes),
    timeoutMs: z.number().int().min(1).max(LIMITS.shellMaxTimeoutMs).optional(),
  }),
  so({ t: z.literal("shell.cancel"), id: id() }),
  so({
    t: z.literal("file.push.offer"),
    id: id(),
    transferId: labelId(),
    name: z.string().min(1).max(LIMITS.pathChars),
    size: nonNegInt().max(LIMITS.hardMaxFileBytes),
    sha256: sha256(),
  }),
  so({ t: z.literal("file.pull.request"), id: id(), path: z.string().min(1).max(LIMITS.pathChars) }),
  so({ t: z.literal("file.cancel"), transferId: labelId() }),
  so({ t: z.literal("chat"), id: id(), text: z.string().min(1).max(LIMITS.chatChars) }),
]) as unknown as z.ZodType<CtlRequest>;

export const SystemInfoSchema: z.ZodType<SystemInfo> = so({
  collectedAt: iso(),
  os: so({
    platform: text(),
    release: text(),
    version: text(500),
    arch: text(),
    name: text(500).nullable(),
    build: text().nullable(),
  }),
  host: so({
    hostname: text(),
    manufacturer: text().nullable(),
    model: text().nullable(),
    serialNumber: text().nullable(),
  }),
  cpu: so({
    model: text(500),
    logicalCores: nonNegInt(),
    speedMHz: nonNegInt(),
    loadAvg: z.tuple([finite(), finite(), finite()]).nullable(),
  }),
  memory: so({ totalBytes: nonNegInt(), freeBytes: nonNegInt() }),
  disks: z
    .array(
      so({ mount: text(500), fsType: text().nullable(), totalBytes: nonNegInt(), freeBytes: nonNegInt() }),
    )
    .max(64),
  network: z
    .array(
      so({
        name: text(),
        mac: text().nullable(),
        addresses: z
          .array(
            so({
              family: z.enum(["IPv4", "IPv6"]),
              address: text(),
              cidr: text().nullable(),
              internal: z.boolean(),
            }),
          )
          .max(32),
      }),
    )
    .max(64),
  uptimeSeconds: finite().nonnegative(),
  currentUser: so({ username: text(), homedir: text(LIMITS.pathChars) }),
  loggedInUsers: z.array(text()).max(100).nullable(),
  agent: so({ version: text(64), nodeVersion: text(64) }),
  warnings: z.array(text(500)).max(50),
}) as unknown as z.ZodType<SystemInfo>;

export const CtlEventSchema: z.ZodType<CtlEvent> = z.discriminatedUnion("t", [
  so({
    t: z.literal("hello"),
    agentVersion: text(64),
    platform: z.enum(["windows", "macos", "android", "ios", "web", "linux"]),
    shells: z.array(ShellKindSchema).max(5),
    effective: CapabilityListSchema,
    sasConfirmed: z.boolean(),
    maxFileBytes: nonNegInt(),
  }),
  so({ t: z.literal("caps"), effective: CapabilityListSchema, sasConfirmed: z.boolean() }),
  so({ t: z.literal("sysinfo.result"), id: id(), info: SystemInfoSchema }),
  so({ t: z.literal("shell.started"), id: id() }),
  so({
    t: z.literal("shell.output"),
    id: id(),
    stream: z.enum(["stdout", "stderr"]),
    data: z.string().max(LIMITS.shellOutputMessageBytes * 4),
    seq: nonNegInt(),
  }),
  so({
    t: z.literal("shell.exit"),
    id: id(),
    exitCode: z.number().int().nullable(),
    signal: text(32).nullable(),
    timedOut: z.boolean(),
    truncated: z.boolean(),
    durationMs: nonNegInt(),
  }),
  so({ t: z.literal("file.push.ready"), id: id(), transferId: labelId(), chunkBytes: nonNegInt() }),
  so({ t: z.literal("file.push.done"), transferId: labelId(), savedAs: text(LIMITS.pathChars), sha256: sha256() }),
  so({
    t: z.literal("file.pull.offer"),
    id: id(),
    transferId: labelId(),
    name: text(LIMITS.pathChars),
    size: nonNegInt(),
    sha256: sha256(),
  }),
  so({ t: z.literal("file.pull.done"), transferId: labelId() }),
  so({ t: z.literal("chat"), id: id(), text: z.string().min(1).max(LIMITS.chatChars) }),
  so({
    t: z.literal("error"),
    id: id().optional(),
    transferId: labelId().optional(),
    code: ErrorCodeSchema,
    message: text(500),
  }),
]) as unknown as z.ZodType<CtlEvent>;

// ---------- audit ----------
export const AuditActorSchema = z.discriminatedUnion("kind", [
  so({ kind: z.literal("technician"), userId: id(), displayName: text(LIMITS.displayNameChars), participantId: id().optional() }),
  so({ kind: z.literal("endpoint"), endpointId: id(), hostname: text().optional() }),
  so({ kind: z.literal("auditor"), userId: id() }),
  so({ kind: z.literal("system") }),
  so({ kind: z.literal("anonymous"), ip: text(64) }),
]);

export const AuditEventSchema: z.ZodType<AuditEvent> = so({
  type: z.enum(AUDIT_EVENT_TYPES),
  at: iso(),
  sessionId: id().optional(),
  actor: AuditActorSchema,
  source: z.enum(["server", "endpoint", "console"]),
  outcome: z.enum(["success", "denied", "failure"]).optional(),
  detail: z
    .record(z.string().max(64), z.union([z.string().max(LIMITS.auditFieldChars), z.number(), z.boolean(), z.null(), z.array(z.string().max(LIMITS.auditFieldChars)).max(100)]))
    .optional(),
}) as unknown as z.ZodType<AuditEvent>;

// ---------- REST bodies ----------
export const CreateSessionBodySchema = so({ requested: z.array(CapabilitySchema).min(1).max(6) });
export const DeviceKeySchema = so({
  kty: z.literal("EC"),
  crv: z.literal("P-256"),
  x: z.string().min(1).max(64),
  y: z.string().min(1).max(64),
});
export const JoinBodySchema = so({
  code: z.string().min(1).max(32),
  endpoint: EndpointInfoSchema,
  deviceKey: DeviceKeySchema,
});
export const ConsentRequestBodySchema = so({ add: z.array(CapabilitySchema).min(1).max(6) });
export const InvitationBodySchema = so({
  target: InvitationTargetSchema,
  caps: z.array(CapabilitySchema).max(6),
});
export const TransferBodySchema = so({ toParticipantId: id() });
export const DevLoginBodySchema = so({ userId: id() });
export const WsTicketBodySchema = so({ sessionId: id() });

// ---------- helpers ----------
export type ParseResult<T> = { ok: true; value: T } | { ok: false; error: string };

export function safeParse<T>(schema: z.ZodType<T>, raw: unknown): ParseResult<T> {
  const r = schema.safeParse(raw);
  if (r.success) return { ok: true, value: r.data };
  const issue = r.error.issues[0];
  const where = issue?.path.length ? issue.path.join(".") : "(root)";
  return { ok: false, error: `${where}: ${issue?.message ?? "invalid"}` };
}

/** Parse JSON text with a byte cap; never throws. */
export function parseJsonText(textData: string, maxBytes: number): ParseResult<unknown> {
  if (textData.length > maxBytes || new TextEncoder().encode(textData).length > maxBytes) {
    return { ok: false, error: "message too large" };
  }
  try {
    return { ok: true, value: JSON.parse(textData) as unknown };
  } catch {
    return { ok: false, error: "invalid JSON" };
  }
}

export const parseClientToServer = (raw: unknown) => safeParse(ClientToServerSchema, raw);
export const parseServerToClient = (raw: unknown) => safeParse(ServerToClientSchema, raw);
export const parseCtlRequest = (raw: unknown) => safeParse(CtlRequestSchema, raw);
export const parseCtlEvent = (raw: unknown) => safeParse(CtlEventSchema, raw);
export const parseSession = (raw: unknown) => safeParse(SessionSchema as z.ZodType<Session>, raw);
export const parseSystemInfo = (raw: unknown) => safeParse(SystemInfoSchema, raw);
export const parseAuditEvent = (raw: unknown) => safeParse(AuditEventSchema, raw);
export type { Capability };
