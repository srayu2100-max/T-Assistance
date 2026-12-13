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
/** base64url ECDSA P-256 signature, IEEE P1363 (64 bytes, 86 characters). */
const deviceSig = () => z.string().regex(/^[A-Za-z0-9_-]{86}$/);

/** Must list exactly ALL_CAPABILITIES (a test checks it). */
export const CapabilitySchema = z.enum([
  "view",
  "control",
  "chat",
  "sysinfo",
  "shell",
  "files_push",
  "files_pull",
  "files_manage",
  "registry_write",
  "elevated",
]);
/**
 * Compatibility rule (design 3.2): a protocol 2 agent still has `.max(6)` and the six-name enum. The server and the
 * console MUST send it only `capsForProtocol(..., 2)`.
 */
export const CapabilityListSchema = z.array(CapabilitySchema).max(10);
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
  "permission_missing",
  "helper_unavailable",
  "unsupported",
  "policy_denied",
  "nobody_present",
  "outside_hours",
]);
export const EndReasonSchema = z.enum([
  "owner",
  "endpoint",
  "timeout",
  "expired",
  "error",
  "server_shutdown",
  "policy",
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
  protocol: z.number().int().min(1).max(16).optional(),
  mode: z.enum(["attended", "unattended"]).optional(),
  runsAs: z.enum(["user", "system"]).optional(),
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
  kind: z.enum(["attended", "unattended"]).optional(),
  assetId: id().optional(),
  presence: z.enum(["present", "nobody", "unknown"]).optional(),
  /** Ways to help (W1b): how the computer joined, whether the technician's Start is awaited, and the state of the join link. */
  joinedVia: z.enum(["code", "link", "web"]).optional(),
  awaitingStart: z.boolean().optional(),
  link: so({ state: z.enum(["sent", "opened", "used", "expired", "revoked"]), expiresAt: iso(), count: z.number().int().min(0).max(LIMITS.linksPerSession) }).optional(),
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

export const SysinfoSectionSchema = z.enum([
  "overview",
  "os",
  "hardware",
  "disks",
  "network",
  "processes",
  "services",
  "programs",
  "startup",
  "events",
]);
export const RegHiveSchema = z.enum(["HKCR", "HKCU", "HKLM", "HKU", "HKCC"]);
export const RegTypeSchema = z.enum([
  "REG_SZ",
  "REG_EXPAND_SZ",
  "REG_MULTI_SZ",
  "REG_DWORD",
  "REG_QWORD",
  "REG_BINARY",
  "REG_NONE",
]);
export const RegActionSchema = z.enum(["set_value", "delete_value", "create_key", "delete_key"]);
const regPath = () => z.string().max(LIMITS.regPathChars);
/** A registry value's data: text, a number (DWORD, QWORD up to 2^53), a list (MULTI_SZ) or hex text (BINARY). */
const regData = () =>
  z.union([
    z.string().max(LIMITS.regDataChars),
    z.number().int().nonnegative().max(0xffffffff),
    z.array(z.string().max(LIMITS.regDataChars)).max(256),
  ]);

const U64_MAX = 18446744073709551615n;
/**
 * The data must fit its registry type. DWORD is a number up to 2^32-1; QWORD is a decimal string up to 2^64-1 (a JSON
 * number cannot hold it exactly); BINARY and NONE are hex text; MULTI_SZ is a list; the two text types are strings.
 */
export function regDataMatchesType(type: string, data: string | number | string[]): boolean {
  switch (type) {
    case "REG_SZ":
    case "REG_EXPAND_SZ":
      return typeof data === "string";
    case "REG_MULTI_SZ":
      return Array.isArray(data);
    case "REG_DWORD":
      return typeof data === "number";
    case "REG_QWORD":
      return typeof data === "string" && /^\d{1,20}$/.test(data) && BigInt(data) <= U64_MAX;
    case "REG_BINARY":
    case "REG_NONE":
      return typeof data === "string" && /^([0-9a-fA-F]{2})*$/.test(data);
    default:
      return false;
  }
}

export const OpSummarySchema = z.discriminatedUnion("op", [
  so({ op: z.literal("sysinfo.get") }),
  so({ op: z.literal("sysinfo.section"), section: SysinfoSectionSchema }),
  so({ op: z.literal("screen.view"), display: z.number().int().min(0).max(63) }),
  so({ op: z.literal("input.control") }),
  so({ op: z.literal("fs.list"), path: text(LIMITS.pathChars) }),
  so({ op: z.literal("fs.rename"), from: text(LIMITS.pathChars), to: text(LIMITS.pathChars) }),
  so({ op: z.literal("fs.mkdir"), path: text(LIMITS.pathChars) }),
  so({
    op: z.literal("fs.delete"),
    path: text(LIMITS.pathChars),
    kind: z.enum(["file", "folder"]),
    size: nonNegInt().nullable(),
  }),
  so({ op: z.literal("registry.read"), key: regPath() }),
  so({
    op: z.literal("registry.write"),
    action: RegActionSchema,
    key: regPath(),
    name: text(LIMITS.regPathChars).nullable(),
    type: RegTypeSchema.nullable(),
    oldSha256: sha256().nullable(),
    newSha256: sha256().nullable(),
    oldShown: text(200).nullable(),
    newShown: text(200).nullable(),
    backup: text(260),
  }),
  so({ op: z.literal("registry.import"), changes: nonNegInt().max(LIMITS.regImportMaxChanges), sha256: sha256(), backup: text(260) }),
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
  /** Every capability except "elevated" (that one is the `elevated` flag below). */
  capability: z.enum([
    "view",
    "control",
    "chat",
    "sysinfo",
    "shell",
    "files_push",
    "files_pull",
    "files_manage",
    "registry_write",
  ]),
  op: z.enum([
    "sysinfo.get",
    "sysinfo.section",
    "shell.exec",
    "file.push",
    "file.pull",
    "chat",
    "screen.view",
    "input.control",
    "fs.list",
    "fs.rename",
    "fs.mkdir",
    "fs.delete",
    "registry.read",
    "registry.write",
    "registry.import",
  ]),
  summary: OpSummarySchema,
  elevated: z.boolean().optional(),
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
    frames: nonNegInt().optional(),
    /** screen.view and input.control: who ended it (design 8, screen_view_finished). */
    stoppedBy: z.enum(["technician", "employee", "revoked", "permission", "helper", "secure_desktop", "error", "session_end"]).optional(),
    entries: nonNegInt().optional(),
    backup: text(260).optional(),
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
  so({ type: z.literal("commit"), to: id(), commitment: sha256(), deviceSig: deviceSig().optional() }),
  so({ type: z.literal("answer"), to: id(), sdp: sdp(), nonce: sasNonce() }),
  so({ type: z.literal("ice"), to: id(), candidate: IceCandidateInitSchema }),
  ConsentDecisionSchema,
  so({
    type: z.literal("sas_result"),
    participantId: id(),
    matched: z.boolean(),
    via: z.enum(["typed", "device_key"]).optional(),
  }),
  so({ type: z.literal("sas_reset"), participantId: id() }),
  OpAuthorizeSchema,
  OpResultSchema,
  so({ type: z.literal("end"), by: z.literal("person").optional() }),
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
  so({ type: z.literal("commit"), from: z.literal("endpoint"), commitment: sha256(), deviceSig: deviceSig().optional() }),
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
    elevated: z.boolean().optional(),
  }),
  so({ t: z.literal("shell.cancel"), id: id() }),
  so({
    t: z.literal("file.push.offer"),
    id: id(),
    transferId: labelId(),
    name: z.string().min(1).max(LIMITS.pathChars),
    size: nonNegInt().max(LIMITS.hardMaxFileBytes),
    sha256: sha256(),
    onExists: z.enum(["keep_both", "skip"]).optional(),
  }),
  so({
    t: z.literal("file.pull.request"),
    id: id(),
    path: z.string().min(1).max(LIMITS.pathChars),
    elevated: z.boolean().optional(),
  }),
  so({ t: z.literal("file.cancel"), transferId: labelId() }),
  so({ t: z.literal("chat"), id: id(), text: z.string().min(1).max(LIMITS.chatChars) }),
  // ---- protocol 3 ----
  so({ t: z.literal("screen.displays"), id: id() }),
  so({
    t: z.literal("screen.start"),
    id: id(),
    display: z.number().int().min(0).max(63),
    maxFps: z.number().int().min(1).max(LIMITS.screenMaxFps),
    maxWidth: z.number().int().min(320).max(LIMITS.screenMaxWidth),
    codecs: z.array(z.enum(["h264", "jpeg"])).min(1).max(2),
  }),
  so({ t: z.literal("screen.stop"), id: id() }),
  so({ t: z.literal("screen.keyframe") }),
  so({
    t: z.literal("screen.quality"),
    maxFps: z.number().int().min(1).max(LIMITS.screenMaxFps),
    maxWidth: z.number().int().min(320).max(LIMITS.screenMaxWidth),
  }),
  so({ t: z.literal("control.start"), id: id() }),
  so({ t: z.literal("control.stop"), id: id() }),
  so({ t: z.literal("sysinfo.section"), id: id(), section: SysinfoSectionSchema }),
  so({ t: z.literal("fs.roots"), id: id() }),
  so({ t: z.literal("fs.list"), id: id(), path: z.string().min(1).max(LIMITS.pathChars), elevated: z.boolean().optional() }),
  so({
    t: z.literal("fs.rename"),
    id: id(),
    from: z.string().min(1).max(LIMITS.pathChars),
    to: z.string().min(1).max(LIMITS.pathChars),
    elevated: z.boolean().optional(),
  }),
  so({ t: z.literal("fs.mkdir"), id: id(), path: z.string().min(1).max(LIMITS.pathChars), elevated: z.boolean().optional() }),
  so({ t: z.literal("fs.delete"), id: id(), path: z.string().min(1).max(LIMITS.pathChars), elevated: z.boolean().optional() }),
  so({ t: z.literal("reg.list"), id: id(), hive: RegHiveSchema, path: regPath() }),
  so({
    t: z.literal("reg.search"),
    id: id(),
    hive: RegHiveSchema,
    path: regPath(),
    query: z.string().min(1).max(200),
    maxResults: z.number().int().min(1).max(500),
  }),
  so({
    t: z.literal("reg.write"),
    id: id(),
    action: RegActionSchema,
    hive: RegHiveSchema,
    path: regPath(),
    name: z.string().max(LIMITS.regPathChars).optional(),
    type: RegTypeSchema.optional(),
    data: regData().optional(),
    elevated: z.boolean().optional(),
  }).refine((m) => m.type === undefined || m.data === undefined || regDataMatchesType(m.type, m.data), {
    message: "data does not match type",
    path: ["data"],
  }),
  so({ t: z.literal("reg.export"), id: id(), transferId: labelId(), hive: RegHiveSchema, path: regPath() }),
  so({
    t: z.literal("reg.import"),
    id: id(),
    transferId: labelId(),
    size: nonNegInt().max(LIMITS.regImportMaxBytes),
    sha256: sha256(),
    elevated: z.boolean().optional(),
  }),
  so({ t: z.literal("device_verified") }),
]) as unknown as z.ZodType<CtlRequest>;

export const FsEntrySchema = so({
  name: z.string().max(1024),
  path: z.string().max(LIMITS.pathChars),
  kind: z.enum(["file", "folder", "drive", "link"]),
  size: nonNegInt().nullable(),
  mtime: iso().nullable(),
  hidden: z.boolean(),
  readOnly: z.boolean(),
});
export const RegValueSchema = so({
  name: z.string().max(LIMITS.regPathChars),
  type: RegTypeSchema,
  data: regData(),
  truncated: z.boolean(),
}).refine((v) => v.truncated || regDataMatchesType(v.type, v.data), { message: "data does not match type", path: ["data"] });
/** One row of a system information table: at most 32 keys, values at most 1 000 characters. */
export const SysinfoRowSchema = z
  .record(
    z.string().max(64),
    z.union([z.string().max(1000), z.number(), z.boolean(), z.null()]),
  )
  .refine((r) => Object.keys(r).length <= 32, { message: "too many columns" });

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
    protocol: z.number().int().min(1).max(16).optional(),
    mode: z.enum(["attended", "unattended"]).optional(),
    runsAs: z.enum(["user", "system"]).optional(),
    features: z
      .array(z.enum(["screen", "control", "fs", "sysinfo_sections", "registry", "elevated"]))
      .max(6)
      .optional(),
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
  // ---- protocol 3 ----
  so({
    t: z.literal("screen.displays"),
    id: id(),
    displays: z
      .array(
        so({
          id: z.number().int().min(0).max(63),
          name: text(),
          width: z.number().int().min(1).max(8192),
          height: z.number().int().min(1).max(8192),
          primary: z.boolean(),
        }),
      )
      .max(16),
  }),
  so({
    t: z.literal("screen.started"),
    id: id(),
    display: z.number().int().min(0).max(63),
    width: z.number().int().min(1).max(8192),
    height: z.number().int().min(1).max(8192),
    codec: z.enum(["h264", "jpeg"]),
  }),
  so({
    t: z.literal("screen.stopped"),
    reason: z.enum(["technician", "employee", "revoked", "permission", "helper", "secure_desktop", "error"]),
  }),
  so({ t: z.literal("screen.state"), secureDesktop: z.boolean(), locked: z.boolean() }),
  so({
    t: z.literal("permission"),
    kind: z.enum(["screen_recording", "accessibility"]),
    state: z.enum(["granted", "denied", "asking"]),
  }),
  so({ t: z.literal("control.started"), id: id() }),
  so({ t: z.literal("control.stopped"), reason: text() }),
  so({
    t: z.literal("sysinfo.part"),
    id: id(),
    section: SysinfoSectionSchema,
    seq: nonNegInt(),
    last: z.boolean(),
    rows: z.array(SysinfoRowSchema).max(LIMITS.sysinfoPartRows),
    warnings: z.array(text(500)).max(50).optional(),
  }),
  so({ t: z.literal("fs.roots"), id: id(), roots: z.array(FsEntrySchema).max(64) }),
  so({
    t: z.literal("fs.list"),
    id: id(),
    path: z.string().max(LIMITS.pathChars),
    seq: nonNegInt(),
    last: z.boolean(),
    entries: z.array(FsEntrySchema).max(LIMITS.fsListPartEntries),
    truncated: z.boolean(),
  }),
  so({
    t: z.literal("fs.done"),
    id: id(),
    op: z.enum(["rename", "mkdir", "delete"]),
    path: z.string().max(LIMITS.pathChars),
    trashed: z.boolean().optional(),
  }),
  so({
    t: z.literal("reg.list"),
    id: id(),
    hive: RegHiveSchema,
    path: regPath(),
    seq: nonNegInt(),
    last: z.boolean(),
    keys: z.array(z.string().max(LIMITS.regPathChars)).max(LIMITS.regListMaxKeys),
    values: z.array(RegValueSchema).max(LIMITS.regListMaxValues),
    truncated: z.boolean(),
  }),
  so({
    t: z.literal("reg.search"),
    id: id(),
    seq: nonNegInt(),
    last: z.boolean(),
    hits: z.array(so({ path: regPath(), name: z.string().max(LIMITS.regPathChars).nullable() })).max(500),
    truncated: z.boolean(),
  }),
  so({ t: z.literal("reg.done"), id: id(), backup: text(260) }),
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
export const CreateSessionBodySchema = so({ requested: z.array(CapabilitySchema).min(1).max(10) });
export const DeviceKeySchema = so({
  kty: z.literal("EC"),
  crv: z.literal("P-256"),
  // A P-256 coordinate is 32 bytes: exactly 43 base64url characters. Nothing else, so the thumbprint string is unambiguous.
  x: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
  y: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
});
export const JoinBodySchema = so({
  code: z.string().min(1).max(32),
  endpoint: EndpointInfoSchema,
  deviceKey: DeviceKeySchema,
});
export const ConsentRequestBodySchema = so({ add: z.array(CapabilitySchema).min(1).max(10) });
export const InvitationBodySchema = so({
  target: InvitationTargetSchema,
  caps: z.array(CapabilitySchema).max(10),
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
