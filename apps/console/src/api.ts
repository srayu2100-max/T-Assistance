import type {
  ApiError as ApiErrorBody,
  AuditEvent,
  AuditRecord,
  AuthConfig,
  AuthMe,
  Capability,
  CreateSessionResponse,
  DirectoryResponse,
  IceServersResponse,
  Invitation,
  InvitationTarget,
  Session,
  Technician,
} from "@t-assistance/protocol";

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "ApiError";
  }
}

async function call<T>(method: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch(path, {
    method,
    credentials: "same-origin",
    headers: body === undefined ? undefined : { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (res.status === 204) return undefined as T;
  const data = (await res.json().catch(() => null)) as (T & Partial<ApiErrorBody>) | null;
  if (!res.ok) {
    const e = data as Partial<ApiErrorBody> | null;
    throw new ApiError(res.status, e?.error ?? "internal", e?.message ?? `Request failed (${res.status})`);
  }
  return data as T;
}

export interface AuditPage {
  records: AuditRecord[];
  nextAfterSeq?: number;
}
export interface VerifyResult {
  ok: boolean;
  records: number;
  firstBadSeq?: number;
}

/** Thin typed wrappers over the session service REST API (design section 4). */
export const api = {
  config: () => call<AuthConfig>("GET", "/auth/config"),
  me: () => call<AuthMe>("GET", "/auth/me"),
  devLogin: (userId: string) => call<{ user: Technician }>("POST", "/auth/dev-login", { userId }),
  logout: () => call<void>("POST", "/auth/logout", {}),
  wsTicket: (sessionId: string) => call<{ ticket: string }>("POST", "/auth/ws-ticket", { sessionId }),

  sessions: (state: "active" | "recent") => call<{ sessions: Session[] }>("GET", `/sessions?state=${state}`),
  createSession: (requested: Capability[]) => call<CreateSessionResponse>("POST", "/sessions", { requested }),
  getSession: (id: string) => call<{ session: Session }>("GET", `/sessions/${encodeURIComponent(id)}`),
  endSession: (id: string) => call<void>("POST", `/sessions/${encodeURIComponent(id)}/end`, {}),
  leaveSession: (id: string) => call<void>("POST", `/sessions/${encodeURIComponent(id)}/leave`, {}),
  requestConsent: (id: string, add: Capability[]) => call<void>("POST", `/sessions/${encodeURIComponent(id)}/consent-requests`, { add }),
  removeParticipant: (id: string, pid: string) => call<void>("DELETE", `/sessions/${encodeURIComponent(id)}/participants/${encodeURIComponent(pid)}`),
  transfer: (id: string, toParticipantId: string) => call<unknown>("POST", `/sessions/${encodeURIComponent(id)}/transfer`, { toParticipantId }),
  iceServers: (id: string) => call<IceServersResponse>("GET", `/sessions/${encodeURIComponent(id)}/ice-servers`),

  invite: (id: string, target: InvitationTarget, caps: Capability[]) => call<{ invitation: Invitation }>("POST", `/sessions/${encodeURIComponent(id)}/invitations`, { target, caps }),
  revokeInvitation: (id: string, invId: string) => call<void>("DELETE", `/sessions/${encodeURIComponent(id)}/invitations/${encodeURIComponent(invId)}`),
  invitations: () => call<{ invitations: Invitation[] }>("GET", "/invitations"),
  acceptInvitation: (id: string) => call<{ participantId: string; session: Session }>("POST", `/invitations/${encodeURIComponent(id)}/accept`, {}),
  declineInvitation: (id: string) => call<void>("POST", `/invitations/${encodeURIComponent(id)}/decline`, {}),
  directory: (q: string) => call<DirectoryResponse>("GET", `/directory/technicians?q=${encodeURIComponent(q)}`),

  audit: (params: Record<string, string>) => call<AuditPage>("GET", `/audit?${new URLSearchParams(params).toString()}`),
  verifyAudit: () => call<VerifyResult>("GET", "/audit/verify"),
};

export type { AuditEvent };
