// The browser side of the Talio transport (T1): the same long-poll and per-request proof as agents/node-agent/src/transport.ts,
// written for fetch and WebCrypto. See docs/t-assistance-integration.md D4 and the vectors in test/talio-vectors.
import { LIMITS, parseServerToClient, type ClientToServer, type ServerToClient } from "@t-assistance/protocol";

export interface JoinOutcome { status: number; body: { sessionId?: unknown; endpointToken?: unknown; technician?: unknown; requested?: unknown } | null }
export interface LinkHandlers { onMessage(m: ServerToClient): void; onInvalid(): void; onClose(code: number): void }
export interface SignalLink { readonly open: boolean; send(msg: ClientToServer): boolean; close(opts: { sendEnd: boolean }): Promise<void> }
export class SignalClosed extends Error { constructor(public code: number) { super(`signaling closed (${code})`); } }
const b64url = (b: ArrayBuffer | Uint8Array) => btoa(String.fromCharCode(...(b instanceof Uint8Array ? b : new Uint8Array(b)))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
void LIMITS;

// --------------------------------------------------------------- talio
// v2 (review L3): the proof covers the action too.
const PROOF_DOMAIN = "tassist-http-v2\n";
export class TalioTransport {
  private sessionId = ""; private token = ""; private counter = 0; private after = 0; private stopped = false; private failures = 0;
  /** Review M3: everything except the long poll goes out one at a time, in order, so counters reach the server in order. */
  private queue: Promise<unknown> = Promise.resolve();
  constructor(private readonly config: { serverUrl: string; tenant: string }, private readonly key: () => CryptoKey | undefined, private readonly fetchFn: typeof fetch = fetch.bind(globalThis)) {}
  setSession(sessionId: string, token: string): void { this.sessionId = sessionId; this.token = token; }
  async join(body: Record<string, unknown>): Promise<JoinOutcome> {
    const res = await this.fetchFn(`${this.config.serverUrl}/join`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ...body, tenant: this.config.tenant, protocol: 2 }), signal: AbortSignal.timeout(15_000) });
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
    const digest = [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)))].map((b) => b.toString(16).padStart(2, "0")).join("");
    const sig = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, this.key() as CryptoKey, new TextEncoder().encode(`${PROOF_DOMAIN}${action}\n${this.sessionId}\n${ctr}\n${digest}`));
    const res = await this.fetchFn(`${this.config.serverUrl}/${action}`, { method: "POST", signal: AbortSignal.timeout(timeoutMs), body: text,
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
      close: async ({ sendEnd }) => { if (sendEnd) await self.send({ type: "end" }, h).catch(() => undefined); self.stopped = true; },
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
