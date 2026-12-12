import { createPublicKey, randomBytes, verify as cryptoVerify } from "node:crypto";
import type { IncomingMessage, Server } from "node:http";
import type { Duplex } from "node:stream";
import { WebSocket, WebSocketServer } from "ws";
import {
  HELLO_PROOF_DOMAIN,
  LIMITS,
  extractFingerprint,
  parseClientToServer,
  parseJsonText,
  type ClientToServer,
  type ErrorCode,
  type IceCandidateInit,
  type ServerToClient,
} from "@t-assistance/protocol";
import type { Ctx } from "../ctx.js";
import { recordAuditBestEffort } from "../ctx.js";
import { TokenBucketLimiter } from "../ratelimit.js";
import type { ManagerEvent, SessionManager } from "../sessions/manager.js";

export const CLOSE = {
  badMessages: 4400,
  noHello: 4401,
  forbidden: 4403,
  heartbeat: 4408,
  duplicateEndpoint: 4409,
  sessionEnded: 4410,
  rateLimited: 4429,
} as const;

/** Timers may fire this much early by Date.now(); the grace check tolerates it. */
const TIMER_MARGIN_MS = 5;

export interface HubOptions {
  heartbeatMs?: number;
  helloTimeoutMs?: number;
  /** Tests only: loosen the per-participant limit on commit_request and offer (default: LIMITS.signalRound*). */
  roundIntervalMs?: number;
  roundBurst?: number;
}

interface Conn {
  id: string;
  ws: WebSocket;
  ip: string;
  origin?: string;
  nonce: string;
  role?: "technician" | "endpoint";
  sessionId?: string;
  participantId?: string;
  missedPongs: number;
  invalid: number;
  closed: boolean;
  queue: Promise<unknown>;
  helloTimer?: NodeJS.Timeout;
  /** ICE candidates relayed per peer pair and direction. */
  iceCounts: Map<string, number>;
}

function peerIp(req: IncomingMessage, trustProxy?: number): string {
  if (trustProxy) {
    const xff = String(req.headers["x-forwarded-for"] ?? "").split(",").map((s) => s.trim()).filter(Boolean);
    const hit = xff[xff.length - trustProxy];
    if (hit) return hit;
  }
  return req.socket.remoteAddress ?? "unknown";
}

/**
 * Signaling hub: authenticates sockets, gates and relays WebRTC offers, answers
 * and ICE candidates, authorises operations before the agent runs them, and
 * keeps the heartbeat. It never carries media or session content.
 */
export class SignalingHub {
  private readonly wss = new WebSocketServer({ noServer: true, maxPayload: LIMITS.wsMaxPayloadBytes });
  private readonly conns = new Set<Conn>();
  private readonly endpointConn = new Map<string, Conn>();
  private readonly techConns = new Map<string, Map<string, Conn>>();
  private readonly graceTimers = new Map<string, NodeJS.Timeout>();
  private readonly bucket = new TokenBucketLimiter(LIMITS.wsMessagesPerSecond, LIMITS.wsBurst);
  /** commit_request and offer start a security-check round at the employee's side; they are rationed per participant. */
  private readonly roundBucket: TokenBucketLimiter;
  private heartbeat: NodeJS.Timeout | undefined;
  private unsubscribe: (() => void) | undefined;
  private readonly onUpgrade: (req: IncomingMessage, socket: Duplex, head: Buffer) => void;
  private connSeq = 0;

  constructor(
    private readonly server: Server,
    private readonly ctx: Ctx,
    private readonly manager: SessionManager,
    private readonly opts: HubOptions = {},
  ) {
    this.roundBucket = new TokenBucketLimiter(1000 / (opts.roundIntervalMs ?? LIMITS.signalRoundIntervalMs), opts.roundBurst ?? LIMITS.signalRoundBurst);
    this.onUpgrade = (req, socket, head) => this.handleUpgrade(req, socket, head);
    server.on("upgrade", this.onUpgrade);
    this.unsubscribe = manager.subscribe((e) => this.onManagerEvent(e));
    this.heartbeat = setInterval(() => this.beat(), opts.heartbeatMs ?? LIMITS.heartbeatIntervalSeconds * 1000);
    this.heartbeat.unref();
  }

  close(): void {
    this.server.off("upgrade", this.onUpgrade);
    this.unsubscribe?.();
    if (this.heartbeat) clearInterval(this.heartbeat);
    for (const t of this.graceTimers.values()) clearTimeout(t);
    this.graceTimers.clear();
    for (const c of [...this.conns]) this.closeConn(c, CLOSE.sessionEnded, "server shutdown");
    this.wss.close();
  }

  // ------------------------------------------------------------- upgrade
  private handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void {
    let pathname = "";
    try {
      pathname = new URL(req.url ?? "/", "http://localhost").pathname;
    } catch {
      /* fallthrough */
    }
    if (pathname !== "/signal") {
      socket.destroy();
      return;
    }
    const origin = req.headers.origin;
    if (typeof origin === "string" && !this.ctx.config.allowedOrigins.includes(origin)) {
      socket.write("HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
      socket.destroy();
      return;
    }
    this.wss.handleUpgrade(req, socket, head, (ws) => this.onConnection(ws, req));
  }

  private onConnection(ws: WebSocket, req: IncomingMessage): void {
    const conn: Conn = {
      id: `c${++this.connSeq}`,
      ws,
      ip: peerIp(req, this.ctx.config.trustProxy),
      origin: typeof req.headers.origin === "string" ? req.headers.origin : undefined,
      nonce: randomBytes(32).toString("base64url"),
      missedPongs: 0,
      invalid: 0,
      closed: false,
      queue: Promise.resolve(),
      iceCounts: new Map(),
    };
    this.conns.add(conn);
    this.send(conn, { type: "challenge", nonce: conn.nonce });
    conn.helloTimer = setTimeout(() => {
      if (!conn.role) this.closeConn(conn, CLOSE.noHello, "hello timeout");
    }, this.opts.helloTimeoutMs ?? LIMITS.helloTimeoutSeconds * 1000);
    conn.helloTimer.unref();

    ws.on("message", (data, isBinary) => this.onRaw(conn, data, isBinary));
    ws.on("close", () => this.onClose(conn));
    ws.on("error", () => this.closeConn(conn, 1011, "error"));
  }

  // ------------------------------------------------------------- plumbing
  private send(conn: Conn, msg: ServerToClient): void {
    if (conn.ws.readyState === WebSocket.OPEN) conn.ws.send(JSON.stringify(msg));
  }
  private sendError(conn: Conn, code: ErrorCode, message: string): void {
    this.send(conn, { type: "error", code, message });
  }
  private closeConn(conn: Conn, code: number, reason: string): void {
    if (conn.helloTimer) clearTimeout(conn.helloTimer);
    if (conn.ws.readyState === WebSocket.OPEN || conn.ws.readyState === WebSocket.CONNECTING) {
      try {
        conn.ws.close(code, reason);
      } catch {
        conn.ws.terminate();
      }
    }
  }
  /** ICE past the per-pair cap is answered, and counts as an invalid message, so a flood ends in a close (4400). */
  private iceOverCap(conn: Conn): void {
    conn.invalid++;
    this.sendError(conn, "rate_limited", "Too many ICE candidates");
    if (conn.invalid >= LIMITS.wsInvalidMessagesBeforeClose) this.closeConn(conn, CLOSE.badMessages, "too many invalid messages");
  }

  private invalid(conn: Conn, message: string): void {
    conn.invalid++;
    this.sendError(conn, "bad_request", message);
    if (conn.invalid >= LIMITS.wsInvalidMessagesBeforeClose) this.closeConn(conn, CLOSE.badMessages, "too many invalid messages");
  }

  private onClose(conn: Conn): void {
    if (conn.closed) return;
    conn.closed = true;
    if (conn.helloTimer) clearTimeout(conn.helloTimer);
    this.conns.delete(conn);
    this.bucket.delete(conn.id);
    const sid = conn.sessionId;
    if (!sid) return;
    if (conn.role === "endpoint" && this.endpointConn.get(sid) === conn) {
      this.endpointConn.delete(sid);
      this.manager.endpointDisconnected(sid);
      const t = setTimeout(() => {
        this.graceTimers.delete(sid);
        void this.manager.endIfEndpointGone(sid, TIMER_MARGIN_MS);
      }, this.manager.endpointGraceMs);
      t.unref();
      this.graceTimers.set(sid, t);
    } else if (conn.role === "technician" && conn.participantId) {
      const m = this.techConns.get(sid);
      if (m?.get(conn.participantId) === conn) m.delete(conn.participantId);
    }
  }

  private beat(): void {
    for (const c of [...this.conns]) {
      if (c.missedPongs >= 2) {
        this.closeConn(c, CLOSE.heartbeat, "missed heartbeats");
        continue;
      }
      c.missedPongs++;
      this.send(c, { type: "ping" });
    }
  }

  // ------------------------------------------------------ manager -> sockets
  private sessionConns(sid: string): Conn[] {
    const out: Conn[] = [];
    const e = this.endpointConn.get(sid);
    if (e) out.push(e);
    for (const c of this.techConns.get(sid)?.values() ?? []) out.push(c);
    return out;
  }

  private onManagerEvent(e: ManagerEvent): void {
    switch (e.kind) {
      case "snapshot": {
        const session = this.manager.snapshot(e.sessionId);
        if (session) for (const c of this.sessionConns(e.sessionId)) this.send(c, { type: "session", session });
        return;
      }
      case "participant_request": {
        const ep = this.endpointConn.get(e.sessionId);
        if (ep) this.send(ep, { type: "participant_request", participant: e.participant, technician: e.technician, requested: e.requested });
        return;
      }
      case "consent_request": {
        const ep = this.endpointConn.get(e.sessionId);
        if (ep) this.send(ep, { type: "consent_request", participantId: e.participantId, requested: e.requested });
        return;
      }
      case "participant_gone": {
        const ep = this.endpointConn.get(e.sessionId);
        if (ep) this.send(ep, { type: "participant_gone", participantId: e.participantId, reason: e.reason });
        const m = this.techConns.get(e.sessionId);
        const tc = m?.get(e.participantId);
        if (tc) {
          m?.delete(e.participantId);
          this.send(tc, { type: "participant_gone", participantId: e.participantId, reason: e.reason });
          this.closeConn(tc, e.reason === "left" ? 1000 : CLOSE.forbidden, e.reason);
        }
        return;
      }
      case "ended": {
        const t = this.graceTimers.get(e.sessionId);
        if (t) clearTimeout(t);
        this.graceTimers.delete(e.sessionId);
        for (const c of this.sessionConns(e.sessionId)) {
          this.send(c, { type: "end", reason: e.reason });
          this.closeConn(c, CLOSE.sessionEnded, "session ended");
        }
        this.endpointConn.delete(e.sessionId);
        this.techConns.delete(e.sessionId);
        return;
      }
    }
  }

  // ------------------------------------------------------------- messages
  private onRaw(conn: Conn, data: unknown, isBinary: boolean): void {
    if (isBinary) {
      this.invalid(conn, "binary frames are not accepted");
      return;
    }
    const text = Buffer.isBuffer(data) ? data.toString("utf8") : String(data);
    const json = parseJsonText(text, LIMITS.wsMaxPayloadBytes);
    const parsed = json.ok ? parseClientToServer(json.value) : { ok: false as const, error: json.error };
    if (!parsed.ok) {
      if (!this.bucket.take(conn.id)) return this.closeConn(conn, CLOSE.rateLimited, "rate limited");
      this.invalid(conn, "invalid message");
      return;
    }
    const msg = parsed.value;
    // 50 msg/s per socket (burst 100); ICE candidates are exempt (they come in bursts).
    if (msg.type !== "ice" && !this.bucket.take(conn.id)) {
      this.closeConn(conn, CLOSE.rateLimited, "rate limited");
      return;
    }
    if (msg.type === "pong") {
      conn.missedPongs = 0;
      return;
    }
    // Handle in order, one at a time per socket.
    conn.queue = conn.queue
      .then(() => this.dispatch(conn, msg))
      .catch((err: unknown) => {
        this.ctx.logger.error("hub handler failed", { error: String(err) });
        this.sendError(conn, "internal", "Internal error");
      });
  }

  private async dispatch(conn: Conn, msg: ClientToServer): Promise<void> {
    if (conn.closed) return;
    if (!conn.role) {
      if (msg.type !== "hello") return this.invalid(conn, "hello required");
      return this.hello(conn, msg);
    }
    if (msg.type === "hello") return this.invalid(conn, "already authenticated");
    if (conn.role === "technician") return this.fromTechnician(conn, msg);
    return this.fromEndpoint(conn, msg);
  }

  // ----------------------------------------------------------------- hello
  private async authFailed(conn: Conn, as: string, reason: string, code: number, sessionId?: string): Promise<void> {
    await recordAuditBestEffort(this.ctx, {
      type: "ws_auth_failed",
      sessionId,
      actor: { kind: "anonymous", ip: conn.ip },
      outcome: "denied",
      detail: { as, reason, ip: conn.ip },
    });
    this.closeConn(conn, code, reason);
  }

  private async hello(conn: Conn, msg: Extract<ClientToServer, { type: "hello" }>): Promise<void> {
    const sid = msg.sessionId;
    const rec = this.manager.peek(sid);
    if (msg.as === "technician") {
      // Browsers always send Origin; a technician socket without one is refused.
      if (!conn.origin || !this.ctx.config.allowedOrigins.includes(conn.origin)) {
        return this.authFailed(conn, "technician", "origin", CLOSE.forbidden, sid);
      }
      const hit = this.ctx.tokens.consumeWsTicket(msg.ticket, sid);
      if (!hit) return this.authFailed(conn, "technician", "bad_ticket", CLOSE.noHello, sid);
      if (!rec) return this.authFailed(conn, "technician", "no_session", CLOSE.forbidden, sid);
      const status = rec.session.status;
      if (status === "ended" || status === "declined" || status === "expired") {
        return this.closeConn(conn, CLOSE.sessionEnded, "session ended");
      }
      const p = this.manager.participantOf(rec as never, hit.userId);
      if (!p || (p.state !== "active" && p.state !== "pending_employee")) {
        return this.authFailed(conn, "technician", "not_participant", CLOSE.forbidden, sid);
      }
      conn.role = "technician";
      conn.sessionId = sid;
      conn.participantId = p.id;
      conn.missedPongs = 0;
      if (conn.helloTimer) clearTimeout(conn.helloTimer);
      let m = this.techConns.get(sid);
      if (!m) this.techConns.set(sid, (m = new Map()));
      const old = m.get(p.id);
      m.set(p.id, conn);
      if (old && old !== conn) this.closeConn(old, CLOSE.duplicateEndpoint, "replaced by a newer connection");
      this.send(conn, { type: "welcome", you: { participantId: p.id }, session: this.manager.snapshot(sid)! });
      return;
    }

    // endpoint
    if (!rec) return this.authFailed(conn, "endpoint", "no_session", CLOSE.noHello, sid);
    const status = rec.session.status;
    if (status === "ended" || status === "declined" || status === "expired") {
      return this.closeConn(conn, CLOSE.sessionEnded, "session ended");
    }
    const tok = this.ctx.tokens.verifyEndpointToken(msg.token, sid);
    if (!tok) return this.authFailed(conn, "endpoint", "bad_token", CLOSE.noHello, sid);
    let ok = false;
    try {
      const key = createPublicKey({ key: tok.deviceKey as never, format: "jwk" });
      ok = cryptoVerify(
        "sha256",
        Buffer.from(HELLO_PROOF_DOMAIN + sid + "\n" + conn.nonce, "utf8"),
        { key, dsaEncoding: "ieee-p1363" },
        Buffer.from(msg.proof, "base64url"),
      );
    } catch {
      ok = false;
    }
    if (!ok) return this.authFailed(conn, "endpoint", "bad_proof", CLOSE.noHello, sid);
    const existing = this.endpointConn.get(sid);
    if (existing && !existing.closed && existing.ws.readyState === WebSocket.OPEN) {
      // Never close the old socket; refuse the new one.
      return this.closeConn(conn, CLOSE.duplicateEndpoint, "endpoint already connected");
    }
    conn.role = "endpoint";
    conn.sessionId = sid;
    conn.missedPongs = 0;
    if (conn.helloTimer) clearTimeout(conn.helloTimer);
    this.endpointConn.set(sid, conn);
    const t = this.graceTimers.get(sid);
    if (t) clearTimeout(t);
    this.graceTimers.delete(sid);
    this.manager.endpointConnected(sid);
    this.send(conn, { type: "welcome", you: { endpoint: true }, session: this.manager.snapshot(sid)! });
    for (const r of this.manager.pendingRequests(sid)) {
      this.send(conn, { type: "participant_request", participant: r.participant, technician: r.technician, requested: r.requested });
    }
  }

  // ------------------------------------------------------------ technician
  private async fromTechnician(conn: Conn, msg: ClientToServer): Promise<void> {
    const sid = conn.sessionId!;
    const rec = this.manager.peek(sid);
    const p = rec?.session.participants.find((x) => x.id === conn.participantId);
    switch (msg.type) {
      case "commit_request":
      case "offer":
      case "ice": {
        if (!rec || !p || rec.session.status !== "connected" || p.state !== "active" || p.consent.length === 0) {
          // Nothing is relayed before the employee has approved this participant.
          return this.sendError(conn, "forbidden", "Not approved by the employee yet");
        }
        const ep = this.endpointConn.get(sid);
        if (!ep) return this.sendError(conn, "conflict", "The employee's device is not connected");
        if ((msg.type === "commit_request" || msg.type === "offer") && !this.roundBucket.take(`${sid}:${p.id}:${msg.type}`)) {
          // Answered, not counted as invalid: a slow, honest client must not be disconnected for it.
          return this.sendError(conn, "rate_limited", "Too many connection attempts; wait a moment");
        }
        if (msg.type === "commit_request") {
          this.send(ep, { type: "commit_request", from: p.id });
          return;
        }
        if (msg.type === "offer") {
          if (!extractFingerprint(msg.sdp)) return this.invalid(conn, "offer needs exactly one sha-256 DTLS fingerprint");
          conn.iceCounts.clear();
          this.send(ep, { type: "offer", from: p.id, sdp: msg.sdp });
          return;
        }
        if (msg.to !== "endpoint") return this.invalid(conn, "ice must be addressed to endpoint");
        if (!this.countIce(conn, "up")) return this.iceOverCap(conn);
        this.send(ep, { type: "ice", from: p.id, candidate: msg.candidate as IceCandidateInit });
        return;
      }
      default:
        // consent, answer, sas_result, op_*, end: endpoint only.
        return this.invalid(conn, `${msg.type} is not allowed from a technician`);
    }
  }

  private countIce(conn: Conn, dir: string): boolean {
    const n = (conn.iceCounts.get(dir) ?? 0) + 1;
    conn.iceCounts.set(dir, n);
    return n <= LIMITS.iceCandidatesPerPair;
  }

  // -------------------------------------------------------------- endpoint
  private async fromEndpoint(conn: Conn, msg: ClientToServer): Promise<void> {
    const sid = conn.sessionId!;
    const rec = this.manager.peek(sid);
    switch (msg.type) {
      case "commit":
      case "answer":
      case "ice": {
        const p = rec?.session.participants.find((x) => x.id === msg.to);
        const tc = this.techConns.get(sid)?.get(msg.to);
        if (!rec || !p || p.state !== "active" || !tc) return this.sendError(conn, "forbidden", "No such active participant");
        if (msg.type === "commit") {
          this.send(tc, { type: "commit", from: "endpoint", commitment: msg.commitment });
          return;
        }
        if (msg.type === "answer") {
          conn.iceCounts.delete(`down:${p.id}`);
          this.send(tc, { type: "answer", from: "endpoint", sdp: msg.sdp, nonce: msg.nonce });
          return;
        }
        if (!this.countIce(conn, `down:${p.id}`)) return this.iceOverCap(conn);
        this.send(tc, { type: "ice", from: "endpoint", candidate: msg.candidate as IceCandidateInit });
        return;
      }
      case "offer":
        return this.invalid(conn, "offer is not allowed from an endpoint");
      case "consent": {
        const r = await this.manager.applyConsent(sid, msg);
        if (!r.ok) this.sendError(conn, r.code, r.message);
        return;
      }
      case "sas_result": {
        if (!(await this.manager.setSas(sid, msg.participantId, msg.matched))) this.sendError(conn, "bad_request", "Unknown participant");
        return;
      }
      case "sas_reset": {
        if (!this.manager.resetSas(sid, msg.participantId)) this.sendError(conn, "bad_request", "Unknown participant");
        return;
      }
      case "op_authorize": {
        const r = await this.manager.authorizeOp(sid, msg);
        // Replied only after the audit append (inside authorizeOp) has completed.
        this.send(conn, { type: "op_authorized", opId: msg.opId, ok: r.ok, ...(r.reason ? { reason: r.reason } : {}) });
        return;
      }
      case "op_result": {
        const r = await this.manager.recordOpResult(sid, msg);
        if (!r.ok) this.sendError(conn, r.code, r.message);
        return;
      }
      case "end":
        await this.manager.endByEndpoint(sid);
        return;
      default:
        return this.invalid(conn, `${msg.type} is not allowed from an endpoint`);
    }
  }
}
