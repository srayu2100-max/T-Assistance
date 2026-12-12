import { LIMITS, parseJsonText, parseServerToClient, type Capability, type ClientToServer, type Session, type ServerToClient } from "@t-assistance/protocol";
import { AgentClient, type PeerConnectionCtor } from "@t-assistance/rtc-client";
import { api } from "./api";
import { signalUrlFor } from "./lib/ws";

export type PeerState = "none" | "connecting" | "open" | "closed";

export interface LiveState {
  session?: Session;
  participantId?: string;
  signaling: "connecting" | "open" | "lost" | "ended";
  peer: PeerState;
  /** 6-digit security code (unformatted) once the agent has answered. */
  sas: string | null;
  /** What the agent says the technician can do right now. */
  effective: Capability[];
  agentSasConfirmed: boolean;
  error?: string;
  screen?: MediaStream;
}

/**
 * One technician's live connection to a session: signaling WebSocket (ticket + hello),
 * session snapshots, and the WebRTC peer carried by AgentClient. The UI subscribes to
 * state; everything the user may do is still enforced by the server and the agent.
 */
export class LiveConnection {
  state: LiveState = { signaling: "connecting", peer: "none", sas: null, effective: [], agentSasConfirmed: false };
  client?: AgentClient;
  private ws?: WebSocket;
  private listeners = new Set<() => void>();
  private stopped = false;
  private retries = 0;
  private peerStarting = false;

  constructor(
    readonly sessionId: string,
    private readonly rtc: PeerConnectionCtor = RTCPeerConnection as unknown as PeerConnectionCtor,
  ) {}

  subscribe = (cb: () => void): (() => void) => {
    this.listeners.add(cb);
    return () => this.listeners.delete(cb);
  };
  getSnapshot = (): LiveState => this.state;

  private set(patch: Partial<LiveState>): void {
    this.state = { ...this.state, ...patch };
    for (const l of this.listeners) l();
  }

  me() {
    return this.state.session?.participants.find((p) => p.id === this.state.participantId);
  }
  isWeb(): boolean {
    return this.state.session?.endpoint?.kind === "web";
  }

  async start(): Promise<void> {
    await this.connectSignal();
  }

  private async connectSignal(): Promise<void> {
    try {
      const { ticket } = await api.wsTicket(this.sessionId);
      const ws = new WebSocket(signalUrlFor(window.location));
      this.ws = ws;
      ws.onmessage = (e) => {
        if (typeof e.data !== "string") return;
        const json = parseJsonText(e.data, LIMITS.wsMaxPayloadBytes);
        const msg = json.ok ? parseServerToClient(json.value) : null;
        if (msg?.ok) void this.onMessage(msg.value);
      };
      ws.onclose = (e) => {
        if (this.ws !== ws || this.stopped) return;
        if (e.code === 4410) return this.set({ signaling: "ended" });
        if (e.code === 4403 || e.code === 4401) return this.set({ signaling: "lost", error: "The server refused this connection. Sign in again." });
        this.set({ signaling: "lost" });
        this.scheduleRetry();
      };
      ws.onopen = () => undefined;
      // hello is sent in answer to the server's challenge
      this.pendingTicket = ticket;
    } catch (err) {
      this.set({ signaling: "lost", error: err instanceof Error ? err.message : "Cannot reach the server" });
      this.scheduleRetry();
    }
  }
  private pendingTicket = "";

  private scheduleRetry(): void {
    if (this.stopped || this.retries >= 5) return;
    const wait = Math.min(1000 * 2 ** this.retries, 15_000);
    this.retries++;
    setTimeout(() => void this.connectSignal(), wait);
  }

  send(msg: ClientToServer): void {
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(msg));
  }

  private async onMessage(m: ServerToClient): Promise<void> {
    switch (m.type) {
      case "challenge":
        this.send({ type: "hello", as: "technician", sessionId: this.sessionId, ticket: this.pendingTicket });
        this.pendingTicket = "";
        return;
      case "welcome":
        this.retries = 0;
        this.set({ signaling: "open", participantId: m.you.participantId ?? this.state.participantId, session: m.session, error: undefined });
        this.maybeStartPeer();
        return;
      case "session":
        this.set({ session: m.session });
        this.maybeStartPeer();
        return;
      case "commit":
        await this.client?.handleSignal({ type: "commit", from: "endpoint", commitment: m.commitment });
        return;
      case "answer":
        await this.client?.handleSignal({ type: "answer", from: "endpoint", sdp: m.sdp, nonce: m.nonce }).catch(() => this.set({ error: "The employee's computer sent an unusable answer." }));
        return;
      case "ice":
        await this.client?.handleSignal({ type: "ice", from: "endpoint", candidate: m.candidate });
        return;
      case "end":
        this.set({ signaling: "ended" });
        this.client?.close();
        return;
      case "error":
        this.set({ error: m.message });
        return;
      case "ping":
        this.send({ type: "pong" });
        return;
      default:
        return;
    }
  }

  /** Start the WebRTC peer once the employee has approved this participant. */
  maybeStartPeer(): void {
    const s = this.state.session;
    const me = this.me();
    if (!s || !me || this.peerStarting || this.state.peer === "open" || this.state.peer === "connecting") return;
    if (s.status !== "connected" || me.state !== "active" || me.consent.length === 0) return;
    void this.connectPeer();
  }

  private lastPeerStart = 0;

  async connectPeer(): Promise<void> {
    if (this.peerStarting) return;
    this.peerStarting = true;
    // The employee's side answers at most one round per LIMITS.sasRoundMinGapMs: back off at least that long.
    const wait = this.lastPeerStart + LIMITS.sasRoundMinGapMs + 250 - Date.now();
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    this.lastPeerStart = Date.now();
    this.client?.close();
    this.set({ peer: "connecting", sas: null, effective: [], agentSasConfirmed: false, screen: undefined });
    try {
      const ice = await api.iceServers(this.sessionId).catch(() => ({ iceServers: [] as RTCIceServer[] }));
      const client = new AgentClient({
        RTCPeerConnection: this.rtc,
        iceServers: ice.iceServers as RTCIceServer[],
        sendSignal: (msg) => this.send(msg),
        receiveVideo: this.isWeb(),
      });
      this.client = client;
      client.onSas((sas) => this.set({ sas }));
      client.onCaps((effective, sasConfirmed) => this.set({ effective, agentSasConfirmed: sasConfirmed }));
      client.onTrack((screen) => this.set({ screen }));
      client.onClose(() => {
        if (this.client === client) this.set({ peer: "closed", effective: [] });
      });
      const hello = await client.connect(30_000);
      this.set({ peer: "open", effective: hello.effective, agentSasConfirmed: hello.sasConfirmed });
    } catch (err) {
      this.set({ peer: "closed", error: err instanceof Error ? err.message : "Could not connect to the employee's computer" });
    } finally {
      this.peerStarting = false;
    }
  }

  close(): void {
    this.stopped = true;
    this.client?.close();
    this.ws?.close(1000);
    this.set({ signaling: "ended" });
  }
}
