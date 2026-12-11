import { webcrypto } from "node:crypto";
import type { AddressInfo } from "node:net";
import request from "supertest";
import WebSocket from "ws";
import type { Capability, EndpointInfo } from "@t-assistance/protocol";
import { loadConfig } from "../../src/config.js";
import { createApp, type AppDeps } from "../../src/app.js";
import { MemoryAuditLog } from "../../src/audit/log.js";
import { silentLogger } from "../../src/http.js";
import { ORIGIN, devConfig, type TestApp } from "./env.js";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type Msg = Record<string, any>;

export class WsClient {
  readonly messages: Msg[] = [];
  closed?: { code: number; reason: string };
  nonce = "";
  private waiters: Array<{ pred: (m: Msg) => boolean; resolve: (m: Msg) => void; from: number }> = [];
  private closeWaiters: Array<(c: { code: number; reason: string }) => void> = [];

  private constructor(readonly ws: WebSocket) {
    ws.on("message", (d) => {
      const m = JSON.parse(String(d)) as Msg;
      if (m.type === "challenge") this.nonce = m.nonce;
      this.messages.push(m);
      this.waiters = this.waiters.filter((w) => {
        if (w.pred(m)) {
          w.resolve(m);
          return false;
        }
        return true;
      });
    });
    ws.on("close", (code, reason) => {
      this.closed = { code, reason: String(reason) };
      for (const w of this.closeWaiters) w(this.closed);
    });
    ws.on("error", () => undefined);
  }

  static async connect(url: string, origin?: string): Promise<WsClient> {
    const ws = new WebSocket(url, origin ? { origin } : {});
    const c = new WsClient(ws);
    await new Promise<void>((resolve, reject) => {
      ws.once("open", () => resolve());
      ws.once("error", reject);
      ws.once("unexpected-response", (_req, res) => reject(new Error(`HTTP ${res.statusCode}`)));
    });
    await c.waitFor((m) => m.type === "challenge");
    return c;
  }

  send(obj: unknown): void {
    this.ws.send(JSON.stringify(obj));
  }
  sendRaw(data: string): void {
    this.ws.send(data);
  }

  /** Resolves with the first message (already received or future) matching. */
  waitFor(pred: ((m: Msg) => boolean) | string, timeoutMs = 3000, includePast = true): Promise<Msg> {
    const p = typeof pred === "string" ? (m: Msg) => m.type === pred : pred;
    if (includePast) {
      const hit = this.messages.find(p);
      if (hit) return Promise.resolve(hit);
    }
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error(`timeout waiting for message; got ${this.messages.map((m) => m.type).join(",")}`)), timeoutMs);
      this.waiters.push({ pred: p, resolve: (m) => (clearTimeout(t), resolve(m)), from: this.messages.length });
    });
  }
  /** Wait for a message that arrives after this call. */
  next(pred: ((m: Msg) => boolean) | string, timeoutMs = 3000): Promise<Msg> {
    return this.waitFor(pred, timeoutMs, false);
  }
  of(type: string): Msg[] {
    return this.messages.filter((m) => m.type === type);
  }
  waitClose(timeoutMs = 3000): Promise<{ code: number; reason: string }> {
    if (this.closed) return Promise.resolve(this.closed);
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error("timeout waiting for close")), timeoutMs);
      this.closeWaiters.push((c) => (clearTimeout(t), resolve(c)));
    });
  }
  /** Give the event loop time, then assert nothing matching arrived. */
  async quiet(pred: ((m: Msg) => boolean) | string, ms = 150): Promise<boolean> {
    const p = typeof pred === "string" ? (m: Msg) => m.type === pred : pred;
    const before = this.messages.length;
    await new Promise((r) => setTimeout(r, ms));
    return !this.messages.slice(before).some(p);
  }
  close(): void {
    this.ws.close();
  }
}

export interface World {
  h: TestApp;
  base: string;
  wsUrl: string;
  clock: { t: number };
  close(): Promise<void>;
}

export async function startWorld(opts: { env?: Record<string, string>; deps?: Partial<AppDeps>; fixedClock?: boolean } = {}): Promise<World> {
  const clock = { t: Date.now() };
  const config = opts.env ? devConfig(opts.env) : devConfig();
  const audit = new MemoryAuditLog();
  const h = createApp({
    config,
    audit,
    logger: silentLogger,
    quietDevBanner: true,
    noSweeper: true,
    ...(opts.fixedClock ? { now: () => clock.t } : {}),
    ...opts.deps,
  });
  const tested = Object.assign(h, { audit }) as TestApp;
  await new Promise<void>((resolve) => h.server.listen(0, "127.0.0.1", () => resolve()));
  const port = (h.server.address() as AddressInfo).port;
  return {
    h: tested,
    base: `http://127.0.0.1:${port}`,
    wsUrl: `ws://127.0.0.1:${port}/signal`,
    clock,
    close: () => h.close(),
  };
}

export { loadConfig };

export class TestTech {
  readonly agent: ReturnType<typeof request.agent>;
  user!: { id: string; displayName: string; roles: string[] };
  constructor(readonly w: World, readonly name: string) {
    this.agent = request.agent(w.h.server);
  }
  static async login(w: World, name: string): Promise<TestTech> {
    const t = new TestTech(w, name);
    const r = await t.agent.post("/auth/dev-login").set("Origin", ORIGIN).send({ userId: name });
    if (r.status !== 200) throw new Error(`dev login failed: ${r.status} ${JSON.stringify(r.body)}`);
    t.user = r.body.user;
    return t;
  }
  post(path: string, body?: unknown) {
    return this.agent.post(path).set("Origin", ORIGIN).send(body ?? {});
  }
  del(path: string) {
    return this.agent.delete(path).set("Origin", ORIGIN);
  }
  get(path: string) {
    return this.agent.get(path);
  }
  async createSession(requested: Capability[]): Promise<{ sessionId: string; code: string; participantId: string }> {
    const r = await this.post("/sessions", { requested });
    if (r.status !== 201) throw new Error(`create failed ${r.status} ${JSON.stringify(r.body)}`);
    return { sessionId: r.body.session.id, code: r.body.code, participantId: r.body.session.ownerParticipantId };
  }
  async ticket(sessionId: string): Promise<string> {
    const r = await this.post("/auth/ws-ticket", { sessionId });
    if (r.status !== 200) throw new Error(`ticket failed ${r.status} ${JSON.stringify(r.body)}`);
    return r.body.ticket;
  }
  async connect(sessionId: string, opts: { origin?: string | null } = {}): Promise<WsClient> {
    const ticket = await this.ticket(sessionId);
    const c = await WsClient.connect(this.w.wsUrl, opts.origin === null ? undefined : (opts.origin ?? ORIGIN));
    c.send({ type: "hello", as: "technician", sessionId, ticket });
    return c;
  }
  /** Connect and wait for the welcome. */
  async connectOk(sessionId: string): Promise<WsClient> {
    const c = await this.connect(sessionId);
    await c.waitFor("welcome");
    return c;
  }
}

export class TestEndpoint {
  keys!: CryptoKeyPair;
  jwk!: { kty: string; crv: string; x: string; y: string };
  sessionId = "";
  token = "";
  ws?: WsClient;
  joinResponse: Msg = {};

  constructor(readonly w: World, readonly info: EndpointInfo = { kind: "agent", platform: "linux", hostname: "pc-01", osUser: "erika" }) {}

  async genKey(): Promise<void> {
    this.keys = (await webcrypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"])) as CryptoKeyPair;
    const j = (await webcrypto.subtle.exportKey("jwk", this.keys.publicKey)) as Msg;
    this.jwk = { kty: j.kty, crv: j.crv, x: j.x, y: j.y };
  }

  async rawJoin(code: string, headers: Record<string, string> = {}) {
    if (!this.keys) await this.genKey();
    const r = request(this.w.h.server).post("/sessions/join");
    for (const [k, v] of Object.entries(headers)) r.set(k, v);
    return r.send({ code, endpoint: this.info, deviceKey: this.jwk });
  }

  async join(code: string): Promise<Msg> {
    const r = await this.rawJoin(code);
    if (r.status !== 200) throw new Error(`join failed ${r.status} ${JSON.stringify(r.body)}`);
    this.sessionId = r.body.sessionId;
    this.token = r.body.endpointToken;
    this.joinResponse = r.body;
    return r.body;
  }

  async proof(nonce: string, sessionId = this.sessionId): Promise<string> {
    const data = new TextEncoder().encode("tassist-hello-v1\n" + sessionId + "\n" + nonce);
    const sig = await webcrypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, this.keys.privateKey, data);
    return Buffer.from(sig).toString("base64url");
  }

  async connect(): Promise<WsClient> {
    const c = await WsClient.connect(this.w.wsUrl);
    c.send({ type: "hello", as: "endpoint", sessionId: this.sessionId, token: this.token, proof: await this.proof(c.nonce) });
    this.ws = c;
    return c;
  }
  async connectOk(): Promise<WsClient> {
    const c = await this.connect();
    await c.waitFor("welcome");
    return c;
  }
}

/** Create a session as `name`, join it with an endpoint, connect both sockets, and consent. */
export async function connectedSession(
  w: World,
  techName: string,
  requested: Capability[],
  consent: Capability[],
  opts: { sas?: boolean; endpointInfo?: EndpointInfo } = {},
) {
  const tech = await TestTech.login(w, techName);
  const s = await tech.createSession(requested);
  const ep = new TestEndpoint(w, opts.endpointInfo);
  await ep.join(s.code);
  const epWs = await ep.connectOk();
  await epWs.waitFor("participant_request");
  epWs.send({ type: "consent", participantId: s.participantId, granted: consent });
  const techWs = await tech.connectOk(s.sessionId);
  await techWs.waitFor((m) => m.type === "session" && m.session.status === "connected");
  if (opts.sas !== false) {
    epWs.send({ type: "sas_result", participantId: s.participantId, matched: true });
    await techWs.waitFor((m) => m.type === "session" && m.session.participants.some((p: Msg) => p.sasConfirmed));
  }
  return { tech, ep, epWs, techWs, ...s };
}
