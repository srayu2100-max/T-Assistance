// A fake Supabase Realtime server that speaks the Phoenix frames the doorbell client uses (vsn 1.0.0): phx_join -> phx_reply ok, heartbeat -> reply,
// and a `broadcast` event with an EMPTY payload when the test rings the bell.
import http from "node:http";
import type { AddressInfo } from "node:net";
import { WebSocketServer, type WebSocket } from "ws";

export class FakeRealtime {
  private readonly http = http.createServer();
  private readonly wss = new WebSocketServer({ server: this.http });
  readonly joins: Array<{ topic: string; payload: any; url: string }> = [];
  readonly sockets = new Set<WebSocket>();
  heartbeats = 0;
  /** When set, joins are answered with an error (a wrong key). */
  rejectJoins = false;
  /** A half-open link: heartbeats are read and never answered. */
  silentHeartbeats = false;
  url = "";

  constructor() {
    this.wss.on("connection", (ws, req) => {
      this.sockets.add(ws);
      ws.on("close", () => this.sockets.delete(ws));
      ws.on("message", (d) => {
        const m = JSON.parse(String(d));
        if (m.event === "phx_join") {
          this.joins.push({ topic: m.topic, payload: m.payload, url: req.url ?? "" });
          (ws as any).topics = [...((ws as any).topics ?? []), m.topic];
          ws.send(JSON.stringify({ topic: m.topic, event: "phx_reply", payload: { status: this.rejectJoins ? "error" : "ok", response: {} }, ref: m.ref }));
        } else if (m.event === "heartbeat") {
          this.heartbeats++;
          if (!this.silentHeartbeats) ws.send(JSON.stringify({ topic: "phoenix", event: "phx_reply", payload: { status: "ok", response: {} }, ref: m.ref }));
        }
      });
    });
  }
  async start(): Promise<void> {
    await new Promise<void>((r) => this.http.listen(0, "127.0.0.1", () => r()));
    this.url = `ws://127.0.0.1:${(this.http.address() as AddressInfo).port}/realtime/v1/websocket`;
  }
  /** The bell: an empty broadcast on the doorbell's topic to everyone who joined it. */
  bell(doorbell: string): void {
    const topic = `realtime:ta:d:${doorbell}`;
    for (const ws of this.sockets) if (((ws as any).topics ?? []).includes(topic)) ws.send(JSON.stringify({ topic, event: "broadcast", payload: { event: "bell", type: "broadcast", payload: {} }, ref: null }));
  }
  dropAll(): void {
    for (const ws of this.sockets) ws.terminate();
  }
  async stop(): Promise<void> {
    for (const ws of this.sockets) ws.terminate();
    await new Promise<void>((r) => this.wss.close(() => r()));
    await new Promise<void>((r) => this.http.close(() => r()));
  }
}
