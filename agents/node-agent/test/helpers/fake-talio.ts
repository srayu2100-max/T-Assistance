// A fake of the talio-tassist function's device side, built from the protocol schemas (design D4, 3.5, 4.1). The real Talio code is not importable
// from this repository, so this fake follows its documented behaviour: signed device requests with a 32-wide counter window, enrolment with proof of
// possession, a mailbox per computer, the doorbell, and for an unattended session the owner participant that is active with an empty consent.
// The test plays the technician through `techSend` / `techInbox` and the console through the verification helpers in the protocol package.
import { createHash, createPublicKey, randomUUID, verify as cryptoVerify } from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { deviceEnrolMessage, deviceProofMessage, DEVICE_PROOF_DOMAIN, type Capability, type DevicePolicy } from "@t-assistance/protocol";

const sha256Hex = (s: string): string => createHash("sha256").update(s).digest("hex");
export const b64u = (s: string): string => Buffer.from(s).toString("base64url");

export interface Audit {
  type: string;
  sessionId?: string;
  detail?: Record<string, unknown>;
}
interface Participant {
  id: string;
  technician: { id: string; displayName: string; teams: string[]; roles: string[] };
  isOwner: true;
  ceiling: Capability[];
  consent: Capability[];
  state: "active" | "left" | "removed" | "rejected" | "pending_employee";
  sasConfirmed: boolean;
  joinedAt: string;
}
export interface FakeSession {
  id: string;
  assetId: string;
  status: "waiting_for_endpoint" | "waiting_for_consent" | "connected" | "ended" | "declined" | "expired";
  participant: Participant;
  requested: Capability[];
  token?: string;
  endpointCtrs: Set<number>;
  endpointMsgs: Array<{ id: number; msg: unknown }>;
  techMsgs: unknown[];
  endBy?: string;
  commits: Array<{ commitment: string; deviceSig?: string }>;
  sasResults: Array<{ matched: boolean; via?: string }>;
  consents: Array<Capability[] | null>;
  ops: Array<Record<string, unknown>>;
  /** `attended`: made by a queue Accept (Get help), as `queues.accept` does: the owner waits for the person's consent and no device key step follows. */
  kind: "attended" | "unattended";
  queueItemId: string | null;
}
export interface HelpItem {
  id: string;
  problem: string;
  user: string | null;
  state: "waiting" | "accepted" | "declined" | "cancelled" | "expired";
  sessionId?: string;
}
interface Device {
  assetId: string;
  jwk: { kty: string; crv: string; x: string; y: string };
  key: ReturnType<typeof createPublicKey>;
  tenant: string;
  state: "pending" | "active" | "disabled" | "removed";
  doorbell: string;
  connection: "always" | "standby";
  policy: DevicePolicy | null;
  ctrs: Set<number>;
  maxCtr: number;
  mail: Array<{ id: number; msg: unknown }>;
  mailSeq: number;
  heartbeats: Array<Record<string, unknown>>;
  help: HelpItem[];
  /** Heartbeats are answered 429 (retryAfter 60) when the previous one is younger than this many ms; 0 switches the limit off. */
  lastHeartbeatAt: number;
}

export interface FakeTalioOptions {
  tenant?: string;
  /** Called with the doorbell name whenever mail is put in a computer's mailbox (the `ta.device_mail` trigger). */
  ring?: (doorbell: string) => void;
}

export class FakeTalio {
  readonly tenant: string;
  readonly tokens = new Map<string, { used: boolean }>();
  readonly devices = new Map<string, Device>();
  readonly sessions = new Map<string, FakeSession>();
  readonly audit: Audit[] = [];
  readonly calls: Array<{ action: string; status: number }> = [];
  ring: (doorbell: string) => void;
  private server?: http.Server;
  base = "";

  constructor(o: FakeTalioOptions = {}) {
    this.tenant = o.tenant ?? "AAAAAAAAAAAAAAAA";
    this.ring = o.ring ?? (() => undefined);
  }

  async start(): Promise<void> {
    this.server = http.createServer((req, res) => void this.onRequest(req, res));
    await new Promise<void>((r) => this.server!.listen(0, "127.0.0.1", () => r()));
    this.base = `http://127.0.0.1:${(this.server!.address() as AddressInfo).port}/functions/v1/talio-tassist`;
  }
  async stop(): Promise<void> {
    this.server?.closeAllConnections?.();
    await new Promise<void>((r) => (this.server ? this.server.close(() => r()) : r()));
  }

  // ------------------------------------------------------------------ test controls
  newToken(): string {
    const t = Buffer.from(randomUUID() + randomUUID()).toString("base64url").slice(0, 43);
    this.tokens.set(t, { used: false });
    return t;
  }
  deviceByIndex(i = 0): Device {
    return [...this.devices.values()][i]!;
  }
  approve(assetId: string, policy: DevicePolicy, connection: "always" | "standby" = "always"): void {
    const d = this.devices.get(assetId)!;
    d.state = "active";
    d.policy = policy;
    d.connection = connection;
    this.mail(d, { type: "policy", policy });
  }
  setPolicy(assetId: string, policy: DevicePolicy): void {
    const d = this.devices.get(assetId)!;
    d.policy = policy;
    this.mail(d, { type: "policy", policy });
  }
  remove(assetId: string): void {
    this.devices.get(assetId)!.state = "removed";
  }
  /** The console disables a computer: every call it makes is answered 401, as the real server does (it cannot tell this from a revoked key). */
  disable(assetId: string): void {
    this.devices.get(assetId)!.state = "disabled";
  }
  enable(assetId: string): void {
    this.devices.get(assetId)!.state = "active";
    this.mail(this.devices.get(assetId)!, { type: "policy", policy: this.devices.get(assetId)!.policy });
  }
  /** Heartbeat limit: 1 a minute, as `windowTake("hb:"...)`. Off by default so existing tests keep their pace; the rate-limit tests switch it on. */
  heartbeatLimitMs = 0;
  /**
   * A technician presses Accept on a waiting Get-help item (talio core/queues.ts `accept`): the item becomes accepted, an ATTENDED session is made for the
   * computer (owner `pending_employee`, requested = view + chat clipped by the ceiling) and a `jump` mail carries `queueItemId`.
   */
  queueAccept(itemId: string, o: { roles?: string[]; name?: string } = {}): FakeSession {
    for (const d of this.devices.values()) {
      const it = d.help.find((h) => h.id === itemId);
      if (!it) continue;
      if (it.state !== "waiting") throw new Error("conflict: already taken");
      const requested: Capability[] = ["view", "chat"];
      const participant: Participant = {
        id: randomUUID(),
        technician: { id: "talio:anna", displayName: o.name ?? "Anna Technician", teams: ["it"], roles: o.roles ?? ["technician"] },
        isOwner: true,
        ceiling: requested,
        consent: [],
        state: "pending_employee",
        sasConfirmed: false,
        joinedAt: new Date().toISOString(),
      };
      const s: FakeSession = { id: randomUUID(), assetId: d.assetId, status: "waiting_for_endpoint", participant, requested, endpointCtrs: new Set(), endpointMsgs: [], techMsgs: [], commits: [], sasResults: [], consents: [], ops: [], kind: "attended", queueItemId: itemId };
      this.sessions.set(s.id, s);
      it.state = "accepted";
      it.sessionId = s.id;
      this.audit.push({ type: "queue_accepted", sessionId: s.id, detail: { itemId } });
      this.mail(d, { type: "jump", sessionId: s.id, participant, technician: { displayName: participant.technician.displayName, teams: ["it"], account: "anna", company: "Hotel One" }, requested, reason: null, queueItemId: itemId });
      return s;
    }
    throw new Error("no such help item");
  }
  queueDecline(itemId: string): void {
    for (const d of this.devices.values()) {
      const it = d.help.find((h) => h.id === itemId);
      if (it && it.state === "waiting") {
        it.state = "declined";
        this.mail(d, { type: "help_update", itemId, state: "declined" });
      }
    }
  }
  /** A technician presses Jump. Returns the session. */
  jump(assetId: string, o: { requested: Capability[]; roles?: string[]; reason?: string | null; name?: string } = { requested: ["sysinfo"] }): FakeSession {
    const d = this.devices.get(assetId)!;
    const now = new Date().toISOString();
    const participant: Participant = {
      id: randomUUID(),
      technician: { id: "talio:anna", displayName: o.name ?? "Anna Technician", teams: ["it"], roles: o.roles ?? ["technician"] },
      isOwner: true,
      ceiling: o.requested,
      consent: [],
      state: "active",
      sasConfirmed: false,
      joinedAt: now,
    };
    const s: FakeSession = { id: randomUUID(), assetId, status: "waiting_for_endpoint", participant, requested: o.requested, endpointCtrs: new Set(), endpointMsgs: [], techMsgs: [], commits: [], sasResults: [], consents: [], ops: [], kind: "unattended", queueItemId: null };
    this.sessions.set(s.id, s);
    this.mail(d, { type: "jump", sessionId: s.id, participant, technician: { displayName: participant.technician.displayName, teams: ["it"], account: "anna", company: "Hotel One" }, requested: o.requested, reason: o.reason ?? null, queueItemId: null });
    return s;
  }
  /** Technician side: what the console would send to the endpoint (offer, commit_request, ice). */
  techSend(s: FakeSession, m: { type: "offer"; sdp: string } | { type: "commit_request" } | { type: "ice"; candidate: unknown }): void {
    const { to: _to, ...rest } = m as typeof m & { to?: string };
    this.pushEndpoint(s, { ...rest, from: s.participant.id });
  }
  /** Technician side: take (and clear) what the endpoint sent to the console. */
  techInbox(s: FakeSession): any[] {
    return s.techMsgs.splice(0);
  }
  auditTypes(): string[] {
    return this.audit.map((a) => a.type);
  }

  // ------------------------------------------------------------------ internals
  private mail(d: Device, msg: unknown): void {
    d.mail.push({ id: ++d.mailSeq, msg });
    this.ring(d.doorbell);
  }
  private snapshot(s: FakeSession): unknown {
    const now = Date.now();
    return {
      type: "session",
      session: {
        id: s.id,
        status: s.status,
        ownerParticipantId: s.participant.id,
        participants: [s.participant],
        endpoint: s.kind === "attended" ? { kind: "agent", platform: "windows", mode: "attended" } : { kind: "agent", platform: "windows", mode: "unattended", runsAs: "system" },
        requested: s.requested,
        createdAt: new Date(now - 1000).toISOString(),
        expiresAt: new Date(now + 3_600_000).toISOString(),
        kind: s.kind,
        assetId: s.assetId,
      },
    };
  }
  private pushEndpoint(s: FakeSession, msg: unknown): void {
    s.endpointMsgs.push({ id: s.endpointMsgs.length + 1, msg });
  }
  private endSession(s: FakeSession, status: "ended" | "declined", reason: string): void {
    s.status = status;
    this.pushEndpoint(s, { type: "end", reason });
  }

  private async onRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const raw = Buffer.concat(chunks).toString("utf8");
    const action = (req.url ?? "").split("/").pop() ?? "";
    const reply = (status: number, body: unknown): void => {
      this.calls.push({ action, status });
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    let body: any = {};
    try {
      body = raw ? JSON.parse(raw) : {};
    } catch {
      return reply(400, { message: "bad json" });
    }
    const h = (n: string): string => String(req.headers[n] ?? "");
    try {
      if (action === "device.enrol") return reply(...this.enrol(body));
      if (action.startsWith("device.")) {
        const d = this.devices.get(h("x-ta-asset"));
        if (!d || d.state === "removed" || d.state === "disabled" || !this.checkProof(d, action, d.assetId, h("x-ta-counter"), h("x-ta-proof"), raw, DEVICE_PROOF_DOMAIN, d.ctrs)) return reply(401, { message: "unauthorized" });
        return reply(...(await this.deviceAction(d, action, body)));
      }
      if (action.startsWith("endpoint.")) {
        const s = this.sessions.get(h("x-ta-session"));
        const d = s ? this.devices.get(s.assetId) : undefined;
        if (!s || !d || s.token === undefined || h("authorization") !== `Bearer ${s.token}` || !this.checkProof(d, action, s.id, h("x-ta-counter"), h("x-ta-proof"), raw, "tassist-http-v2\n", s.endpointCtrs)) return reply(401, { message: "unauthorized" });
        return reply(...(await this.endpointAction(s, action, body)));
      }
      return reply(404, {});
    } catch (e) {
      return reply(500, { message: String(e) });
    }
  }

  private checkProof(d: Device, action: string, subject: string, ctrText: string, proof: string, raw: string, domain: string, window: Set<number>): boolean {
    const ctr = Number(ctrText);
    if (!Number.isInteger(ctr) || ctr < 1 || window.has(ctr)) return false;
    const max = Math.max(0, ...window);
    if (ctr <= max - 32) return false;
    const msg = `${domain}${action}\n${subject}\n${ctr}\n${sha256Hex(raw)}`;
    const sig = Buffer.from(proof, "base64url");
    if (sig.length !== 64 || !cryptoVerify("sha256", Buffer.from(msg), { key: d.key, dsaEncoding: "ieee-p1363" }, sig)) return false;
    window.add(ctr);
    return true;
  }

  private enrol(b: any): [number, unknown] {
    const t = this.tokens.get(b.token);
    // One generic answer for every failure (an unknown, used or foreign token reveals nothing).
    const no: [number, unknown] = [404, { message: "not found" }];
    if (!t || t.used || b.tenant !== this.tenant) return no;
    const key = createPublicKey({ key: { kty: "EC", crv: "P-256", x: b.deviceKey.x, y: b.deviceKey.y }, format: "jwk" });
    const msg = deviceEnrolMessage(b.tenant, sha256Hex(b.token));
    if (!cryptoVerify("sha256", Buffer.from(msg), { key, dsaEncoding: "ieee-p1363" }, Buffer.from(b.proof, "base64url"))) return no;
    t.used = true;
    const assetId = randomUUID();
    this.devices.set(assetId, { assetId, jwk: b.deviceKey, key, tenant: b.tenant, state: "pending", doorbell: randomBase32(26), connection: "always", policy: null, ctrs: new Set(), maxCtr: 0, mail: [], mailSeq: 0, heartbeats: [], help: [], lastHeartbeatAt: 0 });
    this.audit.push({ type: "device_enrolled", detail: { assetId } });
    return [200, { assetId, state: "pending" }];
  }

  private stateOf(d: Device): unknown {
    return { state: d.state, doorbell: d.state === "active" ? d.doorbell : null, connection: d.connection, policy: d.state === "active" ? d.policy : null };
  }

  private async deviceAction(d: Device, action: string, b: any): Promise<[number, unknown]> {
    switch (action) {
      case "device.state":
        return [200, this.stateOf(d)];
      case "device.heartbeat": {
        const now = Date.now();
        if (this.heartbeatLimitMs > 0 && d.lastHeartbeatAt > 0 && now - d.lastHeartbeatAt < this.heartbeatLimitMs) return [429, { message: "One heartbeat a minute is enough", retryAfterSeconds: 60 }];
        d.lastHeartbeatAt = now;
        d.heartbeats.push(b);
        return [200, this.stateOf(d)];
      }
      case "device.poll": {
        if (d.state !== "active") return [200, { msgs: [], next: b.after ?? 0 }];
        const rows = d.mail.filter((m) => m.id > (b.after ?? 0)).slice(0, 50);
        // A Jump whose session is no longer waiting for the computer is not delivered (no stale prompt), as the real poll does.
        const msgs = rows.filter((m) => {
          const j = m.msg as { type?: string; sessionId?: string };
          return j.type !== "jump" || this.sessions.get(String(j.sessionId))?.status === "waiting_for_endpoint";
        });
        return [200, { msgs, next: rows.length ? rows[rows.length - 1]!.id : (b.after ?? 0) }];
      }
      case "device.help": {
        if (d.state !== "active") return [403, { message: "This computer is waiting for approval" }];
        const itemId = randomUUID();
        d.help.push({ id: itemId, problem: b.problem, user: b.user ?? null, state: "waiting" });
        this.audit.push({ type: "help_requested", detail: { length: String(b.problem).length } });
        return [200, { itemId }];
      }
      case "device.help-cancel": {
        if (d.state !== "active") return [403, { message: "This computer is waiting for approval" }];
        const it = d.help.find((h) => h.id === b.itemId);
        if (!it || it.state !== "waiting") return [404, { message: "Request not found" }];
        it.state = "cancelled";
        return [200, { ok: true }];
      }
      case "device.session-accept": {
        const s = this.sessions.get(b.sessionId);
        if (!s || s.assetId !== d.assetId || s.status !== "waiting_for_endpoint") return [409, { message: "not waiting" }];
        s.status = "waiting_for_consent";
        s.token = Buffer.from(randomUUID() + randomUUID()).toString("base64url");
        this.pushEndpoint(s, this.snapshot(s));
        if (s.kind === "attended") {
          // deviceAccept (attended): the owner waits for the person; the endpoint is sent `participant_request`. No device-key step follows.
          this.pushEndpoint(s, { type: "participant_request", participant: s.participant, technician: { displayName: s.participant.technician.displayName, teams: ["it"], account: "anna", company: "Hotel One" }, requested: s.requested });
          this.audit.push({ type: "attended_session_accepted", sessionId: s.id });
        } else this.audit.push({ type: "unattended_session_accepted", sessionId: s.id });
        return [200, { sessionId: s.id, protocol: 3, pollUrl: `${this.base}/endpoint.poll`, endpointToken: s.token }];
      }
      case "device.session-refuse": {
        const s = this.sessions.get(b.sessionId);
        if (!s || s.assetId !== d.assetId || s.status === "ended" || s.status === "declined") return [409, { message: "not open" }];
        s.status = "declined";
        this.audit.push({ type: "unattended_session_refused", sessionId: s.id, detail: { reason: b.reason } });
        this.pushEndpoint(s, { type: "end", reason: "declined" });
        return [200, { ok: true }];
      }
      default:
        return [404, {}];
    }
  }

  private async endpointAction(s: FakeSession, action: string, b: any): Promise<[number, unknown]> {
    if (action === "endpoint.ice-servers") return [200, { iceServers: [], expiresAt: new Date(Date.now() + 600_000).toISOString() }];
    if (action === "endpoint.poll") {
      const after = Number(b.after ?? 0);
      const end = Date.now() + 400;
      while (Date.now() < end && !s.endpointMsgs.some((m) => m.id > after) && s.status !== "ended" && s.status !== "declined") await new Promise((r) => setTimeout(r, 15));
      const msgs = s.endpointMsgs.filter((m) => m.id > after).slice(0, 50);
      const next = msgs.length ? msgs[msgs.length - 1]!.id : after;
      return [200, { msgs, next, live: !((s.status === "ended" || s.status === "declined") && next >= s.endpointMsgs.length) }];
    }
    if (action === "endpoint.send") {
      const results: unknown[] = [];
      for (const m of b.msgs as any[]) results.push(this.fromEndpoint(s, m));
      return [200, { results }];
    }
    return [404, {}];
  }

  private fromEndpoint(s: FakeSession, m: any): unknown {
    const p = s.participant;
    switch (m.type) {
      case "consent":
        s.consents.push(m.granted);
        if (m.granted === null) {
          this.endSession(s, "declined", "declined");
          return { ok: true };
        }
        p.consent = m.granted;
        p.state = "active";
        s.status = "connected";
        this.pushEndpoint(s, this.snapshot(s));
        return { ok: true };
      case "commit":
        s.commits.push({ commitment: m.commitment, ...(m.deviceSig ? { deviceSig: m.deviceSig } : {}) });
        s.techMsgs.push({ type: "commit", from: "endpoint", commitment: m.commitment, ...(m.deviceSig ? { deviceSig: m.deviceSig } : {}) });
        return { ok: true };
      case "answer":
        s.techMsgs.push({ type: "answer", from: "endpoint", sdp: m.sdp, nonce: m.nonce });
        return { ok: true };
      case "ice":
        s.techMsgs.push({ type: "ice", from: "endpoint", candidate: m.candidate });
        return { ok: true };
      case "sas_result":
        s.sasResults.push({ matched: m.matched, ...(m.via ? { via: m.via } : {}) });
        if (m.matched) p.sasConfirmed = true;
        this.pushEndpoint(s, this.snapshot(s));
        return { ok: true };
      case "op_authorize": {
        s.ops.push(m);
        const ok = p.sasConfirmed && p.consent.includes(m.capability) && (!m.elevated || p.consent.includes("elevated"));
        return { ok: true, result: { type: "op_authorized", opId: m.opId, ok, ...(ok ? {} : { reason: "forbidden" }) } };
      }
      case "op_result":
        return { ok: true };
      case "end":
        s.endBy = m.by ?? "endpoint";
        if (m.by === "person") this.audit.push({ type: "ended_by_person", sessionId: s.id });
        s.status = "ended";
        return { ok: true };
      default:
        return { ok: true };
    }
  }
}

function randomBase32(n: number): string {
  const a = "abcdefghijklmnopqrstuvwxyz234567";
  let o = "";
  for (let i = 0; i < n; i++) o += a[Math.floor(Math.random() * 32)];
  return o;
}
