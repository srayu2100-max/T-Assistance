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

/** What can happen in a session. "view" = screen view (web endpoint only in v1). */
export type Capability = "view" | "chat" | "sysinfo" | "shell" | "files_push" | "files_pull";
export const ALL_CAPABILITIES: readonly Capability[] = [
  "view",
  "chat",
  "sysinfo",
  "shell",
  "files_push",
  "files_pull",
];
/** Capabilities that need the SAS confirmed before use (data-channel operations). */
export const SAS_GATED: readonly Capability[] = ["sysinfo", "shell", "files_push", "files_pull"];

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

export type EndReason = "owner" | "endpoint" | "timeout" | "expired" | "error" | "server_shutdown";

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
  | "not_implemented";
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

export type OpSummary =
  | { op: "sysinfo.get" }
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
  capability: Exclude<Capability, "view">;
  op: "sysinfo.get" | "shell.exec" | "file.push" | "file.pull" | "chat";
  summary: OpSummary;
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
  | { type: "commit"; to: string; commitment: string }
  | { type: "answer"; to: string; sdp: string; nonce: string }
  /** to = participantId or "endpoint" */
  | { type: "ice"; to: string; candidate: IceCandidateInit }
  | ConsentDecision
  /** endpoint only */
  | { type: "sas_result"; participantId: string; matched: boolean }
  /** endpoint only: the peer closed or was replaced; the SAS no longer holds (not a mismatch) */
  | { type: "sas_reset"; participantId: string }
  | OpAuthorize
  | OpResult
  /** endpoint: employee ended */
  | { type: "end" }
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
  | { type: "commit"; from: "endpoint"; commitment: string }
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
  | { t: "shell.exec"; id: string; shell: ShellKind; command: string; timeoutMs?: number }
  | { t: "shell.cancel"; id: string }
  | { t: "file.push.offer"; id: string; transferId: string; name: string; size: number; sha256: string }
  | { t: "file.pull.request"; id: string; path: string }
  | { t: "file.cancel"; transferId: string }
  | { t: "chat"; id: string; text: string };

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
  | { t: "error"; id?: string; transferId?: string; code: ErrorCode; message: string };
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

// ---------- input events (unchanged; used by the future screen-control path) ----------
/** Messages on the WebRTC "input" data channel (console to agent). */
export type InputEvent =
  | { kind: "mouse_move"; x: number; y: number }
  | { kind: "mouse_button"; button: 0 | 1 | 2; down: boolean; x: number; y: number }
  | { kind: "wheel"; dx: number; dy: number }
  | { kind: "key"; code: string; down: boolean }
  | { kind: "touch"; id: number; phase: "start" | "move" | "end"; x: number; y: number };

export * from "./constants.js";
export * from "./limits.js";
export * from "./sanitize.js";
export * from "./sas.js";
export * from "./hash.js";
export * from "./schemas.js";
export * from "./talio.js";
