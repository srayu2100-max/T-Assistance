import { createHash, createPublicKey, randomUUID } from "node:crypto";
import {
  ALL_CAPABILITIES,
  LIMITS,
  sasGatedFor,
  redactCommand,
  sanitizeForDisplay,
  type AuditActor,
  type AuditEvent,
  type AuditEventType,
  type Capability,
  type EndReason,
  type EndpointInfo,
  type ErrorCode,
  type IceServersResponse,
  type Invitation,
  type InvitationTarget,
  type JoinResponse,
  type JsonWebKeyLike,
  type OpAuthorize,
  type OpResult,
  type Participant,
  type Session,
  type Technician,
  type VerifiedTechnician,
  type ConsentDecision,
} from "@t-assistance/protocol";
import { endpointCaps, canInvite, intersect, isTech, roleCaps } from "../auth/roles.js";
import type { Ctx } from "../ctx.js";
import { recordAudit, recordAuditBestEffort, techActor } from "../ctx.js";
import { HttpError } from "../http.js";
import { FixedWindowLimiter, TokenBucketLimiter } from "../ratelimit.js";
import { buildIceServers } from "../turn.js";
import { generateCode, hashCode, normalizeCode } from "./codes.js";
import { ceilingFor, clipConsent, recomputeCeilings } from "./policy.js";
import type { InvitationRecord, SessionRecord, SessionStore } from "./store.js";

export type ManagerEvent =
  | { kind: "snapshot"; sessionId: string }
  | { kind: "participant_request"; sessionId: string; participant: Participant; technician: VerifiedTechnician; requested: Capability[] }
  | { kind: "consent_request"; sessionId: string; participantId: string; requested: Capability[] }
  | { kind: "participant_gone"; sessionId: string; participantId: string; reason: "left" | "removed" | "rejected" }
  | { kind: "ended"; sessionId: string; reason: EndReason };

export interface ManagerOptions {
  maxLiveSessions?: number;
  /** How long the endpoint socket may be down before the session ends. */
  endpointGraceMs?: number;
  /** Retention of ended sessions in memory. */
  endedRetentionMs?: number;
  /** At most this many ended sessions stay in memory; the oldest are evicted first (default 5000). */
  maxRetainedEnded?: number;
  /** Sessions one technician may create per minute (default 10). */
  sessionCreatesPerMinute?: number;
  /**
   * Extra capabilities for senior technicians, beyond the v2 role table (default none). The standalone service uses
   * ["control"] only in tests and development: in production `control` belongs to Talio's right/commands (design D10).
   */
  seniorExtraCaps?: Capability[];
}

const LIVE = new Set(["waiting_for_endpoint", "waiting_for_consent", "connected"]);
const PARTICIPANT_LIVE = new Set(["pending_employee", "active"]);
const MAX_OPS_PER_SESSION = 2000;

const OP_TABLE = {
  "sysinfo.get": { cap: "sysinfo", ok: "sysinfo_read_authorized", denied: "sysinfo_read_denied" },
  "shell.exec": { cap: "shell", ok: "shell_command_authorized", denied: "shell_command_denied" },
  "file.push": { cap: "files_push", ok: "file_push_authorized", denied: "file_push_denied" },
  "file.pull": { cap: "files_pull", ok: "file_pull_authorized", denied: "file_pull_denied" },
  chat: { cap: "chat", ok: "chat_message", denied: "chat_message" },
  "screen.view": { cap: "view", ok: "screen_view_authorized", denied: "screen_view_denied" },
  "input.control": { cap: "control", ok: "control_authorized", denied: "control_denied" },
} as const satisfies Record<string, { cap: Capability; ok: AuditEventType; denied: AuditEventType }>;

const FINISHED_EVENT: Partial<Record<keyof typeof OP_TABLE, AuditEventType>> = {
  "shell.exec": "shell_command_finished",
  "file.push": "file_push_finished",
  "file.pull": "file_pull_finished",
  "screen.view": "screen_view_finished",
  "input.control": "control_finished",
};

export function jwkThumbprint(jwk: JsonWebKeyLike): string {
  // RFC 7638: required members, lexicographic order, no whitespace.
  return createHash("sha256")
    .update(JSON.stringify({ crv: jwk.crv, kty: jwk.kty, x: jwk.x, y: jwk.y }))
    .digest("base64url");
}

function verified(t: Technician): VerifiedTechnician {
  return {
    displayName: t.displayName,
    ...(t.email ? { email: t.email } : {}),
    ...(t.department ? { department: t.department } : {}),
    teams: [...t.teams],
  };
}

const clone = <T>(v: T): T => structuredClone(v);
const uniq = (caps: readonly Capability[]): Capability[] => ALL_CAPABILITIES.filter((c) => caps.includes(c));

export class SessionManager {
  private readonly listeners = new Set<(e: ManagerEvent) => void>();
  private readonly opLimiter = new FixedWindowLimiter(LIMITS.opAuthorizePerWindow, LIMITS.opAuthorizeWindowSeconds * 1000);
  private readonly createLimiter: FixedWindowLimiter;
  private readonly maxRetainedEnded: number;
  /** Ids of ended sessions, oldest first, for the retention cap. */
  private endedOrder: string[] = [];
  private readonly sasMismatches = new WeakMap<SessionRecord, Map<string, number>>();
  private readonly sysinfoLimiter = new FixedWindowLimiter(1, LIMITS.sysinfoMinIntervalSeconds * 1000);
  readonly endpointGraceMs: number;
  private readonly maxLive: number;
  private readonly retentionMs: number;
  private sweepTimer: NodeJS.Timeout | undefined;

  private readonly seniorExtra: Capability[];

  /** Adds the configured extra capabilities for a senior technician to a ceiling (the table in roles.ts is unchanged). */
  private withExtra(ceiling: Capability[], roles: readonly string[], allowed?: readonly Capability[]): Capability[] {
    if (this.seniorExtra.length === 0 || !roles.includes("senior_technician")) return ceiling;
    const add = this.seniorExtra.filter((c) => !allowed || allowed.includes(c));
    return uniq([...ceiling, ...add]);
  }

  constructor(
    private readonly ctx: Ctx,
    private readonly store: SessionStore,
    opts: ManagerOptions = {},
  ) {
    this.seniorExtra = opts.seniorExtraCaps ?? [];
    this.maxLive = opts.maxLiveSessions ?? LIMITS.maxLiveSessions;
    this.endpointGraceMs = opts.endpointGraceMs ?? LIMITS.endpointReconnectGraceSeconds * 1000;
    this.retentionMs = opts.endedRetentionMs ?? 24 * 3600_000;
    this.maxRetainedEnded = opts.maxRetainedEnded ?? LIMITS.maxRetainedEndedSessions;
    this.createLimiter = new FixedWindowLimiter(opts.sessionCreatesPerMinute ?? LIMITS.sessionCreatesPerMinute, 60_000, () => this.now());
    // The limiters read the injected clock lazily through Date-independent windows only when
    // tests replace ctx.now; they use the real clock otherwise (fixed windows are short).
  }

  // ------------------------------------------------------------------ events
  subscribe(fn: (e: ManagerEvent) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }
  private emit(e: ManagerEvent): void {
    for (const l of this.listeners) {
      try {
        l(e);
      } catch (err) {
        this.ctx.logger.error("manager listener failed", { error: String(err) });
      }
    }
  }
  private emitSnapshot(rec: SessionRecord): void {
    this.emit({ kind: "snapshot", sessionId: rec.session.id });
  }

  startSweeper(): void {
    if (this.sweepTimer) return;
    this.sweepTimer = setInterval(() => void this.sweep(), LIMITS.sweepIntervalSeconds * 1000);
    this.sweepTimer.unref();
  }
  stopSweeper(): void {
    if (this.sweepTimer) clearInterval(this.sweepTimer);
    this.sweepTimer = undefined;
  }

  // --------------------------------------------------------------- lookups
  private now(): number {
    return this.ctx.now();
  }
  private iso(ms = this.now()): string {
    return new Date(ms).toISOString();
  }
  private rec(id: string): SessionRecord | undefined {
    return this.store.get(id);
  }
  private isLive(rec: SessionRecord): boolean {
    return LIVE.has(rec.session.status);
  }
  snapshot(id: string): Session | undefined {
    const r = this.rec(id);
    return r ? clone(r.session) : undefined;
  }
  /** Mutable access for the hub's read-only checks. */
  peek(id: string): Readonly<SessionRecord> | undefined {
    return this.rec(id);
  }
  participantOf(rec: SessionRecord, userId: string): Participant | undefined {
    // A user can have been removed and re-invited: prefer a live participant entry.
    const mine = rec.session.participants.filter((p) => p.technician.id === userId);
    return mine.find((p) => PARTICIPANT_LIVE.has(p.state)) ?? mine[mine.length - 1];
  }
  isLiveParticipant(userId: string, sessionId: string): boolean {
    const rec = this.rec(sessionId);
    if (!rec || !this.isLive(rec)) return false;
    const p = this.participantOf(rec, userId);
    return !!p && PARTICIPANT_LIVE.has(p.state);
  }
  private requireRec(id: string): SessionRecord {
    const rec = this.rec(id);
    if (!rec) throw new HttpError(404, "not_found", "Session not found");
    return rec;
  }
  private requireLive(rec: SessionRecord): void {
    if (!this.isLive(rec)) throw new HttpError(409, "session_ended", "Session is no longer active");
  }
  private requireParticipant(rec: SessionRecord, user: Technician): Participant {
    const p = this.participantOf(rec, user.id);
    if (!p) throw new HttpError(404, "not_found", "Session not found");
    if (!this.isLive(rec)) throw new HttpError(409, "session_ended", "Session is no longer active");
    if (!PARTICIPANT_LIVE.has(p.state)) throw new HttpError(404, "not_found", "Session not found");
    return p;
  }
  private requireOwner(rec: SessionRecord, user: Technician): Participant {
    const p = this.requireParticipant(rec, user);
    if (!p.isOwner) throw new HttpError(403, "forbidden", "Only the session owner can do this");
    return p;
  }
  private endpointActor(rec: SessionRecord): AuditActor {
    return { kind: "endpoint", endpointId: rec.endpointId ?? "unjoined", ...(rec.session.endpoint?.hostname ? { hostname: rec.session.endpoint.hostname } : {}) };
  }
  private async audit(e: Omit<AuditEvent, "at" | "source"> & { source?: AuditEvent["source"] }): Promise<void> {
    await recordAuditBestEffort(this.ctx, e);
  }
  private async auditStrict(e: Omit<AuditEvent, "at" | "source"> & { source?: AuditEvent["source"] }): Promise<void> {
    try {
      await recordAudit(this.ctx, e);
    } catch (err) {
      this.ctx.logger.error("audit append failed", { type: e.type, error: String(err) });
      throw new HttpError(503, "internal", "Audit log unavailable");
    }
  }

  // ------------------------------------------------------------ create/list
  async create(user: Technician, requested: Capability[]): Promise<{ session: Session; code: string }> {
    const ceiling = this.withExtra(roleCaps(user.roles), user.roles);
    const want = uniq(requested);
    if (want.length === 0 || want.some((c) => !ceiling.includes(c))) {
      throw new HttpError(403, "forbidden", "Requested capabilities exceed your role");
    }
    if (!this.createLimiter.take(user.id)) throw new HttpError(429, "rate_limited", "You are creating sessions too quickly", 30);
    let live = 0;
    let mine = 0;
    for (const r of this.store.all()) {
      if (!this.isLive(r)) continue;
      live++;
      if (r.session.participants.some((p) => p.isOwner && p.technician.id === user.id && PARTICIPANT_LIVE.has(p.state))) mine++;
    }
    if (live >= this.maxLive) throw new HttpError(429, "busy", "The server is at its session limit", 30);
    if (mine >= LIMITS.maxActiveSessionsPerUser) {
      throw new HttpError(409, "conflict", `You already have ${LIMITS.maxActiveSessionsPerUser} active sessions`);
    }

    let code = generateCode();
    for (let i = 0; i < 20 && this.store.findByCodeHash(hashCode(code)); i++) code = generateCode();
    const codeHash = hashCode(code);
    if (this.store.findByCodeHash(codeHash)) throw new HttpError(503, "busy", "Could not allocate a code");

    const nowMs = this.now();
    const owner: Participant = {
      id: randomUUID(),
      technician: clone(user),
      isOwner: true,
      ceiling,
      consent: [],
      state: "pending_employee",
      sasConfirmed: false,
      joinedAt: this.iso(nowMs),
    };
    const session: Session = {
      id: randomUUID(),
      status: "waiting_for_endpoint",
      ownerParticipantId: owner.id,
      participants: [owner],
      requested: want,
      createdAt: this.iso(nowMs),
      expiresAt: this.iso(nowMs + this.ctx.config.sessionCodeTtlSeconds * 1000),
    };
    const rec: SessionRecord = {
      session,
      codeHash,
      codeExpiresAt: nowMs + this.ctx.config.sessionCodeTtlSeconds * 1000,
      inviteCaps: new Map(),
      askEachCommand: new Map(),
      invitations: new Map(),
      ops: new Map(),
      lastActivityAt: nowMs,
    };
    this.store.add(rec);
    this.store.indexCode(codeHash, session.id);
    try {
      await this.auditStrict({
        type: "session_created",
        sessionId: session.id,
        actor: techActor(user, owner.id),
        outcome: "success",
        detail: { requested: want, userId: user.id },
      });
    } catch (err) {
      this.store.delete(session.id);
      throw err;
    }
    return { session: clone(session), code };
  }

  list(user: Technician, state: "active" | "recent"): Session[] {
    const out: Session[] = [];
    for (const rec of this.store.all()) {
      if (!rec.session.participants.some((p) => p.technician.id === user.id)) continue;
      const live = this.isLive(rec);
      if ((state === "active") === live) out.push(clone(rec.session));
    }
    return out.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  get(user: Technician, id: string): Session {
    const rec = this.requireRec(id);
    const auditor = user.roles.includes("auditor");
    if (!auditor && !rec.session.participants.some((p) => p.technician.id === user.id)) {
      throw new HttpError(404, "not_found", "Session not found");
    }
    return clone(rec.session);
  }

  iceServers(id: string, who: { user?: Technician; endpoint?: boolean }): IceServersResponse {
    const rec = this.requireRec(id);
    this.requireLive(rec);
    if (who.user) {
      const p = this.requireParticipant(rec, who.user);
      return buildIceServers(this.ctx.config, p.id, this.now());
    }
    return buildIceServers(this.ctx.config, "endpoint", this.now());
  }

  // ------------------------------------------------------------------ join
  /** Returns undefined for wrong, expired and used codes alike (callers answer one identical 404). */
  async join(
    rawCode: string,
    endpoint: EndpointInfo,
    deviceKey: JsonWebKeyLike,
  ): Promise<JoinResponse | undefined> {
    // The device key is checked FIRST, whatever the code is: a 400 for a bad key must not reveal whether the
    // code is live (and must not leave the code usable without having consumed a failure).
    try {
      const key = createPublicKey({ key: deviceKey as never, format: "jwk" });
      if (key.asymmetricKeyType !== "ec" || key.asymmetricKeyDetails?.namedCurve !== "prime256v1") throw new Error("not P-256");
    } catch {
      throw new HttpError(400, "bad_request", "deviceKey must be an EC P-256 public key");
    }
    const normalized = normalizeCode(rawCode);
    // Same work for every outcome: hash, look up, then decide.
    const hash = hashCode(normalized ?? "invalid-" + rawCode.slice(0, 32));
    const rec = this.store.findByCodeHash(hash);
    const nowMs = this.now();
    if (!normalized || !rec || rec.session.status !== "waiting_for_endpoint" || rec.codeHash !== hash) return undefined;
    if (rec.codeExpiresAt <= nowMs) {
      // End the session in the background: the answer must not be slower (audit fsync) than for a wrong code.
      void this.expireCode(rec).catch((err) => this.ctx.logger.error("expiring a join code failed", { error: String(err) }));
      return undefined;
    }
    // Single use: consume the code before any await.
    this.store.dropCode(hash);
    rec.codeHash = undefined;
    const clean: EndpointInfo = {
      kind: endpoint.kind,
      platform: endpoint.platform,
      ...(endpoint.protocol ? { protocol: endpoint.protocol } : {}),
      ...(endpoint.hostname ? { hostname: sanitizeForDisplay(endpoint.hostname, LIMITS.shortTextChars) } : {}),
      ...(endpoint.osUser ? { osUser: sanitizeForDisplay(endpoint.osUser, LIMITS.shortTextChars) } : {}),
      ...(endpoint.agentVersion ? { agentVersion: sanitizeForDisplay(endpoint.agentVersion, 64) } : {}),
    };
    rec.session.endpoint = clean;
    rec.session.status = "waiting_for_consent";
    rec.endpointId = jwkThumbprint(deviceKey);
    rec.lastActivityAt = nowMs;
    rec.endpointDownSince = nowMs; // must connect its WebSocket within the grace period
    const maxMs = Date.parse(rec.session.createdAt) + this.ctx.config.sessionMaxHours * 3600_000;
    rec.session.expiresAt = this.iso(maxMs);
    const issued = this.ctx.tokens.issueEndpointToken(rec.session.id, deviceKey, Math.max(1000, maxMs - nowMs));
    if (!issued) {
      await this.endSession(rec, "error", "ended");
      throw new HttpError(503, "busy", "Too many tokens outstanding");
    }
    const owner = rec.session.participants.find((p) => p.isOwner)!;
    try {
      await this.auditStrict({
        type: "endpoint_joined",
        sessionId: rec.session.id,
        actor: this.endpointActor(rec),
        outcome: "success",
        detail: {
          kind: clean.kind,
          platform: clean.platform,
          hostname: clean.hostname ?? null,
          osUser: clean.osUser ?? null,
          agentVersion: clean.agentVersion ?? null,
          deviceKeyThumbprint: rec.endpointId,
        },
      });
    } catch (err) {
      await this.endSession(rec, "error", "ended");
      throw err;
    }
    void this.requestApproval(rec, owner, uniq(intersect(rec.session.requested, owner.ceiling)));
    this.emitSnapshot(rec);
    return {
      sessionId: rec.session.id,
      endpointToken: issued.token,
      technician: verified(owner.technician),
      requested: uniq(intersect(rec.session.requested, owner.ceiling)),
      signalUrl: this.ctx.config.publicUrl.replace(/^http/, "ws") + "/signal",
    };
  }

  private async requestApproval(rec: SessionRecord, p: Participant, requested: Capability[]): Promise<void> {
    this.emit({
      kind: "participant_request",
      sessionId: rec.session.id,
      participant: clone(p),
      technician: verified(p.technician),
      requested,
    });
    await this.audit({
      type: "participant_approval_requested",
      sessionId: rec.session.id,
      actor: techActor(p.technician, p.id),
      detail: { participantId: p.id, userId: p.technician.id, requested },
    });
  }

  /** Pending participants whose approval request the endpoint has not answered (for reconnects). */
  pendingRequests(id: string): Array<{ participant: Participant; technician: VerifiedTechnician; requested: Capability[] }> {
    const rec = this.rec(id);
    if (!rec || !this.isLive(rec) || !rec.session.endpoint) return [];
    return rec.session.participants
      .filter((p) => p.state === "pending_employee")
      .map((p) => ({
        participant: clone(p),
        technician: verified(p.technician),
        requested: uniq(intersect(p.isOwner ? rec.session.requested : (rec.inviteCaps.get(p.id) ?? p.ceiling), p.ceiling)),
      }));
  }

  // ------------------------------------------------- endpoint connectivity
  endpointConnected(id: string): void {
    const rec = this.rec(id);
    if (rec) rec.endpointDownSince = undefined;
  }
  endpointDisconnected(id: string): void {
    const rec = this.rec(id);
    if (rec && this.isLive(rec) && rec.endpointDownSince === undefined) rec.endpointDownSince = this.now();
  }
  /** Remember an ended session, and evict the oldest ones beyond the cap (their audit records stay in the log). */
  private retainEnded(id: string): void {
    this.endedOrder.push(id);
    while (this.endedOrder.length > this.maxRetainedEnded) {
      const old = this.endedOrder.shift()!;
      const r = this.store.get(old);
      if (r && !this.isLive(r)) this.store.delete(old);
    }
  }

  /**
   * Called by the hub's grace timer and by sweep. A timer can fire a millisecond early by Date.now() (the event
   * loop's cached time), so the timer passes a small margin; otherwise the session would linger until the next sweep.
   */
  async endIfEndpointGone(id: string, marginMs = 0): Promise<boolean> {
    const rec = this.rec(id);
    if (!rec || !this.isLive(rec) || rec.endpointDownSince === undefined) return false;
    if (this.now() - rec.endpointDownSince < this.endpointGraceMs - marginMs) return false;
    await this.endSession(rec, "endpoint", "ended");
    return true;
  }

  // --------------------------------------------------------------- consent
  async applyConsent(sessionId: string, d: ConsentDecision): Promise<{ ok: true } | { ok: false; code: ErrorCode; message: string }> {
    const rec = this.rec(sessionId);
    if (!rec || !this.isLive(rec)) return { ok: false, code: "session_ended", message: "Session is not active" };
    const p = rec.session.participants.find((x) => x.id === d.participantId);
    if (!p || !PARTICIPANT_LIVE.has(p.state)) return { ok: false, code: "bad_request", message: "Unknown participant" };
    const pending = p.state === "pending_employee";
    const granted = d.granted === null ? null : uniq(d.granted);
    const actor = this.endpointActor(rec);

    if (granted === null || (pending && granted.length === 0)) {
      // Declined (or rejected an already-active participant).
      p.state = "rejected";
      p.leftAt = this.iso();
      p.consent = [];
      await this.audit({
        type: "consent_declined",
        sessionId,
        actor,
        source: "server",
        outcome: "denied",
        detail: { participantId: p.id, userId: p.technician.id },
      });
      if (p.isOwner) {
        // Without an active owner nobody could invite, remove, transfer or end the session: end it.
        await this.endSession(rec, "endpoint", pending ? "declined" : "ended");
      } else {
        this.emit({ kind: "participant_gone", sessionId, participantId: p.id, reason: "rejected" });
        this.emitSnapshot(rec);
      }
      return { ok: true };
    }

    const before = [...p.consent];
    const after = clipConsent(granted, p.ceiling);
    p.consent = after;
    rec.askEachCommand.set(p.id, d.askEachCommand === true);
    if (pending) {
      p.state = "active";
      if (rec.session.status === "waiting_for_consent" && rec.session.participants.some((x) => x.isOwner && x.state === "active")) {
        rec.session.status = "connected";
      }
      await this.audit({
        type: "consent_granted",
        sessionId,
        actor,
        outcome: "success",
        detail: { participantId: p.id, userId: p.technician.id, granted: after, askEachCommand: d.askEachCommand === true },
      });
    } else {
      await this.audit({
        type: "consent_changed",
        sessionId,
        actor,
        outcome: "success",
        detail: { participantId: p.id, before, after, by: "employee" },
      });
    }
    this.emitSnapshot(rec);
    return { ok: true };
  }

  async requestConsent(user: Technician, sessionId: string, add: Capability[]): Promise<void> {
    const rec = this.requireRec(sessionId);
    const p = this.requireParticipant(rec, user);
    this.requireLive(rec);
    if (p.state !== "active") throw new HttpError(409, "conflict", "Your access has not been approved by the employee yet");
    const want = uniq(add);
    if (want.some((c) => !p.ceiling.includes(c))) throw new HttpError(403, "forbidden", "Requested capabilities exceed your ceiling");
    const kind = rec.session.endpoint?.kind;
    if (kind && want.some((c) => !endpointCaps(rec.session.endpoint).includes(c))) {
      throw new HttpError(403, "forbidden", "This endpoint cannot provide that capability");
    }
    const fresh = want.filter((c) => !p.consent.includes(c));
    await this.audit({
      type: "consent_requested",
      sessionId,
      actor: techActor(user, p.id),
      detail: { participantId: p.id, add: want },
    });
    if (fresh.length > 0) this.emit({ kind: "consent_request", sessionId, participantId: p.id, requested: fresh });
  }

  async setSas(sessionId: string, participantId: string, matched: boolean): Promise<boolean> {
    const rec = this.rec(sessionId);
    if (!rec || !this.isLive(rec)) return false;
    const p = rec.session.participants.find((x) => x.id === participantId);
    if (!p || !PARTICIPANT_LIVE.has(p.state)) return false;
    p.sasConfirmed = matched;
    await this.audit({
      type: matched ? "sas_confirmed" : "sas_mismatch",
      sessionId,
      actor: this.endpointActor(rec),
      outcome: matched ? "success" : "failure",
      detail: { participantId, userId: p.technician.id },
    });
    if (!matched) {
      // A man in the middle must not be able to keep re-prompting the employee until someone answers yes.
      let counts = this.sasMismatches.get(rec);
      if (!counts) this.sasMismatches.set(rec, (counts = new Map()));
      const n = (counts.get(participantId) ?? 0) + 1;
      counts.set(participantId, n);
      if (n >= LIMITS.sasMismatchesBeforeRemoval && !p.isOwner) {
        await this.dropParticipant(rec, p, "removed", this.endpointActor(rec), "sas_mismatch");
        return true;
      }
      if (n >= LIMITS.sasMismatchesBeforeRemoval && p.isOwner) {
        await this.endSession(rec, "error", "ended", this.endpointActor(rec));
        return true;
      }
    }
    this.emitSnapshot(rec);
    return true;
  }

  /** The endpoint's peer connection closed or was replaced: the SAS no longer holds. Not a mismatch. */
  resetSas(sessionId: string, participantId: string): boolean {
    const rec = this.rec(sessionId);
    if (!rec || !this.isLive(rec)) return false;
    const p = rec.session.participants.find((x) => x.id === participantId);
    if (!p || !PARTICIPANT_LIVE.has(p.state)) return false;
    if (p.sasConfirmed) {
      p.sasConfirmed = false;
      this.emitSnapshot(rec);
    }
    return true;
  }

  // ------------------------------------------------- leave / remove / end
  async leave(user: Technician, sessionId: string): Promise<void> {
    const rec = this.requireRec(sessionId);
    const p = this.requireParticipant(rec, user);
    this.requireLive(rec);
    if (p.isOwner) throw new HttpError(403, "forbidden", "The owner cannot leave; transfer ownership or end the session");
    await this.dropParticipant(rec, p, "left", techActor(user, p.id), "self");
  }

  async removeParticipant(user: Technician, sessionId: string, participantId: string): Promise<void> {
    const rec = this.requireRec(sessionId);
    const owner = this.requireOwner(rec, user);
    this.requireLive(rec);
    if (participantId === owner.id) throw new HttpError(409, "conflict", "You cannot remove yourself");
    const target = rec.session.participants.find((p) => p.id === participantId);
    if (!target || !PARTICIPANT_LIVE.has(target.state)) throw new HttpError(404, "not_found", "Participant not found");
    await this.dropParticipant(rec, target, "removed", techActor(user, owner.id), owner.id);
  }

  private async dropParticipant(
    rec: SessionRecord,
    p: Participant,
    reason: "left" | "removed",
    actor: AuditActor,
    by: string,
  ): Promise<void> {
    p.state = reason;
    p.leftAt = this.iso();
    p.consent = [];
    p.sasConfirmed = false;
    // Invitations this participant brought in stay as they are; ceilings of the others are unaffected,
    // but recompute anyway so the invariant holds after every membership change.
    this.recompute(rec);
    this.emit({ kind: "participant_gone", sessionId: rec.session.id, participantId: p.id, reason });
    this.emitSnapshot(rec);
    await this.audit({
      type: reason === "left" ? "participant_left" : "participant_removed",
      sessionId: rec.session.id,
      actor,
      outcome: "success",
      detail: { participantId: p.id, userId: p.technician.id, by },
    });
  }

  async end(user: Technician, sessionId: string): Promise<void> {
    const rec = this.requireRec(sessionId);
    this.requireOwner(rec, user);
    this.requireLive(rec);
    await this.endSession(rec, "owner", "ended", techActor(user));
  }

  /** The employee ended it (endpoint `end` message). */
  async endByEndpoint(sessionId: string): Promise<void> {
    const rec = this.rec(sessionId);
    if (rec && this.isLive(rec)) await this.endSession(rec, "endpoint", "ended");
  }

  /** Any end path: audited once, tokens revoked, invitations rejected, hub told to close sockets. */
  async endSession(
    rec: SessionRecord,
    reason: EndReason,
    status: "ended" | "declined" | "expired",
    actor: AuditActor = { kind: "system" },
  ): Promise<void> {
    if (!this.isLive(rec)) return; // idempotent: one audit record per session
    const nowMs = this.now();
    const s = rec.session;
    const startedMs = Date.parse(s.createdAt);
    s.status = status;
    s.endedAt = this.iso(nowMs);
    s.endReason = reason;
    rec.endedAtMs = nowMs;
    this.retainEnded(s.id);
    if (rec.codeHash) {
      this.store.dropCode(rec.codeHash);
      rec.codeHash = undefined;
    }
    this.ctx.tokens.revokeSession(s.id);
    for (const ir of rec.invitations.values()) {
      if (ir.inv.status === "pending") ir.inv.status = "revoked";
    }
    for (const p of s.participants) {
      if (PARTICIPANT_LIVE.has(p.state)) {
        p.state = "left";
        p.leftAt = s.endedAt;
      }
      p.consent = [];
    }
    this.emitSnapshot(rec);
    this.emit({ kind: "ended", sessionId: s.id, reason });
    await this.audit({
      type: status === "expired" ? "session_expired" : "session_ended",
      sessionId: s.id,
      actor,
      outcome: status === "declined" ? "denied" : "success",
      detail:
        status === "expired"
          ? {}
          : {
              reason,
              status,
              durationSeconds: Math.max(0, Math.round((nowMs - startedMs) / 1000)),
              participants: s.participants.map((p) => p.technician.id),
            },
    });
  }

  private async expireCode(rec: SessionRecord): Promise<void> {
    await this.endSession(rec, "expired", "expired");
  }

  // --------------------------------------------------------------- transfer
  private recompute(rec: SessionRecord): Array<{ p: Participant; before: Capability[]; clipped: boolean }> {
    const live = rec.session.participants.filter((p) => PARTICIPANT_LIVE.has(p.state));
    const ceilings = recomputeCeilings(
      live.map((p) => ({ participantId: p.id, roles: p.technician.roles, inviteCaps: rec.inviteCaps.get(p.id) })),
      rec.session.ownerParticipantId,
    );
    const changes: Array<{ p: Participant; before: Capability[]; clipped: boolean }> = [];
    for (const p of live) {
      const before = [...p.consent];
      p.ceiling = this.withExtra(ceilings.get(p.id) ?? [], p.technician.roles, p.id === rec.session.ownerParticipantId ? undefined : rec.inviteCaps.get(p.id));
      const clipped = clipConsent(p.consent, p.ceiling);
      if (clipped.length !== p.consent.length) {
        p.consent = clipped;
        changes.push({ p, before, clipped: true });
      }
    }
    return changes;
  }

  async transfer(user: Technician, sessionId: string, toParticipantId: string): Promise<Session> {
    const rec = this.requireRec(sessionId);
    const from = this.requireOwner(rec, user);
    this.requireLive(rec);
    const to = rec.session.participants.find((p) => p.id === toParticipantId);
    if (!to || to.state !== "active") throw new HttpError(409, "conflict", "The new owner must be an active participant");
    if (to.id === from.id) throw new HttpError(409, "conflict", "You already own this session");
    if (!isTech(to.technician.roles)) throw new HttpError(403, "forbidden", "The new owner must be a technician");
    from.isOwner = false;
    to.isOwner = true;
    rec.session.ownerParticipantId = to.id;
    const clips = this.recompute(rec);
    this.emitSnapshot(rec);
    await this.audit({
      type: "ownership_transferred",
      sessionId,
      actor: techActor(user, from.id),
      outcome: "success",
      detail: {
        fromParticipantId: from.id,
        toParticipantId: to.id,
        newCeilings: rec.session.participants.filter((p) => PARTICIPANT_LIVE.has(p.state)).map((p) => `${p.id}=${p.ceiling.join(",")}`),
      },
    });
    for (const c of clips) {
      await this.audit({
        type: "consent_changed",
        sessionId,
        actor: { kind: "system" },
        outcome: "success",
        detail: { participantId: c.p.id, before: c.before, after: c.p.consent, by: "ceiling_clip" },
      });
    }
    return clone(rec.session);
  }

  // ------------------------------------------------------------ invitations
  async invite(user: Technician, sessionId: string, target: InvitationTarget, caps: Capability[]): Promise<Invitation> {
    const rec = this.requireRec(sessionId);
    const owner = this.requireOwner(rec, user);
    this.requireLive(rec);
    if (!canInvite(user.roles)) throw new HttpError(403, "forbidden", "Your role cannot invite");
    this.expireInvitations(rec);
    const pending = [...rec.invitations.values()].filter((i) => i.inv.status === "pending").length;
    const members = rec.session.participants.filter((p) => PARTICIPANT_LIVE.has(p.state)).length;
    if (pending >= LIMITS.maxPendingInvitations) throw new HttpError(409, "conflict", "Too many pending invitations");
    if (members + pending >= LIMITS.maxParticipants) throw new HttpError(409, "conflict", "The session is full");
    this.requireParticipantRoom(rec, pending);
    if (target.kind === "user") {
      if (target.userId === user.id) throw new HttpError(409, "conflict", "You are already in this session");
      const t = this.ctx.directory.get(target.userId);
      if (!t || !isTech(t.roles)) throw new HttpError(404, "not_found", "No such technician");
      if (rec.session.participants.some((p) => p.technician.id === target.userId && PARTICIPANT_LIVE.has(p.state))) {
        throw new HttpError(409, "conflict", "Already a participant");
      }
    }
    const nowMs = this.now();
    const inv: Invitation = {
      id: randomUUID(),
      sessionId,
      invitedBy: clone(user),
      target: clone(target),
      caps: uniq(intersect(caps, owner.ceiling)),
      status: "pending",
      createdAt: this.iso(nowMs),
      expiresAt: this.iso(nowMs + LIMITS.invitationTtlSeconds * 1000),
    };
    rec.invitations.set(inv.id, { inv, declinedBy: new Set() });
    await this.audit({
      type: "participant_invited",
      sessionId,
      actor: techActor(user, owner.id),
      outcome: "success",
      detail: {
        invitationId: inv.id,
        target: target.kind === "user" ? `user:${target.userId}` : `team:${target.team}`,
        caps: inv.caps,
      },
    });
    return clone(inv);
  }

  async revokeInvitation(user: Technician, sessionId: string, invId: string): Promise<void> {
    const rec = this.requireRec(sessionId);
    this.requireOwner(rec, user);
    const ir = rec.invitations.get(invId);
    if (!ir || ir.inv.status !== "pending") throw new HttpError(404, "not_found", "Invitation not found");
    ir.inv.status = "revoked";
    await this.audit({
      type: "invitation_revoked",
      sessionId,
      actor: techActor(user),
      detail: { invitationId: invId, userId: user.id },
    });
  }

  private targetsUser(inv: Invitation, user: Technician): boolean {
    return inv.target.kind === "user" ? inv.target.userId === user.id : user.teams.includes(inv.target.team);
  }

  private expireInvitations(rec: SessionRecord): InvitationRecord[] {
    const nowMs = this.now();
    const expired: InvitationRecord[] = [];
    for (const ir of rec.invitations.values()) {
      if (ir.inv.status === "pending" && Date.parse(ir.inv.expiresAt) <= nowMs) {
        ir.inv.status = "expired";
        expired.push(ir);
      }
    }
    return expired;
  }

  listInvitationsFor(user: Technician): Invitation[] {
    const out: Invitation[] = [];
    for (const rec of this.store.all()) {
      if (!this.isLive(rec)) continue;
      this.expireInvitations(rec);
      for (const ir of rec.invitations.values()) {
        if (ir.inv.status === "pending" && this.targetsUser(ir.inv, user) && !ir.declinedBy.has(user.id)) out.push(clone(ir.inv));
      }
    }
    return out;
  }

  private findInvitation(invId: string): { rec: SessionRecord; ir: InvitationRecord } | undefined {
    for (const rec of this.store.all()) {
      const ir = rec.invitations.get(invId);
      if (ir) return { rec, ir };
    }
    return undefined;
  }

  /**
   * People who left, were removed or were rejected stay in the snapshot, and SessionSchema allows 16 entries
   * in all: past that, every snapshot would fail to parse at the agent and the console. Refuse earlier with a
   * clear message instead (the employee's computer would otherwise stop receiving updates).
   */
  private requireParticipantRoom(rec: SessionRecord, pendingInvitations: number): void {
    if (rec.session.participants.length + pendingInvitations >= LIMITS.maxParticipantEntries) {
      throw new HttpError(409, "conflict", `This session has reached its limit of ${LIMITS.maxParticipantEntries} participants over its lifetime (including people who left). Start a new session.`);
    }
  }

  async acceptInvitation(user: Technician, invId: string): Promise<{ session: Session; participantId: string }> {
    const hit = this.findInvitation(invId);
    if (!hit || hit.ir.inv.status !== "pending" || !this.targetsUser(hit.ir.inv, user) || hit.ir.declinedBy.has(user.id)) {
      throw new HttpError(404, "not_found", "Invitation not found");
    }
    const { rec, ir } = hit;
    if (!this.isLive(rec)) throw new HttpError(409, "session_ended", "Session is no longer active");
    if (Date.parse(ir.inv.expiresAt) <= this.now()) {
      ir.inv.status = "expired";
      await this.audit({ type: "invitation_expired", sessionId: rec.session.id, actor: { kind: "system" }, detail: { invitationId: invId, userId: user.id } });
      throw new HttpError(410, "expired", "Invitation expired");
    }
    if (!isTech(user.roles)) throw new HttpError(403, "forbidden", "Only technicians can join sessions");
    if (rec.session.participants.some((p) => p.technician.id === user.id && PARTICIPANT_LIVE.has(p.state))) {
      throw new HttpError(409, "conflict", "Already a participant");
    }
    const members = rec.session.participants.filter((p) => PARTICIPANT_LIVE.has(p.state)).length;
    if (members >= LIMITS.maxParticipants) throw new HttpError(409, "conflict", "The session is full");
    this.requireParticipantRoom(rec, 0);

    const owner = rec.session.participants.find((p) => p.id === rec.session.ownerParticipantId)!;
    const p: Participant = {
      id: randomUUID(),
      technician: clone(user),
      isOwner: false,
      ceiling: this.withExtra(ceilingFor(user.roles, false, owner.technician.roles, ir.inv.caps), user.roles, ir.inv.caps),
      consent: [],
      state: "pending_employee",
      sasConfirmed: false,
      joinedAt: this.iso(),
    };
    ir.inv.status = "accepted"; // a team invitation is consumed by its first acceptor
    rec.session.participants.push(p);
    rec.inviteCaps.set(p.id, [...ir.inv.caps]);
    this.emitSnapshot(rec);
    await this.audit({
      type: "invitation_accepted",
      sessionId: rec.session.id,
      actor: techActor(user, p.id),
      outcome: "success",
      detail: { invitationId: invId, userId: user.id },
    });
    await this.audit({
      type: "participant_joined",
      sessionId: rec.session.id,
      actor: techActor(user, p.id),
      outcome: "success",
      detail: { participantId: p.id, userId: user.id, ceiling: p.ceiling, consent: [] },
    });
    if (rec.session.endpoint) {
      await this.requestApproval(rec, p, uniq(intersect(ir.inv.caps, p.ceiling)));
    }
    return { session: clone(rec.session), participantId: p.id };
  }

  async declineInvitation(user: Technician, invId: string): Promise<void> {
    const hit = this.findInvitation(invId);
    if (!hit || hit.ir.inv.status !== "pending" || !this.targetsUser(hit.ir.inv, user)) {
      throw new HttpError(404, "not_found", "Invitation not found");
    }
    if (hit.ir.inv.target.kind === "user") hit.ir.inv.status = "declined";
    else hit.ir.declinedBy.add(user.id); // team invitations stay open for the rest of the team
    await this.audit({
      type: "invitation_declined",
      sessionId: hit.rec.session.id,
      actor: techActor(user),
      detail: { invitationId: invId, userId: user.id },
    });
  }

  // -------------------------------------------------------- op authorisation
  /** The agent asks before it acts. Answered only after the audit record is durable. */
  async authorizeOp(sessionId: string, msg: OpAuthorize): Promise<{ ok: boolean; reason?: ErrorCode }> {
    const rec = this.rec(sessionId);
    // The standalone service is attended and protocol 2 only: it has no rows for the protocol 3 operations
    // (screen, files_manage, registry, elevated). Talio's server implements those from OP_CAPABILITY.
    if (!Object.hasOwn(OP_TABLE, msg.op) || msg.elevated === true) return { ok: false, reason: "not_implemented" };
    const opName = msg.op as keyof typeof OP_TABLE;
    const entry = OP_TABLE[opName];
    const p = rec?.session.participants.find((x) => x.id === msg.participantId);
    const actor: AuditActor = p ? techActor(p.technician, p.id) : { kind: "system" };
    const baseDetail: Record<string, string | number | boolean | null | string[]> = {
      opId: msg.opId,
      participantId: msg.participantId,
      ...(p ? { userId: p.technician.id } : {}),
    };
    switch (msg.summary.op) {
      case "shell.exec":
        Object.assign(baseDetail, {
          shell: msg.summary.shell,
          commandRedacted: redactCommand(msg.summary.commandRedacted),
          commandSha256: msg.summary.commandSha256,
          commandLength: msg.summary.commandLength,
        });
        break;
      case "file.push":
        Object.assign(baseDetail, { name: msg.summary.name, size: msg.summary.size, sha256: msg.summary.sha256 });
        break;
      case "file.pull":
        Object.assign(baseDetail, { path: msg.summary.path, size: msg.summary.size, sha256: msg.summary.sha256 });
        break;
      case "chat":
        Object.assign(baseDetail, { direction: msg.summary.direction, length: msg.summary.length });
        break;
      case "screen.view":
        Object.assign(baseDetail, { display: msg.summary.display });
        break;
      default:
        break;
    }

    const deny = async (reason: ErrorCode): Promise<{ ok: false; reason: ErrorCode }> => {
      if (rec) {
        await this.audit({
          type: entry.denied,
          sessionId,
          actor,
          outcome: "denied",
          detail: { ...baseDetail, reason },
        });
      }
      return { ok: false, reason };
    };

    if (!rec) return { ok: false, reason: "session_ended" };
    // Flood control first: every attempt counts, allowed or not.
    // Keyed by session and a participant that exists; every unknown id shares one bucket, so random ids from a
    // joined endpoint can neither fill the table nor lock other sessions out.
    if (!this.opLimiter.take(`${sessionId}:${p?.id ?? "?"}`)) return deny("rate_limited");
    if (msg.summary.op !== msg.op || entry.cap !== msg.capability) return deny("bad_request");
    if (rec.session.status !== "connected") return deny("session_ended");
    if (!p || p.state !== "active") return deny("not_authorized_by_server");
    const kind = rec.session.endpoint?.kind;
    if (!kind || !endpointCaps(rec.session.endpoint).includes(entry.cap)) return deny("not_authorized_by_server");
    if (!p.ceiling.includes(entry.cap)) return deny("not_authorized_by_server");
    if (!p.consent.includes(entry.cap)) return deny("not_granted");
    if (sasGatedFor(kind, rec.session.endpoint?.protocol ?? 2).includes(entry.cap) && !p.sasConfirmed) return deny("sas_required");
    if (msg.op === "sysinfo.get" && !this.sysinfoLimiter.take(`${sessionId}:${msg.participantId}`)) return deny("rate_limited");
    if (rec.ops.has(msg.opId)) return deny("bad_request");
    if (rec.ops.size >= MAX_OPS_PER_SESSION) {
      let dropped = false;
      for (const [k, v] of rec.ops) {
        if (v.finished) {
          rec.ops.delete(k);
          dropped = true;
          break;
        }
      }
      if (!dropped) return deny("busy");
    }

    try {
      await recordAudit(this.ctx, { type: entry.ok, sessionId, actor, outcome: "success", detail: baseDetail });
    } catch (err) {
      this.ctx.logger.error("audit append failed; refusing operation", { type: entry.ok, error: String(err) });
      return { ok: false, reason: "internal" };
    }
    rec.ops.set(msg.opId, {
      participantId: msg.participantId,
      op: opName,
      summary: Object.fromEntries(
        Object.entries(baseDetail).filter(([k]) => ["path", "name", "size", "sha256"].includes(k)),
      ) as Record<string, string | number | boolean | null>,
      finished: false,
    });
    rec.lastActivityAt = this.now();
    return { ok: true };
  }

  async recordOpResult(sessionId: string, msg: OpResult): Promise<{ ok: true } | { ok: false; code: ErrorCode; message: string }> {
    const rec = this.rec(sessionId);
    if (!rec) return { ok: false, code: "session_ended", message: "Session is not active" };
    const op = rec.ops.get(msg.opId);
    if (!op || op.finished) return { ok: false, code: "bad_request", message: "Unknown or already finished operation" };
    op.finished = true;
    rec.lastActivityAt = this.now();
    const type = FINISHED_EVENT[op.op];
    if (type) {
      const d = msg.detail;
      const detail: Record<string, string | number | boolean | null | string[]> = {
        opId: msg.opId,
        participantId: op.participantId,
        outcome: msg.outcome,
      };
      if (op.op === "shell.exec") {
        Object.assign(detail, {
          exitCode: d.exitCode ?? null,
          signal: d.signal ?? null,
          durationMs: d.durationMs ?? null,
          stdoutBytes: d.stdoutBytes ?? null,
          stderrBytes: d.stderrBytes ?? null,
          truncated: d.truncated ?? false,
        });
      } else if (op.op === "screen.view") {
        // No keys, positions or pixels: only how long, how many frames and who ended it.
        Object.assign(detail, { durationMs: d.durationMs ?? null, frames: d.frames ?? null, stoppedBy: d.stoppedBy ?? null });
      } else if (op.op === "input.control") {
        Object.assign(detail, { durationMs: d.durationMs ?? null });
      } else if (op.op === "file.push") {
        Object.assign(detail, { name: String(op.summary.name ?? ""), savedAs: d.savedAs ?? null, sha256: d.sha256 ?? null, bytes: d.bytes ?? null });
      } else {
        Object.assign(detail, { path: String(op.summary.path ?? ""), bytes: d.bytes ?? null });
      }
      if (d.errorCode) detail.errorCode = d.errorCode;
      await this.audit({
        type,
        sessionId,
        actor: this.endpointActor(rec),
        source: "endpoint",
        outcome: msg.outcome === "completed" ? "success" : msg.outcome === "declined_by_employee" ? "denied" : "failure",
        detail,
      });
    }
    return { ok: true };
  }

  // ------------------------------------------------------------------ sweep
  async sweep(): Promise<void> {
    const nowMs = this.now();
    this.opLimiter.sweep();
    this.sysinfoLimiter.sweep();
    for (const rec of [...this.store.all()]) {
      const s = rec.session;
      if (this.isLive(rec)) {
        for (const ir of this.expireInvitations(rec)) {
          await this.audit({
            type: "invitation_expired",
            sessionId: s.id,
            actor: { kind: "system" },
            detail: { invitationId: ir.inv.id, userId: ir.inv.invitedBy.id },
          });
        }
        if (s.status === "waiting_for_endpoint" && rec.codeExpiresAt <= nowMs) {
          await this.endSession(rec, "expired", "expired");
        } else if (s.status !== "waiting_for_endpoint" && Date.parse(s.expiresAt) <= nowMs) {
          await this.endSession(rec, "expired", "ended");
        } else if (s.status !== "waiting_for_endpoint" && nowMs - rec.lastActivityAt >= LIMITS.idleTimeoutMinutes * 60_000) {
          await this.endSession(rec, "timeout", "ended");
        } else if (rec.endpointDownSince !== undefined && nowMs - rec.endpointDownSince >= this.endpointGraceMs) {
          await this.endSession(rec, "endpoint", "ended");
        }
      } else if (rec.endedAtMs !== undefined && nowMs - rec.endedAtMs >= this.retentionMs) {
        this.store.delete(s.id);
      }
    }
    this.endedOrder = this.endedOrder.filter((id) => this.store.get(id) !== undefined);
    this.createLimiter.sweep();
  }

  /** Graceful shutdown: end every live session. */
  async shutdown(): Promise<void> {
    this.stopSweeper();
    for (const rec of [...this.store.all()]) {
      if (this.isLive(rec)) await this.endSession(rec, "server_shutdown", "ended");
    }
  }
}
