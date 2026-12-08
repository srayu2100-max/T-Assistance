import { randomInt, randomUUID } from "node:crypto";
import {
  DEFAULT_REQUESTED_PERMISSIONS,
  type Permissions,
  type Session,
  type Technician,
} from "@t-assistance/protocol";

export interface SessionStore {
  create(technician: Technician, requested?: Permissions): Promise<Session>;
  get(id: string): Promise<Session | undefined>;
  findByCode(code: string): Promise<Session | undefined>;
  update(id: string, patch: Partial<Session>): Promise<Session | undefined>;
}

/**
 * In-memory store for local development only.
 * TODO: PostgreSQL for sessions, Redis for presence and socket routing.
 */
export class InMemorySessionStore implements SessionStore {
  private readonly sessions = new Map<string, Session>();

  constructor(private readonly ttlSeconds: number) {}

  async create(
    technician: Technician,
    requested: Permissions = DEFAULT_REQUESTED_PERMISSIONS,
  ): Promise<Session> {
    const now = Date.now();
    const session: Session = {
      id: randomUUID(),
      code: String(randomInt(0, 1_000_000)).padStart(6, "0"),
      status: "waiting_for_endpoint",
      technician,
      requested,
      createdAt: new Date(now).toISOString(),
      expiresAt: new Date(now + this.ttlSeconds * 1000).toISOString(),
    };
    this.sessions.set(session.id, session);
    return session;
  }

  async get(id: string): Promise<Session | undefined> {
    return this.expire(this.sessions.get(id));
  }

  async findByCode(code: string): Promise<Session | undefined> {
    for (const session of this.sessions.values()) {
      if (session.code === code && session.status === "waiting_for_endpoint") {
        return this.expire(session);
      }
    }
    return undefined;
  }

  async update(id: string, patch: Partial<Session>): Promise<Session | undefined> {
    const current = this.sessions.get(id);
    if (!current) return undefined;
    const next = { ...current, ...patch, id: current.id };
    this.sessions.set(id, next);
    return next;
  }

  private expire(session: Session | undefined): Session | undefined {
    if (!session) return undefined;
    if (session.status === "waiting_for_endpoint" && Date.parse(session.expiresAt) < Date.now()) {
      session.status = "expired";
    }
    return session;
  }
}
