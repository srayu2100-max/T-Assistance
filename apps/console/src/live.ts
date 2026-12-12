import { LIMITS, parseJsonText, parseServerToClient, type Capability, type ClientToServer, type Session, type ServerToClient } from "@t-assistance/protocol";
import { AgentClient, type PeerConnectionCtor } from "@t-assistance/rtc-client";
import { ApiError, api } from "./api";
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
  /**
   * Why the signaling connection is not usable, when it is not: sign-in expired, session gone, the server cannot
   * be reached (retrying), or this technician left or was removed (final).
   */
  problem?: "signin" | "gone" | "forbidden" | "unreachable" | "removed" | "left" | "rejected";
  /** When the next automatic attempt happens (ms since epoch), while `problem` is "unreachable". */
  retryAt?: number;
  /** The last check ended before the employee confirmed the code: a new check is starting. */
  recheck?: boolean;
}

/** The part of WebSocket this class uses (so tests can inject a fake). */
export interface SocketLike {
  readyState: number;
  onopen: ((e: unknown) => void) | null;
  onmessage: ((e: { data: unknown }) => void) | null;
  onclose: ((e: { code: number }) => void) | null;
  send(data: string): void;
  close(code?: number): void;
}

export interface LiveDeps {
  rtc: PeerConnectionCtor;
  fetchTicket(sessionId: string): Promise<{ ticket: string }>;
  openSocket(): SocketLike;
  fetchIceServers(sessionId: string): Promise<{ iceServers: unknown[] }>;
  random(): number;
}

const WS_OPEN = 1;

function defaultDeps(): LiveDeps {
  return {
    rtc: (globalThis as { RTCPeerConnection?: unknown }).RTCPeerConnection as PeerConnectionCtor,
    fetchTicket: (id) => api.wsTicket(id),
    openSocket: () => new WebSocket(signalUrlFor(window.location)) as unknown as SocketLike,
    random: () => Math.random(),
    fetchIceServers: (id) => api.iceServers(id).catch(() => ({ iceServers: [] as RTCIceServer[] })),
  };
}

/** Back-off for reconnecting to the server: 1 s doubling up to 30 s, plus a little jitter, never above 30 s. */
export const RETRY_MIN_MS = 1000;
export const RETRY_MAX_MS = 30_000;
export function retryDelay(attempt: number, random: () => number = Math.random): number {
  return Math.min(RETRY_MIN_MS * 2 ** attempt + Math.floor(random() * 250), RETRY_MAX_MS);
}

export const initialLiveState: LiveState = { signaling: "connecting", peer: "none", sas: null, effective: [], agentSasConfirmed: false };

/**
 * One technician's live connection to a session: signaling WebSocket (ticket + hello),
 * session snapshots, and the WebRTC peer carried by AgentClient. The UI subscribes to
 * state; everything the user may do is still enforced by the server and the agent.
 */
export class LiveConnection {
  state: LiveState = initialLiveState;
  client?: AgentClient;
  private ws?: SocketLike;
  private listeners = new Set<() => void>();
  private stopped = false;
  private retries = 0;
  private peerStarting = false;
  private retryTimer?: ReturnType<typeof setTimeout>;
  /**
   * Bumped by every start() and close(). A connection attempt keeps the number it started with and gives
   * up (closing any socket it opened) as soon as the number has moved on, so overlapping or abandoned
   * attempts (React StrictMode mounts effects twice) can never answer each other's challenge.
   */
  private generation = 0;
  private readonly deps: LiveDeps;
  /** Final: this technician left or was removed. Nothing is retried and the tools stay hidden. */
  private finished = false;
  private readonly onWake = () => {
    if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
    if (this.state.problem === "unreachable" || (this.state.signaling === "lost" && !this.state.problem)) this.reconnectNow();
  };

  constructor(
    readonly sessionId: string,
    deps: Partial<LiveDeps> = {},
  ) {
    this.deps = { ...defaultDeps(), ...deps };
    if (typeof window !== "undefined") {
      window.addEventListener("online", this.onWake);
      document.addEventListener("visibilitychange", this.onWake);
    }
  }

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
    this.stopped = false;
    this.retries = 0;
    const generation = ++this.generation;
    clearTimeout(this.retryTimer);
    this.dropSocket();
    await this.connectSignal(generation);
  }

  /** "Reconnect now": skip the waiting time and try again immediately. */
  reconnectNow(): void {
    if (this.finished || this.stopped) return;
    void this.start();
  }

  private dropSocket(): void {
    const ws = this.ws;
    this.ws = undefined;
    if (ws) {
      ws.onopen = ws.onmessage = ws.onclose = null;
      ws.close(1000);
    }
  }

  private async connectSignal(generation: number): Promise<void> {
    let ticket: string;
    try {
      ({ ticket } = await this.deps.fetchTicket(this.sessionId));
    } catch (err) {
      if (generation !== this.generation) return;
      if (err instanceof ApiError && err.status === 401) return this.set({ signaling: "lost", problem: "signin", retryAt: undefined, error: undefined });
      if (err instanceof ApiError && err.status === 404) return this.set({ signaling: "lost", problem: "gone", retryAt: undefined, error: undefined });
      if (err instanceof ApiError && err.status === 403) return this.set({ signaling: "lost", problem: "forbidden", retryAt: undefined, error: undefined });
      // 5xx, 429 and network failures: the server is not reachable right now; keep trying.
      this.scheduleRetry();
      return;
    }
    // Superseded or closed while the ticket was in flight: the ticket is simply left to expire.
    if (generation !== this.generation) return;
    const ws = this.deps.openSocket();
    this.ws = ws;
    let answered = false;
    ws.onopen = () => {
      if (generation !== this.generation) ws.close(1000);
    };
    ws.onmessage = (e) => {
      if (generation !== this.generation || typeof e.data !== "string") return;
      const json = parseJsonText(e.data, LIMITS.wsMaxPayloadBytes);
      const msg = json.ok ? parseServerToClient(json.value) : null;
      if (!msg?.ok) return;
      if (msg.value.type === "challenge") {
        // The ticket belongs to this socket and is answered on it, never through this.ws.
        if (!answered && ws.readyState === WS_OPEN) {
          answered = true;
          ws.send(JSON.stringify({ type: "hello", as: "technician", sessionId: this.sessionId, ticket } satisfies ClientToServer));
        }
        return;
      }
      void this.onMessage(msg.value);
    };
    ws.onclose = (e) => {
      if (this.ws !== ws || generation !== this.generation || this.stopped) return;
      if (this.finished) return;
      if (e.code === 4410) return this.set({ signaling: "ended" });
      if (e.code === 4403) return this.set({ signaling: "lost", problem: "forbidden", retryAt: undefined });
      if (e.code === 4401) return this.set({ signaling: "lost", problem: "signin", retryAt: undefined });
      this.scheduleRetry();
    };
  }

  private scheduleRetry(): void {
    if (this.stopped || this.finished) return;
    const wait = retryDelay(this.retries, () => this.deps.random());
    this.retries++;
    const generation = this.generation;
    this.set({ signaling: "lost", problem: "unreachable", retryAt: Date.now() + wait });
    this.retryTimer = setTimeout(() => {
      if (generation === this.generation && !this.stopped && !this.finished) void this.connectSignal(generation);
    }, wait);
  }

  send(msg: ClientToServer): void {
    if (this.ws?.readyState === WS_OPEN) this.ws.send(JSON.stringify(msg));
  }

  private async onMessage(m: ServerToClient): Promise<void> {
    switch (m.type) {
      case "challenge":
        return; // answered on its own socket in connectSignal
      case "welcome":
        this.retries = 0;
        this.set({ signaling: "open", participantId: m.you.participantId ?? this.state.participantId, session: m.session, error: undefined, problem: undefined, retryAt: undefined });
        this.maybeStartPeer();
        return;
      case "session": {
        const mine = m.session.participants.find((p) => p.id === this.state.participantId);
        if (mine && (mine.state === "removed" || mine.state === "left" || mine.state === "rejected")) {
          this.set({ session: m.session });
          return this.finish(mine.state);
        }
        this.set({ session: m.session });
        this.maybeStartPeer();
        return;
      }
      case "commit":
        await this.client?.handleSignal({ type: "commit", from: "endpoint", commitment: m.commitment });
        return;
      case "answer":
        await this.client?.handleSignal({ type: "answer", from: "endpoint", sdp: m.sdp, nonce: m.nonce }).catch(() => this.set({ error: "The employee's computer sent an unusable answer." }));
        return;
      case "ice":
        await this.client?.handleSignal({ type: "ice", from: "endpoint", candidate: m.candidate });
        return;
      case "participant_gone":
        if (m.participantId === this.state.participantId) this.finish(m.reason);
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

  /** This technician is no longer in the session: stop everything and say why. */
  private finish(why: "removed" | "left" | "rejected"): void {
    this.finished = true;
    this.generation++;
    clearTimeout(this.retryTimer);
    this.remote = undefined;
    this.client?.close();
    this.dropSocket();
    this.set({ signaling: "ended", problem: why, retryAt: undefined, peer: "none", effective: [], sas: null, screen: undefined, recheck: false, error: undefined });
  }

  /** Start the WebRTC peer once the employee has approved this participant. */
  maybeStartPeer(): void {
    const s = this.state.session;
    const me = this.me();
    if (this.finished || !s || !me || this.peerStarting || this.state.peer === "open" || this.state.peer === "connecting") return;
    if (s.status !== "connected" || me.state !== "active" || me.consent.length === 0) return;
    void this.connectPeer();
  }

  private lastPeerStart = 0;
  private remote?: { stream: MediaStream; live: boolean };

  /** Show the remote screen only while it is flowing and the employee still allows `view`. */
  private syncScreen(): void {
    const show = !!this.remote?.live && this.state.effective.includes("view");
    const next = show ? this.remote?.stream : undefined;
    if (next !== this.state.screen) this.set({ screen: next });
  }

  async connectPeer(): Promise<void> {
    if (this.peerStarting) return;
    this.peerStarting = true;
    // The employee's side answers at most one round per LIMITS.sasRoundMinGapMs: back off at least that long.
    const wait = this.lastPeerStart + LIMITS.sasRoundMinGapMs + 250 - Date.now();
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    this.lastPeerStart = Date.now();
    this.client?.close();
    this.remote = undefined;
    this.set({ peer: "connecting", sas: null, effective: [], agentSasConfirmed: false, screen: undefined });
    try {
      const ice = await this.deps.fetchIceServers(this.sessionId);
      const client = new AgentClient({
        RTCPeerConnection: this.deps.rtc,
        iceServers: ice.iceServers as RTCIceServer[],
        sendSignal: (msg) => this.send(msg),
        receiveVideo: this.isWeb(),
      });
      this.client = client;
      client.onSas((sas) => this.set({ sas, recheck: false }));
      client.onCaps((effective, sasConfirmed) => {
        this.set({ effective, agentSasConfirmed: sasConfirmed });
        this.syncScreen();
      });
      client.onTrack((stream) => {
        this.remote = { stream, live: !stream.getVideoTracks().some((t) => t.muted) };
        for (const track of stream.getVideoTracks()) {
          const update = () => {
            if (this.remote?.stream !== stream) return;
            this.remote.live = !stream.getVideoTracks().some((t) => t.muted) && stream.getVideoTracks().some((t) => t.readyState === "live");
            this.syncScreen();
          };
          // Remote tracks start muted and are muted again when the sender stops (replaceTrack(null)).
          track.addEventListener("mute", update);
          track.addEventListener("unmute", update);
          track.addEventListener("ended", update);
        }
        this.syncScreen();
      });
      client.onClose(() => {
        if (this.client !== client) return;
        // A code that was shown but never confirmed is stale once the connection closes (a wrong code closes it).
        const unconfirmed = this.state.sas !== null && !this.state.agentSasConfirmed;
        this.remote = undefined;
        this.set({ peer: "closed", effective: [], sas: null, screen: undefined, recheck: unconfirmed });
        if (unconfirmed) setTimeout(() => this.maybeStartPeer(), 0);
      });
      const hello = await client.connect(30_000);
      this.set({ peer: "open", effective: hello.effective, agentSasConfirmed: hello.sasConfirmed, recheck: false });
      this.syncScreen();
    } catch (err) {
      if (this.finished) return;
      this.set({ peer: "closed", recheck: false, error: err instanceof Error ? err.message : "Could not connect to the employee's computer" });
    } finally {
      this.peerStarting = false;
    }
  }

  close(): void {
    this.stopped = true;
    if (typeof window !== "undefined") {
      window.removeEventListener("online", this.onWake);
      document.removeEventListener("visibilitychange", this.onWake);
    }
    this.generation++;
    clearTimeout(this.retryTimer);
    this.client?.close();
    this.dropSocket();
    this.set({ signaling: "ended" });
  }
}
