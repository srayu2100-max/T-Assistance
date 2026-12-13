import type { Capability, Invitation, Session } from "@t-assistance/protocol";

export interface OpRecord {
  participantId: string;
  op: "sysinfo.get" | "shell.exec" | "file.push" | "file.pull" | "chat" | "screen.view" | "input.control";
  summary: Record<string, string | number | boolean | null>;
  finished: boolean;
}

export interface InvitationRecord {
  inv: Invitation;
  /** Team invitations: members who dismissed it for themselves. */
  declinedBy: Set<string>;
}

/** Server-only state next to the public Session snapshot. */
export interface SessionRecord {
  session: Session;
  codeHash?: string;
  codeExpiresAt: number;
  /** JWK thumbprint of the endpoint's device key. */
  endpointId?: string;
  /** Per participant: the invitation caps (undefined = none) and per-command approval choice. */
  inviteCaps: Map<string, Capability[]>;
  askEachCommand: Map<string, boolean>;
  invitations: Map<string, InvitationRecord>;
  ops: Map<string, OpRecord>;
  lastActivityAt: number;
  /** Set while the endpoint WebSocket is down. */
  endpointDownSince?: number;
  endedAtMs?: number;
}

/** Storage interface. v1 is in memory; v1.1 swaps in PostgreSQL behind this. */
export interface SessionStore {
  add(rec: SessionRecord): void;
  get(id: string): SessionRecord | undefined;
  findByCodeHash(hash: string): SessionRecord | undefined;
  indexCode(hash: string, sessionId: string): void;
  dropCode(hash: string): void;
  all(): Iterable<SessionRecord>;
  delete(id: string): void;
  readonly size: number;
}

export class InMemorySessionStore implements SessionStore {
  private readonly sessions = new Map<string, SessionRecord>();
  private readonly byCode = new Map<string, string>();

  add(rec: SessionRecord): void {
    this.sessions.set(rec.session.id, rec);
  }
  get(id: string): SessionRecord | undefined {
    return this.sessions.get(id);
  }
  findByCodeHash(hash: string): SessionRecord | undefined {
    const id = this.byCode.get(hash);
    return id ? this.sessions.get(id) : undefined;
  }
  indexCode(hash: string, sessionId: string): void {
    this.byCode.set(hash, sessionId);
  }
  dropCode(hash: string): void {
    this.byCode.delete(hash);
  }
  all(): Iterable<SessionRecord> {
    return this.sessions.values();
  }
  delete(id: string): void {
    const rec = this.sessions.get(id);
    if (rec?.codeHash) this.byCode.delete(rec.codeHash);
    this.sessions.delete(id);
  }
  get size(): number {
    return this.sessions.size;
  }
}
