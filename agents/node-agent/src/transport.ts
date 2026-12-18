// SignalTransport (Talio integration T1): how the agent reaches the support server. `ws` is the T-Assistance session service (a
// WebSocket per session, as before); `talio` is the talio-tassist Supabase function (HTTP long-poll, every request proven with the
// device key, docs/t-assistance-integration.md D4). Message types and the session logic do not change.
import { webcrypto } from "node:crypto";
import WebSocket from "ws";
import { LIMITS, PROTOCOL_VERSION, parseJsonText, parseServerToClient, type ClientToServer, type ServerToClient } from "@t-assistance/protocol";
import { signalUrl, type AgentConfig } from "./config.js";

export interface JoinOutcome { status: number; body: { sessionId?: unknown; endpointToken?: unknown; tenant?: unknown; company?: unknown; technician?: unknown; awaitingStart?: unknown } | null }
export interface LinkHandlers {
  onMessage(m: ServerToClient): void;
  onInvalid(): void;
  /** Called once when the link is gone; `code` follows the WebSocket close codes (4410 session ended, 4403 refused, 1006 lost). */
  onClose(code: number): void;
}
export interface SignalLink {
  readonly open: boolean;
  send(msg: ClientToServer): boolean;
  /** Says goodbye (`end` first when asked) and closes. */
  close(opts: { sendEnd: boolean; by?: "person" }): Promise<void>;
}
export interface SignalTransport {
  join(body: Record<string, unknown>): Promise<JoinOutcome>;
  iceServers(): Promise<unknown>;
  /** Resolves once the server accepted the session (the welcome has been handed to onMessage). Rejects with SignalClosed. */
  connect(h: LinkHandlers): Promise<SignalLink>;
  setSession(sessionId: string, token: string): void;
}
export class SignalClosed extends Error {
  constructor(public code: number) { super(`signaling closed (${code})`); }
}
const b64url = (b: ArrayBuffer | Uint8Array) => Buffer.from(b instanceof Uint8Array ? b : new Uint8Array(b)).toString("base64url");

// ------------------------------------------------------------------ ws
export class WsTransport implements SignalTransport {
  private sessionId = ""; private token = "";
  constructor(private readonly config: AgentConfig, private readonly hello: (nonce: string) => Promise<ClientToServer>) {}
  setSession(sessionId: string, token: string): void { this.sessionId = sessionId; this.token = token; }
  async join(body: Record<string, unknown>): Promise<JoinOutcome> {
    const res = await fetch(`${this.config.serverUrl}/sessions/join`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), redirect: "error", signal: AbortSignal.timeout(15_000) });
    return { status: res.status, body: res.ok ? ((await res.json().catch(() => null)) as JoinOutcome["body"]) : null };
  }
  async iceServers(): Promise<unknown> {
    const res = await fetch(`${this.config.serverUrl}/sessions/${encodeURIComponent(this.sessionId)}/ice-servers`, { headers: { authorization: `Bearer ${this.token}` }, redirect: "error", signal: AbortSignal.timeout(10_000) });
    if (!res.ok) throw new Error(String(res.status));
    return ((await res.json()) as { iceServers?: unknown }).iceServers;
  }
  connect(h: LinkHandlers): Promise<SignalLink> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(signalUrl(this.config.serverUrl), { maxPayload: LIMITS.wsMaxPayloadBytes, handshakeTimeout: 10_000, followRedirects: false });
      let welcomed = false;
      const link: SignalLink = {
        get open() { return ws.readyState === WebSocket.OPEN; },
        send: (m) => { if (ws.readyState !== WebSocket.OPEN) return false; ws.send(JSON.stringify(m)); return true; },
        close: async ({ sendEnd, by }) => {
          if (ws.readyState === WebSocket.OPEN) {
            if (sendEnd) await new Promise<void>((r) => { const t = setTimeout(r, 1500); ws.send(JSON.stringify({ type: "end", ...(by ? { by } : {}) }), () => (clearTimeout(t), r())); });
            ws.close(1000); setTimeout(() => ws.terminate(), 1000).unref();
          } else ws.terminate();
        },
      };
      ws.on("message", (data, isBinary) => {
        if (isBinary) return;
        const text = Array.isArray(data) ? Buffer.concat(data).toString("utf8") : data.toString();
        const json = parseJsonText(text, LIMITS.wsMaxPayloadBytes);
        const msg = json.ok ? parseServerToClient(json.value) : json;
        if (!msg.ok) return h.onInvalid();
        if (msg.value.type === "challenge") { void this.hello(msg.value.nonce).then((m) => link.send(m)); return; }
        if (msg.value.type === "welcome" && !welcomed) { welcomed = true; resolve(link); }
        h.onMessage(msg.value);
      });
      ws.on("error", () => undefined);
      ws.on("close", (code) => { if (!welcomed) reject(new SignalClosed(code)); else h.onClose(code); });
    });
  }
}

// --------------------------------------------------------------- talio
// v2 (review L3): the proof covers the action too, so a captured proof cannot be replayed against another endpoint of the function.
const PROOF_DOMAIN = "tassist-http-v2\n";
export class TalioTransport implements SignalTransport {
  private sessionId = ""; private token = ""; private counter = 0; private after = 0; private stopped = false; private failures = 0;
  /** Review M3: everything except the long poll goes out one at a time, in order, so counters reach the server in order. */
  private queue: Promise<unknown> = Promise.resolve();
  /**
   * `signer` replaces the in-process key: service mode signs with the device key, which never leaves `ta-helper devkey` (design D4).
   * The proof string is the same either way (the session's endpoint record is bound to the same key).
   */
  constructor(private readonly config: AgentConfig, private readonly key: () => CryptoKey | undefined, private readonly fetchFn: typeof fetch = fetch, private readonly signer?: (data: Uint8Array) => Promise<Uint8Array>) {}
  setSession(sessionId: string, token: string): void { this.sessionId = sessionId; this.token = token; }
  async join(body: Record<string, unknown>): Promise<JoinOutcome> {
    const res = await this.fetchFn(`${this.config.serverUrl}/join`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify("link" in body ? { ...body, protocol: PROTOCOL_VERSION } : { ...body, tenant: body.tenant ?? this.config.tenant, protocol: PROTOCOL_VERSION }), redirect: "error", signal: AbortSignal.timeout(15_000) });
    return { status: res.status, body: res.ok ? ((await res.json().catch(() => null)) as JoinOutcome["body"]) : null };
  }
  /** One proven request. The counter only ever grows, also across retries (the server refuses a repeat). */
  private call(action: string, body: unknown, timeoutMs: number): Promise<{ status: number; json: any }> {
    if (action === "endpoint.poll") return this.callNow(action, body, timeoutMs);
    const run = this.queue.then(() => this.callNow(action, body, timeoutMs), () => this.callNow(action, body, timeoutMs));
    this.queue = run.catch(() => undefined);
    return run;
  }
  private async callNow(action: string, body: unknown, timeoutMs: number): Promise<{ status: number; json: any }> {
    const text = JSON.stringify(body), ctr = ++this.counter;
    const digest = Buffer.from(await webcrypto.subtle.digest("SHA-256", new TextEncoder().encode(text))).toString("hex");
    const data = new TextEncoder().encode(`${PROOF_DOMAIN}${action}\n${this.sessionId}\n${ctr}\n${digest}`);
    const sig = this.signer ? await this.signer(data) : await webcrypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, this.key() as CryptoKey, data);
    const res = await this.fetchFn(`${this.config.serverUrl}/${action}`, { method: "POST", redirect: "error", signal: AbortSignal.timeout(timeoutMs), body: text,
      headers: { "content-type": "application/json", authorization: `Bearer ${this.token}`, "x-ta-session": this.sessionId, "x-ta-counter": String(ctr), "x-ta-proof": b64url(sig) } });
    return { status: res.status, json: await res.json().catch(() => ({})) };
  }
  async iceServers(): Promise<unknown> {
    const r = await this.call("endpoint.ice-servers", {}, 10_000);
    if (r.status !== 200) throw new Error(String(r.status));
    return r.json.iceServers;
  }
  async connect(h: LinkHandlers): Promise<SignalLink> {
    this.stopped = false; this.after = 0; this.failures = 0;
    // eslint-disable-next-line @typescript-eslint/no-this-alias
    const self = this;
    let welcomed = false; const held: ServerToClient[] = [];
    let done!: (l: SignalLink) => void, fail!: (e: unknown) => void;
    const ready = new Promise<SignalLink>((res, rej) => ((done = res), (fail = rej)));
    const link: SignalLink = {
      get open() { return !self.stopped; },
      send: (m) => { if (self.stopped) return false; void self.send(m, h); return true; },
      close: async ({ sendEnd, by }) => { if (sendEnd) await self.send({ type: "end", ...(by ? { by } : {}) }, h).catch(() => undefined); self.stopped = true; },
    };
    const lose = (code: number) => { if (this.stopped) return; this.stopped = true; if (!welcomed) fail(new SignalClosed(code)); else h.onClose(code); };
    void (async () => {
      while (!this.stopped) {
        let r: { status: number; json: any };
        try { r = await this.call("endpoint.poll", { after: this.after }, 30_000); } catch { if (++this.failures >= 3) return lose(1006); await new Promise((x) => setTimeout(x, 1000 * this.failures)); continue; }
        if (r.status === 401 || r.status === 403 || r.status === 404) return lose(4403);
        if (r.status !== 200) { if (++this.failures >= 3) return lose(1006); await new Promise((x) => setTimeout(x, 1000 * this.failures)); continue; }
        this.failures = 0;
        for (const row of Array.isArray(r.json.msgs) ? r.json.msgs : []) {
          const m = parseServerToClient(row.msg);
          if (!m.ok) { h.onInvalid(); continue; }
          // The first session snapshot is the welcome; anything before it waits so the agent sees a snapshot first, as over a WebSocket.
          if (!welcomed) { if (m.value.type !== "session") { held.push(m.value); continue; } welcomed = true; h.onMessage({ type: "welcome", you: { endpoint: true }, session: m.value.session }); done(link); await new Promise((r) => setTimeout(r, 0)); for (const x of held.splice(0)) h.onMessage(x); continue; }
          h.onMessage(m.value);
        }
        if (typeof r.json.next === "number") this.after = r.json.next;
        if (r.json.live === false) return lose(4410);
      }
    })();
    return ready;
  }
  private async send(m: ClientToServer, h: LinkHandlers): Promise<void> {
    const r = await this.call("endpoint.send", { msgs: [m] }, 10_000);
    const res = r.json && Array.isArray(r.json.results) ? r.json.results[0] : undefined;
    // the answer to op_authorize comes back in the reply (D2); hand it on like a message
    if (res && res.result && res.result.type === "op_authorized") h.onMessage(res.result);
  }
}
