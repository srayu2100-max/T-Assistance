import { createHash, randomBytes } from "node:crypto";
import { LIMITS, type JsonWebKeyLike, type Technician } from "@t-assistance/protocol";
import { systemClock, type Clock } from "../ratelimit.js";

/** 32 random bytes, base64url. The only place tokens are minted. */
export function newToken(): string {
  return randomBytes(32).toString("base64url");
}

/** Tokens are only ever stored (and looked up) by this hash. */
export function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

export interface ConsoleSession {
  tokenId: string;
  user: Technician;
}

interface ConsoleEntry {
  user: Technician;
  issuedAt: number;
  lastSeenAt: number;
}
interface TicketEntry {
  userId: string;
  sessionId: string;
  expiresAt: number;
}
interface EndpointEntry {
  sessionId: string;
  deviceKey: JsonWebKeyLike;
  expiresAt: number;
}

export interface TokenStoreOptions {
  now?: Clock;
  maxEntries?: number;
  absoluteMs?: number;
  idleMs?: number;
  ticketMs?: number;
}

/**
 * Opaque random tokens for console cookies, WebSocket tickets and endpoint
 * tokens. Only SHA-256 hashes are held in memory; lookups are by hash.
 */
export class TokenStore {
  private readonly consoleTokens = new Map<string, ConsoleEntry>();
  private readonly tickets = new Map<string, TicketEntry>();
  private readonly endpointTokens = new Map<string, EndpointEntry>();
  private readonly now: Clock;
  private readonly maxEntries: number;
  private readonly absoluteMs: number;
  private readonly idleMs: number;
  private readonly ticketMs: number;

  constructor(opts: TokenStoreOptions = {}) {
    this.now = opts.now ?? systemClock;
    this.maxEntries = opts.maxEntries ?? LIMITS.maxMapEntries;
    this.absoluteMs = opts.absoluteMs ?? LIMITS.consoleTokenAbsoluteHours * 3600_000;
    this.idleMs = opts.idleMs ?? LIMITS.consoleTokenIdleMinutes * 60_000;
    this.ticketMs = opts.ticketMs ?? LIMITS.wsTicketTtlSeconds * 1000;
  }

  private room(map: Map<string, unknown>): boolean {
    if (map.size < this.maxEntries) return true;
    this.sweep();
    return map.size < this.maxEntries;
  }

  // ---- console tokens ----
  issueConsoleToken(user: Technician): { token: string; expiresAt: number } | undefined {
    if (!this.room(this.consoleTokens)) return undefined;
    const token = newToken();
    const t = this.now();
    this.consoleTokens.set(hashToken(token), { user, issuedAt: t, lastSeenAt: t });
    return { token, expiresAt: t + this.absoluteMs };
  }

  verifyConsoleToken(token: string): ConsoleSession | undefined {
    const id = hashToken(token);
    const e = this.consoleTokens.get(id);
    if (!e) return undefined;
    const t = this.now();
    if (t - e.issuedAt >= this.absoluteMs || t - e.lastSeenAt >= this.idleMs) {
      this.consoleTokens.delete(id);
      return undefined;
    }
    e.lastSeenAt = t;
    return { tokenId: id, user: e.user };
  }

  revokeConsoleToken(token: string): boolean {
    return this.consoleTokens.delete(hashToken(token));
  }

  // ---- WebSocket tickets: single use, 30 s, bound to user and session ----
  issueWsTicket(userId: string, sessionId: string): { ticket: string; expiresAt: number } | undefined {
    if (!this.room(this.tickets)) return undefined;
    const ticket = newToken();
    const expiresAt = this.now() + this.ticketMs;
    this.tickets.set(hashToken(ticket), { userId, sessionId, expiresAt });
    return { ticket, expiresAt };
  }

  /** Always burns the ticket; returns the user only when it is valid and bound to this session. */
  consumeWsTicket(ticket: string, sessionId: string): { userId: string } | undefined {
    const id = hashToken(ticket);
    const e = this.tickets.get(id);
    if (!e) return undefined;
    this.tickets.delete(id);
    if (e.expiresAt <= this.now() || e.sessionId !== sessionId) return undefined;
    return { userId: e.userId };
  }

  // ---- endpoint tokens: bound to session and device key ----
  issueEndpointToken(
    sessionId: string,
    deviceKey: JsonWebKeyLike,
    maxMs: number,
  ): { token: string; expiresAt: number } | undefined {
    if (!this.room(this.endpointTokens)) return undefined;
    const token = newToken();
    const expiresAt = this.now() + Math.min(maxMs, LIMITS.consoleTokenAbsoluteHours * 3600_000);
    this.endpointTokens.set(hashToken(token), { sessionId, deviceKey, expiresAt });
    return { token, expiresAt };
  }

  verifyEndpointToken(token: string, sessionId: string): { deviceKey: JsonWebKeyLike } | undefined {
    const e = this.endpointTokens.get(hashToken(token));
    if (!e || e.sessionId !== sessionId) return undefined;
    if (e.expiresAt <= this.now()) {
      this.endpointTokens.delete(hashToken(token));
      return undefined;
    }
    return { deviceKey: e.deviceKey };
  }

  /** Resolve a bearer endpoint token to its session (for /ice-servers). */
  lookupEndpointToken(token: string): { sessionId: string } | undefined {
    const e = this.endpointTokens.get(hashToken(token));
    if (!e || e.expiresAt <= this.now()) return undefined;
    return { sessionId: e.sessionId };
  }

  /** Session ended: revoke every endpoint token and ticket bound to it. */
  revokeSession(sessionId: string): void {
    for (const [k, e] of this.endpointTokens) if (e.sessionId === sessionId) this.endpointTokens.delete(k);
    for (const [k, e] of this.tickets) if (e.sessionId === sessionId) this.tickets.delete(k);
  }

  sweep(): void {
    const t = this.now();
    for (const [k, e] of this.consoleTokens) {
      if (t - e.issuedAt >= this.absoluteMs || t - e.lastSeenAt >= this.idleMs) this.consoleTokens.delete(k);
    }
    for (const [k, e] of this.tickets) if (e.expiresAt <= t) this.tickets.delete(k);
    for (const [k, e] of this.endpointTokens) if (e.expiresAt <= t) this.endpointTokens.delete(k);
  }

  get sizes(): { console: number; tickets: number; endpoint: number } {
    return { console: this.consoleTokens.size, tickets: this.tickets.size, endpoint: this.endpointTokens.size };
  }
}
