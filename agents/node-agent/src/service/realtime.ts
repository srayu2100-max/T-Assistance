// A minimal Supabase Realtime (Phoenix channels, vsn 1.0.0) client for the device doorbell (design D5). It joins ONE public broadcast channel,
// `realtime:ta:d:<doorbell>`, with the project's anon key, and calls `onBell` for every broadcast on it. The bell carries nothing (an empty payload);
// the device then asks `device.poll`. The client never sends application data. It reconnects with backoff and says `onJoined` after every join so the
// caller can poll once for anything that rang while the link was down.
import WebSocket from "ws";

export interface RealtimeOptions {
  /** wss://<project>.supabase.co/realtime/v1/websocket (or a loopback ws:// URL in a development run). */
  url: string;
  anonKey: string;
  doorbell: string;
  onBell(): void;
  /** Called after each successful join (the first and every reconnect). */
  onJoined?(): void;
  onState?(s: "connecting" | "joined" | "down"): void;
  heartbeatMs?: number;
  /** Backoff after a lost link, doubling up to maxBackoffMs. */
  backoffMs?: number;
  maxBackoffMs?: number;
  /** Factory, so tests can watch the socket. */
  WebSocketImpl?: typeof WebSocket;
}

/** `https://<ref>.supabase.co/functions/v1/talio-tassist` -> `wss://<ref>.supabase.co/realtime/v1/websocket`. */
export function realtimeUrlFor(functionUrl: string): string {
  const u = new URL(functionUrl);
  return `${u.protocol === "http:" ? "ws:" : "wss:"}//${u.host}/realtime/v1/websocket`;
}

export const doorbellTopic = (doorbell: string): string => `realtime:ta:d:${doorbell}`;

export class RealtimeClient {
  private ws?: WebSocket;
  private ref = 0;
  private joinRef = "";
  private hb?: NodeJS.Timeout;
  private retry?: NodeJS.Timeout;
  private stopped = true;
  private attempts = 0;
  private joined = false;
  /** Ref of the heartbeat that has not been answered yet. A second heartbeat time with one still open means the link is half open: it is dropped and rebuilt. */
  private hbOpen: string | null = null;

  constructor(private readonly o: RealtimeOptions) {}

  get isJoined(): boolean {
    return this.joined;
  }

  start(): void {
    if (!this.stopped) return;
    this.stopped = false;
    this.connect();
  }

  stop(): void {
    this.stopped = true;
    if (this.retry) clearTimeout(this.retry);
    if (this.hb) clearInterval(this.hb);
    this.retry = this.hb = undefined;
    this.joined = false;
    const ws = this.ws;
    this.ws = undefined;
    try {
      ws?.removeAllListeners();
      ws?.on("error", () => undefined);
      ws?.close();
    } catch {
      /* closing */
    }
  }

  private nextRef(): string {
    return String(++this.ref);
  }

  private send(topic: string, event: string, payload: unknown, ref = this.nextRef(), joinRef?: string): void {
    const ws = this.ws;
    if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ topic, event, payload, ref, ...(joinRef ? { join_ref: joinRef } : {}) }));
  }

  private connect(): void {
    if (this.stopped) return;
    this.o.onState?.("connecting");
    const Impl = this.o.WebSocketImpl ?? WebSocket;
    const url = `${this.o.url}${this.o.url.includes("?") ? "&" : "?"}apikey=${encodeURIComponent(this.o.anonKey)}&vsn=1.0.0`;
    let ws: WebSocket;
    try {
      ws = new Impl(url, { handshakeTimeout: 10_000, followRedirects: false, maxPayload: 64 * 1024 });
    } catch {
      return this.lost();
    }
    this.ws = ws;
    ws.on("open", () => {
      const ref = this.nextRef();
      this.joinRef = ref;
      this.send(doorbellTopic(this.o.doorbell), "phx_join", { config: { broadcast: { self: false, ack: false }, presence: { key: "" }, postgres_changes: [], private: false }, access_token: this.o.anonKey }, ref, ref);
      this.hbOpen = null;
      this.hb = setInterval(() => {
        if (this.hbOpen !== null) return this.lost();
        this.hbOpen = this.nextRef();
        this.send("phoenix", "heartbeat", {}, this.hbOpen);
      }, this.o.heartbeatMs ?? 25_000);
      this.hb.unref?.();
    });
    ws.on("message", (data) => {
      let m: { topic?: unknown; event?: unknown; payload?: unknown; ref?: unknown };
      try {
        const text = Array.isArray(data) ? Buffer.concat(data).toString("utf8") : data.toString();
        if (text.length > 64 * 1024) return;
        m = JSON.parse(text);
      } catch {
        return;
      }
      if (m.topic !== doorbellTopic(this.o.doorbell) && m.topic !== "phoenix") return;
      if (m.event === "phx_reply" && m.topic === "phoenix" && m.ref === this.hbOpen) this.hbOpen = null;
      if (m.event === "phx_reply" && m.topic !== "phoenix" && m.ref === this.joinRef) {
        const status = (m.payload as { status?: unknown } | undefined)?.status;
        if (status === "ok") {
          this.joined = true;
          this.attempts = 0;
          this.o.onState?.("joined");
          this.o.onJoined?.();
        } else this.lost();
        return;
      }
      // Whatever the payload says, a broadcast on this channel is only a bell: the caller asks the function what it means.
      if (m.event === "broadcast" && m.topic !== "phoenix") this.o.onBell();
      if (m.event === "phx_close" || m.event === "phx_error") this.lost();
    });
    ws.on("error", () => undefined);
    ws.on("close", () => {
      if (this.ws === ws) this.lost();
    });
  }

  private lost(): void {
    if (this.stopped) return;
    const was = this.ws;
    this.ws = undefined;
    this.joined = false;
    if (this.hb) clearInterval(this.hb);
    this.hb = undefined;
    this.hbOpen = null;
    try {
      was?.removeAllListeners();
      was?.on("error", () => undefined);
      was?.terminate();
    } catch {
      /* gone */
    }
    this.o.onState?.("down");
    const base = this.o.backoffMs ?? 1000, max = this.o.maxBackoffMs ?? 60_000;
    const wait = Math.min(max, base * 2 ** Math.min(this.attempts++, 10));
    this.retry = setTimeout(() => this.connect(), wait);
    this.retry.unref?.();
  }
}
