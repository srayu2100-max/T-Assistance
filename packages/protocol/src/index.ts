/**
 * Shared types for the session service, the technician console, the web
 * endpoint and (through generated bindings later) the native agents.
 */

export type Platform = "windows" | "macos" | "android" | "ios" | "web";

/** What the employee has granted for one session. View is always on. */
export interface Permissions {
  view: true;
  control: boolean;
  fileTransfer: boolean;
  clipboard: boolean;
}

export type SessionStatus =
  | "waiting_for_endpoint" // code issued, nobody joined yet
  | "waiting_for_consent" // endpoint joined, employee has not answered
  | "connected"
  | "ended"
  | "declined"
  | "expired";

export interface Technician {
  id: string;
  displayName: string;
  department?: string;
}

export interface Session {
  id: string;
  /** One-time code read out to the employee. */
  code: string;
  status: SessionStatus;
  technician: Technician;
  platform?: Platform;
  requested: Permissions;
  granted?: Permissions;
  createdAt: string;
  expiresAt: string;
  endedAt?: string;
}

export type Role = "technician" | "endpoint";

/** Messages relayed over the signaling WebSocket. */
export type SignalMessage =
  | { type: "hello"; sessionId: string; role: Role; token: string }
  | { type: "consent"; granted: Permissions | null } // null = declined
  | { type: "offer"; sdp: string }
  | { type: "answer"; sdp: string }
  | { type: "ice"; candidate: unknown }
  | { type: "permissions_changed"; granted: Permissions }
  | { type: "end"; reason: "technician" | "endpoint" | "timeout" | "error" }
  | { type: "error"; code: string; message: string };

/** Messages on the WebRTC "input" data channel (console to agent). */
export type InputEvent =
  | { kind: "mouse_move"; x: number; y: number }
  | { kind: "mouse_button"; button: 0 | 1 | 2; down: boolean; x: number; y: number }
  | { kind: "wheel"; dx: number; dy: number }
  | { kind: "key"; code: string; down: boolean }
  | { kind: "touch"; id: number; phase: "start" | "move" | "end"; x: number; y: number };

export type AuditEventType =
  | "session_created"
  | "endpoint_joined"
  | "consent_granted"
  | "consent_declined"
  | "permissions_changed"
  | "file_transferred"
  | "session_ended";

export interface AuditEvent {
  type: AuditEventType;
  sessionId: string;
  at: string;
  actor: Role | "system";
  detail?: Record<string, unknown>;
}

export const DEFAULT_REQUESTED_PERMISSIONS: Permissions = {
  view: true,
  control: false,
  fileTransfer: false,
  clipboard: false,
};
