/**
 * Shared types for the session service, the technician console, the web
 * endpoint, the Node.js agent and (through generated bindings later) the
 * native agents. Source of truth: docs/design/v1-features.md section 3.
 *
 * Every type that crosses a trust boundary has a strict zod schema in
 * ./schemas.ts; receivers MUST parse with it.
 */

import type { AUDIT_EVENT_TYPES } from "./constants.js";

export type Platform = "windows" | "macos" | "android" | "ios" | "web";

// ---------- identities, roles, capabilities ----------
export type UserRole = "technician" | "senior_technician" | "auditor";

/**
 * What can happen in a session. "view" = screen view, "control" = remote input (protocol 3, needs "view").
 * "files_manage" = rename, create folder, delete to the Recycle Bin or Trash. "registry_write" = Windows registry changes.
 * "elevated" = run as administrator (SYSTEM or root); never in attended sessions.
 */
export type Capability =
  | "view"
  | "control"
  | "chat"
  | "sysinfo"
  | "shell"
  | "files_push"
  | "files_pull"
  | "files_manage"
  | "registry_write"
  | "elevated";
export const ALL_CAPABILITIES: readonly Capability[] = [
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
];
/** What protocol 1 and 2 endpoints understand; the server clips to this for them (design D13). */
export const V2_CAPABILITIES: readonly Capability[] = ["view", "chat", "sysinfo", "shell", "files_push", "files_pull"];
/** Need the SAS (attended) or the verified device signature (unattended) before use. "view" and "control" are new here. */
export const SAS_GATED: readonly Capability[] = [
  "view",
  "control",
  "sysinfo",
  "shell",
  "files_push",
  "files_pull",
  "files_manage",
  "registry_write",
  "elevated",
];
/** What a protocol 1 or 2 server gates behind the SAS: the screen view of the web endpoint never was. */
export const SAS_GATED_V2: readonly Capability[] = ["sysinfo", "shell", "files_push", "files_pull"];
/**
 * The senior capabilities that need the technician's second step (two-step) when `require_two_step` is on.
 * `view` and `chat` are deliberately absent: a plain technician may open a view-and-chat session without it.
 */
export const MFA_GATED: readonly Capability[] = [
  "control",
  "sysinfo",
  "shell",
  "files_push",
  "files_pull",
  "files_manage",
  "registry_write",
  "elevated",
];
/**
 * Which capabilities wait for the SAS on this endpoint. Web endpoints and protocol 1 and 2 agents keep the v2 list
 * (the browser screen share never waited for the SAS); only protocol 3 agents gate `view` and `control` too.
 * Talio's `needMfa` and `effectiveCaps` MUST use this (and `MFA_GATED`), never `SAS_GATED` directly (resync note for ME).
 */
export function sasGatedFor(kind: EndpointKind, protocol: number): readonly Capability[] {
  return kind === "web" || protocol < 3 ? SAS_GATED_V2 : SAS_GATED;
}
/** Clips a capability list to what an endpoint of the given protocol version can parse. Order is kept. */
export function capsForProtocol(caps: readonly Capability[], protocol: number): Capability[] {
  return protocol >= 3 ? [...caps] : caps.filter((c) => V2_CAPABILITIES.includes(c));
}

export interface Technician {
  /** Stable IdP subject, prefixed: "oidc:<sub>" or "dev:<name>". */
  id: string;
  displayName: string;
  email?: string;
  department?: string;
  teams: string[];
  roles: UserRole[];
}

export type EndpointKind = "agent" | "web";
export interface EndpointInfo {
  kind: EndpointKind;
  platform: Platform | "linux";
  /** Agent only, self-reported. */
  hostname?: string;
  /** Agent only, self-reported. */
  osUser?: string;
  agentVersion?: string;
  /** Protocol 3: the protocol version the endpoint speaks (absent = 1 or 2). */
  protocol?: number;
  /** Protocol 3: "unattended" for a service on an enrolled company computer. */
  mode?: "attended" | "unattended";
  /** Protocol 3: which account the agent runs as. */
  runsAs?: "user" | "system";
}

// ---------- sessions ----------
export type SessionStatus =
  | "waiting_for_endpoint"
  | "waiting_for_consent"
  | "connected"
  | "ended"
  | "declined"
  | "expired";

export type ParticipantState = "pending_employee" | "active" | "left" | "removed" | "rejected";

export interface Participant {
  /** Random UUID, per session. */
  id: string;
  technician: Technician;
  isOwner: boolean;
  /** Server-computed maximum (section 5.1). */
  ceiling: Capability[];
  /** What the employee granted to THIS participant. Only ever set by the endpoint. */
  consent: Capability[];
  state: ParticipantState;
  /** Reported by the endpoint. */
  sasConfirmed: boolean;
  joinedAt: string;
  leftAt?: string;
}

export type EndReason = "owner" | "endpoint" | "timeout" | "expired" | "error" | "server_shutdown" | "policy";

/** Protocol 3. Absent means attended (old snapshots). */
export type SessionKind = "attended" | "unattended";

export interface Session {
  id: string;
  status: SessionStatus;
  ownerParticipantId: string;
  participants: Participant[];
  endpoint?: EndpointInfo;
  /** What the owner asked for at creation or later. */
  requested: Capability[];
  createdAt: string;
  /** Code expiry while waiting_for_endpoint; then max duration. */
  expiresAt: string;
  endedAt?: string;
  endReason?: EndReason;
  /** Protocol 3. */
  kind?: SessionKind;
  /** Protocol 3: the enrolled computer an unattended session belongs to. */
  assetId?: string;
  /** Protocol 3: whether someone was at the computer when the session started. */
  presence?: "present" | "nobody" | "unknown";
  /** Ways to help (design v2-ways-to-help.md 3.1). Absent on old snapshots; endpoints never receive `link`. */
  joinedVia?: "code" | "link" | "web";
  /** True after a link join until the technician clicks Start (D-W7). */
  awaitingStart?: boolean;
  link?: { state: "sent" | "opened" | "used" | "expired" | "revoked"; expiresAt: string; count: number };
}

export type InvitationTarget = { kind: "user"; userId: string } | { kind: "team"; team: string };
export interface Invitation {
  id: string;
  sessionId: string;
  invitedBy: Technician;
  target: InvitationTarget;
  /** Owner-chosen subset, clipped by the ceiling rules. */
  caps: Capability[];
  status: "pending" | "accepted" | "declined" | "revoked" | "expired";
  createdAt: string;
  /** createdAt + 15 min. */
  expiresAt: string;
}

/** What the employee sees about a technician; every field comes from the IdP, never from input. */
export interface VerifiedTechnician {
  displayName: string;
  email?: string;
  department?: string;
  teams: string[];
  /** Protocol 2 */
  account?: string;
  /** Protocol 2 */
  company?: string;
}

// ---------- errors ----------
export type ErrorCode =
  | "bad_request"
  | "unauthenticated"
  | "forbidden"
  | "not_found"
  | "conflict"
  | "rate_limited"
  | "expired"
  | "not_granted"
  | "not_authorized_by_server"
  | "sas_required"
  | "sas_commitment_failed"
  | "busy"
  | "too_large"
  | "timeout"
  | "unsafe_path"
  | "hash_mismatch"
  | "exists"
  | "declined_by_employee"
  | "session_ended"
  | "internal"
  | "not_implemented"
  | "permission_missing"
  | "helper_unavailable"
  | "unsupported"
  | "policy_denied"
  | "nobody_present"
  | "outside_hours";
export interface ApiError {
  error: ErrorCode;
  message: string;
  retryAfterSeconds?: number;
}

// ---------- REST shapes (section 4) ----------
export type AuthConfig = {
  mode: "oidc" | "dev";
  devUsers?: Array<{ id: string; displayName: string; roles: UserRole[] }>;
};
export interface AuthMe {
  user: Technician;
  capabilityCeiling: Capability[];
}
export interface CreateSessionRequest {
  requested: Capability[];
}
export interface CreateSessionResponse {
  session: Session;
  code: string;
}
export interface JoinRequest {
  code: string;
  endpoint: EndpointInfo;
  /** EC P-256 public JWK. */
  deviceKey: JsonWebKeyLike;
}
export interface JsonWebKeyLike {
  kty: string;
  crv?: string;
  x?: string;
  y?: string;
}
export interface JoinResponse {
  sessionId: string;
  endpointToken: string;
  technician: VerifiedTechnician;
  requested: Capability[];
  signalUrl: string;
}
export interface IceServersResponse {
  iceServers: Array<{ urls: string | string[]; username?: string; credential?: string }>;
  expiresAt: string;
}
export interface DirectoryResponse {
  users: Array<{ id: string; displayName: string; email?: string; teams: string[] }>;
  teams: string[];
}

// ---------- signaling WebSocket (/signal) ----------
export type ClientHello =
  | { type: "hello"; as: "technician"; sessionId: string; ticket: string }
  | { type: "hello"; as: "endpoint"; sessionId: string; token: string; proof: string };
// proof = base64url ECDSA P-256 SHA-256 signature (IEEE P1363) over
// UTF-8 "tassist-hello-v1\n" + sessionId + "\n" + nonce

export interface IceCandidateInit {
  candidate: string;
  sdpMid?: string | null;
  sdpMLineIndex?: number | null;
}

export interface ConsentDecision {
  type: "consent";
  participantId: string;
  /** null = declined / rejected this participant. */
  granted: Capability[] | null;
  /** Employee chose per-command shell approval. */
  askEachCommand?: boolean;
}

export type ShellKind = "cmd" | "powershell" | "sh" | "bash" | "zsh";

export type SysinfoSection =
  | "overview"
  | "os"
  | "hardware"
  | "disks"
  | "network"
  | "processes"
  | "services"
  | "programs"
  | "startup"
  | "events";
export type RegHive = "HKCR" | "HKCU" | "HKLM" | "HKU" | "HKCC";
export type RegType =
  | "REG_SZ"
  | "REG_EXPAND_SZ"
  | "REG_MULTI_SZ"
  | "REG_DWORD"
  | "REG_QWORD"
  | "REG_BINARY"
  | "REG_NONE";
export type RegAction = "set_value" | "delete_value" | "create_key" | "delete_key";

export type OpName =
  | "sysinfo.get"
  | "sysinfo.section"
  | "shell.exec"
  | "file.push"
  | "file.pull"
  | "chat"
  | "screen.view"
  | "input.control"
  | "fs.list"
  | "fs.rename"
  | "fs.mkdir"
  | "fs.delete"
  | "registry.read"
  | "registry.write"
  | "registry.import";

export type OpSummary =
  | { op: "sysinfo.get" }
  | { op: "sysinfo.section"; section: SysinfoSection }
  | { op: "screen.view"; display: number }
  | { op: "input.control" }
  | { op: "fs.list"; path: string }
  | { op: "fs.rename"; from: string; to: string }
  | { op: "fs.mkdir"; path: string }
  | { op: "fs.delete"; path: string; kind: "file" | "folder"; size: number | null }
  | { op: "registry.read"; key: string }
  | {
      op: "registry.write";
      action: RegAction;
      key: string;
      name: string | null;
      type: RegType | null;
      oldSha256: string | null;
      newSha256: string | null;
      oldShown: string | null;
      newShown: string | null;
      backup: string;
    }
  | { op: "registry.import"; changes: number; sha256: string; backup: string }
  | {
      op: "shell.exec";
      shell: ShellKind;
      commandRedacted: string;
      commandSha256: string;
      commandLength: number;
    }
  | { op: "file.push"; name: string; size: number; sha256: string }
  | { op: "file.pull"; path: string; size: number; sha256: string }
  | { op: "chat"; direction: "to_endpoint" | "to_technician"; length: number };

/** endpoint -> server, BEFORE executing anything. */
export interface OpAuthorize {
  type: "op_authorize";
  /** UUID chosen by the agent. */
  opId: string;
  participantId: string;
  /** Must equal OP_CAPABILITY[op]; "elevated" is never the capability of an op, it is the flag below. */
  capability: Exclude<Capability, "elevated">;
  op: OpName;
  summary: OpSummary;
  /** Protocol 3: the op asks to run as administrator (needs the "elevated" capability). */
  elevated?: boolean;
}

/** endpoint -> server, after completion. */
export interface OpResult {
  type: "op_result";
  opId: string;
  outcome: "completed" | "failed" | "cancelled" | "timed_out" | "declined_by_employee";
  detail: {
    exitCode?: number | null;
    signal?: string | null;
    durationMs?: number;
    stdoutBytes?: number;
    stderrBytes?: number;
    truncated?: boolean;
    savedAs?: string;
    sha256?: string;
    bytes?: number;
    errorCode?: ErrorCode;
    /** Protocol 3 */
    frames?: number;
    stoppedBy?: "technician" | "employee" | "revoked" | "permission" | "helper" | "secure_desktop" | "error" | "session_end";
    entries?: number;
    backup?: string;
  };
}

export type ClientToServer =
  | ClientHello
  /** technician only */
  | { type: "offer"; to: "endpoint"; sdp: string }
  /** endpoint only, to = participantId */
  /** technician only: ask the endpoint for a fresh DTLS commitment before creating an offer */
  | { type: "commit_request"; to: "endpoint" }
  /** endpoint only: SHA-256 commitment to its DTLS fingerprint + nonce (see sas.ts) */
  | { type: "commit"; to: string; commitment: string; deviceSig?: string }
  | { type: "answer"; to: string; sdp: string; nonce: string }
  /** to = participantId or "endpoint" */
  | { type: "ice"; to: string; candidate: IceCandidateInit }
  | ConsentDecision
  /** endpoint only */
  | { type: "sas_result"; participantId: string; matched: boolean; via?: "typed" | "device_key" }
  /** endpoint only: the peer closed or was replaced; the SAS no longer holds (not a mismatch) */
  | { type: "sas_reset"; participantId: string }
  | OpAuthorize
  | OpResult
  /** endpoint: employee ended */
  /** `by: "person"`: the employee ended it from the banner (audited as ended_by_person). */
  | { type: "end"; by?: "person" }
  | { type: "pong" };

export type ServerToClient =
  /** first message on every socket */
  | { type: "challenge"; nonce: string }
  | { type: "welcome"; you: { participantId?: string; endpoint?: true }; session: Session }
  /** full snapshot after any change */
  | { type: "session"; session: Session }
  /** to endpoint: employee must approve */
  | {
      type: "participant_request";
      participant: Participant;
      technician: VerifiedTechnician;
      requested: Capability[];
    }
  /** to endpoint */
  | { type: "consent_request"; participantId: string; requested: Capability[] }
  /** to endpoint, from = participantId */
  | { type: "offer"; from: string; sdp: string }
  | { type: "commit_request"; from: string }
  | { type: "commit"; from: "endpoint"; commitment: string; deviceSig?: string }
  | { type: "answer"; from: "endpoint"; sdp: string; nonce: string }
  | { type: "ice"; from: string; candidate: IceCandidateInit }
  | { type: "op_authorized"; opId: string; ok: boolean; reason?: ErrorCode }
  | { type: "participant_gone"; participantId: string; reason: "left" | "removed" | "rejected" }
  | { type: "end"; reason: EndReason }
  | { type: "error"; code: ErrorCode; message: string }
  | { type: "ping" };

// ---------- data channels (console <-> endpoint), label "ctl", JSON text frames ----------
/** technician -> agent */
export type CtlRequest =
  | { t: "sysinfo.get"; id: string }
  | { t: "shell.exec"; id: string; shell: ShellKind; command: string; timeoutMs?: number; elevated?: boolean }
  | { t: "shell.cancel"; id: string }
  | {
      t: "file.push.offer";
      id: string;
      transferId: string;
      name: string;
      size: number;
      sha256: string;
      /** Protocol 3: what to do when a file of that name exists. Default "keep_both" (suffix). */
      onExists?: "keep_both" | "skip";
    }
  | { t: "file.pull.request"; id: string; path: string; elevated?: boolean }
  | { t: "file.cancel"; transferId: string }
  | { t: "chat"; id: string; text: string }
  | CtlRequestV3;

/** Protocol 3 requests (technician -> agent). */
export type CtlRequestV3 =
  | { t: "screen.displays"; id: string }
  | {
      t: "screen.start";
      id: string;
      display: number;
      maxFps: number;
      maxWidth: number;
      codecs: Array<"h264" | "jpeg">;
    }
  | { t: "screen.stop"; id: string }
  | { t: "screen.keyframe" }
  | { t: "screen.quality"; maxFps: number; maxWidth: number }
  | { t: "control.start"; id: string }
  | { t: "control.stop"; id: string }
  | { t: "sysinfo.section"; id: string; section: SysinfoSection }
  | { t: "fs.roots"; id: string }
  | { t: "fs.list"; id: string; path: string; elevated?: boolean }
  | { t: "fs.rename"; id: string; from: string; to: string; elevated?: boolean }
  | { t: "fs.mkdir"; id: string; path: string; elevated?: boolean }
  | { t: "fs.delete"; id: string; path: string; elevated?: boolean }
  | { t: "reg.list"; id: string; hive: RegHive; path: string }
  | { t: "reg.search"; id: string; hive: RegHive; path: string; query: string; maxResults: number }
  | {
      t: "reg.write";
      id: string;
      action: RegAction;
      hive: RegHive;
      path: string;
      name?: string;
      type?: RegType;
      /** REG_BINARY data is a hex string. */
      data?: string | number | string[];
      elevated?: boolean;
    }
  | { t: "reg.export"; id: string; transferId: string; hive: RegHive; path: string }
  | { t: "reg.import"; id: string; transferId: string; size: number; sha256: string; elevated?: boolean }
  /** Sent by the console after the device key check passed (unattended sessions, design 4.5). */
  | { t: "device_verified" };

/** agent -> technician */
export type CtlEvent =
  | {
      t: "hello";
      agentVersion: string;
      platform: EndpointInfo["platform"];
      shells: ShellKind[];
      effective: Capability[];
      sasConfirmed: boolean;
      maxFileBytes: number;
      /** Protocol 3 (all optional so old agents still parse). */
      protocol?: number;
      mode?: "attended" | "unattended";
      runsAs?: "user" | "system";
      features?: Array<"screen" | "control" | "fs" | "sysinfo_sections" | "registry" | "elevated">;
    }
  /** after any consent/SAS change */
  | { t: "caps"; effective: Capability[]; sasConfirmed: boolean }
  | { t: "sysinfo.result"; id: string; info: SystemInfo }
  | { t: "shell.started"; id: string }
  | { t: "shell.output"; id: string; stream: "stdout" | "stderr"; data: string; seq: number }
  | {
      t: "shell.exit";
      id: string;
      exitCode: number | null;
      signal: string | null;
      timedOut: boolean;
      truncated: boolean;
      durationMs: number;
    }
  | { t: "file.push.ready"; id: string; transferId: string; chunkBytes: number }
  | { t: "file.push.done"; transferId: string; savedAs: string; sha256: string }
  | { t: "file.pull.offer"; id: string; transferId: string; name: string; size: number; sha256: string }
  | { t: "file.pull.done"; transferId: string }
  /** from the employee */
  | { t: "chat"; id: string; text: string }
  | { t: "error"; id?: string; transferId?: string; code: ErrorCode; message: string }
  | CtlEventV3;

export interface FsEntry {
  name: string;
  path: string;
  kind: "file" | "folder" | "drive" | "link";
  size: number | null;
  mtime: string | null;
  hidden: boolean;
  readOnly: boolean;
}
export interface RegValue {
  name: string;
  type: RegType;
  data: string | number | string[];
  truncated: boolean;
}
export type SysinfoRow = Record<string, string | number | boolean | null>;

/** Protocol 3 events (agent -> technician). */
export type CtlEventV3 =
  | {
      t: "screen.displays";
      id: string;
      displays: Array<{ id: number; name: string; width: number; height: number; primary: boolean }>;
    }
  | { t: "screen.started"; id: string; display: number; width: number; height: number; codec: "h264" | "jpeg" }
  | {
      t: "screen.stopped";
      reason: "technician" | "employee" | "revoked" | "permission" | "helper" | "secure_desktop" | "error";
    }
  | { t: "screen.state"; secureDesktop: boolean; locked: boolean }
  | { t: "permission"; kind: "screen_recording" | "accessibility"; state: "granted" | "denied" | "asking" }
  | { t: "control.started"; id: string }
  | { t: "control.stopped"; reason: string }
  | {
      t: "sysinfo.part";
      id: string;
      section: SysinfoSection;
      seq: number;
      last: boolean;
      rows: SysinfoRow[];
      warnings?: string[];
    }
  | { t: "fs.roots"; id: string; roots: FsEntry[] }
  | { t: "fs.list"; id: string; path: string; seq: number; last: boolean; entries: FsEntry[]; truncated: boolean }
  | { t: "fs.done"; id: string; op: "rename" | "mkdir" | "delete"; path: string; trashed?: boolean }
  | { t: "reg.list"; id: string; hive: RegHive; path: string; seq: number; last: boolean; keys: string[]; values: RegValue[]; truncated: boolean }
  | { t: "reg.search"; id: string; seq: number; last: boolean; hits: Array<{ path: string; name: string | null }>; truncated: boolean }
  | { t: "reg.done"; id: string; backup: string };
// File bytes travel on a separate reliable ordered channel labelled "file:<transferId>",
// binary frames of at most LIMITS.fileChunkBytes. Push: console creates it after file.push.ready.
// Pull: agent creates it after the employee approves and file.pull.offer is sent.

export interface SystemInfo {
  collectedAt: string;
  os: {
    platform: string;
    release: string;
    version: string;
    arch: string;
    name: string | null;
    build: string | null;
  };
  host: {
    hostname: string;
    manufacturer: string | null;
    model: string | null;
    serialNumber: string | null;
  };
  cpu: { model: string; logicalCores: number; speedMHz: number; loadAvg: [number, number, number] | null };
  memory: { totalBytes: number; freeBytes: number };
  disks: Array<{ mount: string; fsType: string | null; totalBytes: number; freeBytes: number }>;
  network: Array<{
    name: string;
    mac: string | null;
    addresses: Array<{
      family: "IPv4" | "IPv6";
      address: string;
      cidr: string | null;
      internal: boolean;
    }>;
  }>;
  uptimeSeconds: number;
  currentUser: { username: string; homedir: string };
  /** null when it could not be collected. */
  loggedInUsers: string[] | null;
  agent: { version: string; nodeVersion: string };
  /** What could not be collected and why (no stack traces). */
  warnings: string[];
}

// ---------- audit ----------
export type AuditActor =
  | { kind: "technician"; userId: string; displayName: string; participantId?: string }
  | { kind: "endpoint"; endpointId: string; hostname?: string }
  | { kind: "auditor"; userId: string }
  | { kind: "system" }
  | { kind: "anonymous"; ip: string };

export type AuditEventType = (typeof AUDIT_EVENT_TYPES)[number];

export type AuditDetailValue = string | number | boolean | null | string[];
export interface AuditEvent {
  type: AuditEventType;
  at: string;
  sessionId?: string;
  actor: AuditActor;
  /** Who reported it. */
  source: "server" | "endpoint" | "console";
  outcome?: "success" | "denied" | "failure";
  detail?: Record<string, AuditDetailValue>;
}
export interface AuditRecord {
  seq: number;
  prevHash: string;
  hash: string;
  event: AuditEvent;
}

// ---------- input channel "input" (console -> agent), JSON text frames ----------
/**
 * Coordinates are integers 0..65535, relative to the displayed screen (x * width / 65536).
 * "touch" was removed in protocol 3 (no touch endpoint). Schema and key allow-list: ./screen.ts.
 */
export type InputEvent =
  | { kind: "mouse_move"; x: number; y: number }
  | { kind: "mouse_button"; button: 0 | 1 | 2; down: boolean; x: number; y: number }
  /** dx and dy are -1200..1200 */
  | { kind: "wheel"; dx: number; dy: number }
  /** code = KeyboardEvent.code, from the allow-list */
  | { kind: "key"; code: string; down: boolean }
  /** at most 64 characters, no control characters */
  | { kind: "text"; text: string }
  /** unattended and SYSTEM only */
  | { kind: "special"; key: "ctrl_alt_del" };

export * from "./constants.js";
export * from "./limits.js";
export * from "./sanitize.js";
export * from "./sas.js";
export * from "./hash.js";
export * from "./schemas.js";
export * from "./talio.js";
export * from "./screen.js";
export * from "./device.js";
export * from "./invite-text.js";
export * from "./download.js";
export * from "./paging.js";
