import {
  LIMITS,
  computeSas,
  extractFingerprint,
  formatSas,
  parseCtlEvent,
  normalizeInput,
  parseJsonText,
  sha256Hex,
  verifySasCommitment,
  type Capability,
  type CtlEvent,
  type CtlRequest,
  type ErrorCode,
  type IceCandidateInit,
  type InputEvent,
  type ShellKind,
  type SystemInfo,
} from "@t-assistance/protocol";

/** A constructor with the shape of the W3C RTCPeerConnection (browser, or node-datachannel/polyfill). */
export type PeerConnectionCtor = new (config?: RTCConfiguration) => RTCPeerConnection;

/** Messages the technician side sends over signaling; the caller adds nothing else. */
export type OutgoingSignal =
  | { type: "commit_request"; to: "endpoint" }
  | { type: "offer"; to: "endpoint"; sdp: string }
  | { type: "ice"; to: "endpoint"; candidate: IceCandidateInit };

/** Messages from signaling that AgentClient consumes. */
export type IncomingSignal =
  | { type: "commit"; from: "endpoint"; commitment: string; deviceSig?: string }
  | { type: "answer"; from: "endpoint"; sdp: string; nonce: string }
  | { type: "ice"; from: "endpoint"; candidate: IceCandidateInit };

export interface AgentClientOptions {
  RTCPeerConnection: PeerConnectionCtor;
  iceServers?: RTCIceServer[];
  sendSignal(msg: OutgoingSignal): void;
  /** Generates ids; defaults to crypto.randomUUID. */
  newId?: () => string;
  /** Web endpoints: also negotiate a receive-only video track for the shared screen. */
  receiveVideo?: boolean;
}

export class AgentError extends Error {
  constructor(
    readonly code: ErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "AgentError";
  }
}

export type CtlHello = Extract<CtlEvent, { t: "hello" }>;

export type ScreenStarted = Extract<CtlEvent, { t: "screen.started" }>;
export type ScreenStoppedReason = Extract<CtlEvent, { t: "screen.stopped" }>["reason"];
export type PermissionEvent = Extract<CtlEvent, { t: "permission" }>;
export type ScreenDisplay = Extract<CtlEvent, { t: "screen.displays" }>["displays"][number];

export interface ShellResult {
  exitCode: number | null;
  signal: string | null;
  timedOut: boolean;
  truncated: boolean;
  durationMs: number;
}

export interface ShellHandle {
  id: string;
  done: Promise<ShellResult>;
  cancel(): void;
}

export interface PullResult {
  name: string;
  size: number;
  sha256: string;
  data: Uint8Array;
}

interface FileSink {
  label: string;
  channel: RTCDataChannel;
  buffer?: Uint8Array;
  bytes: number;
  early: Uint8Array[];
  size?: number;
  closed: boolean;
  onProgress?: (n: number) => void;
  waiters: Array<() => void>;
  overflow: boolean;
  written?: number;
}

interface Pending {
  resolve(v: unknown): void;
  reject(e: unknown): void;
  /** Return true when the request is finished. */
  onEvent(ev: CtlEvent): boolean;
}

const HIGH = LIMITS.fileBufferHighWater;
const LOW = LIMITS.fileBufferLowWater;

function randomId(): string {
  return globalThis.crypto.randomUUID();
}

/**
 * The technician side of the ctl protocol (design 3 and 6.7). Runs in browsers and, with
 * `node-datachannel/polyfill` injected, in Node tests. It always creates the offer.
 */
/** Returned by every on* method: call it to stop receiving that event. */
export type Unsubscribe = () => void;

export class AgentClient {
  private pc?: RTCPeerConnection;
  private ctl?: RTCDataChannel;
  private readonly pending = new Map<string, Pending>();
  private readonly sinks = new Map<string, FileSink>();
  private readonly queuedIce: IceCandidateInit[] = [];
  private remoteSet = false;
  private closed = false;
  private started = false;
  private localFp: string | null = null;
  private helloWaiter?: { resolve(): void; reject(e: unknown): void };
  /** The endpoint's hash commitment to its DTLS fingerprint, received before the offer is created. */
  private commitment: string | null = null;
  /** Unattended sessions: the computer's signature over its commitment, as relayed (the console verifies it with the pinned device key). */
  deviceSig: string | null = null;
  get commitmentValue(): string | null {
    return this.commitment;
  }
  private commitWaiter?: (c: string) => void;
  private readonly newId: () => string;

  hello?: CtlHello;
  effective: Capability[] = [];
  sasConfirmedByAgent = false;
  /** 6-digit SAS (unformatted), set once the answer has been applied. */
  sas: string | null = null;
  private sasWaiters: Array<(s: string) => void> = [];

  private capsHandlers = new Set<(effective: Capability[], sasConfirmed: boolean) => void>();
  private chatHandlers = new Set<(text: string) => void>();
  private closeHandlers = new Set<() => void>();
  private errorHandlers = new Set<(e: AgentError, ctx: { id?: string; transferId?: string }) => void>();
  private sasHandlers = new Set<(sas: string) => void>();
  private trackHandlers = new Set<(stream: MediaStream) => void>();
  private screenChunkHandlers = new Set<(chunk: Uint8Array) => void>();
  private screenStopHandlers = new Set<(reason: ScreenStoppedReason) => void>();
  private screenStateHandlers = new Set<(s: { secureDesktop: boolean; locked: boolean }) => void>();
  private permissionHandlers = new Set<(p: PermissionEvent) => void>();
  private controlStopHandlers = new Set<(reason: string) => void>();
  private screenChannel?: RTCDataChannel;
  private inputChannel?: RTCDataChannel;
  private lastKeyframeRequest = 0;

  constructor(private readonly opts: AgentClientOptions) {
    this.newId = opts.newId ?? randomId;
  }

  // ------------------------------------------------------------- events
  onCaps(cb: (effective: Capability[], sasConfirmed: boolean) => void): Unsubscribe {
    this.capsHandlers.add(cb);
    return () => void this.capsHandlers.delete(cb);
  }
  onChat(cb: (text: string) => void): Unsubscribe {
    this.chatHandlers.add(cb);
    return () => void this.chatHandlers.delete(cb);
  }
  onClose(cb: () => void): Unsubscribe {
    this.closeHandlers.add(cb);
    return () => void this.closeHandlers.delete(cb);
  }
  /** Errors that no pending request claimed (for example a denied chat message). */
  onError(cb: (e: AgentError, ctx: { id?: string; transferId?: string }) => void): Unsubscribe {
    this.errorHandlers.add(cb);
    return () => void this.errorHandlers.delete(cb);
  }
  /** The remote screen (web endpoints, after the employee approved sharing). */
  onTrack(cb: (stream: MediaStream) => void): Unsubscribe {
    this.trackHandlers.add(cb);
    return () => void this.trackHandlers.delete(cb);
  }
  /** Raw binary messages of the `screen` channel (feed them to a ScreenDecoder). */
  onScreenChunk(cb: (chunk: Uint8Array) => void): Unsubscribe {
    this.screenChunkHandlers.add(cb);
    return () => void this.screenChunkHandlers.delete(cb);
  }
  onScreenStopped(cb: (reason: ScreenStoppedReason) => void): Unsubscribe {
    this.screenStopHandlers.add(cb);
    return () => void this.screenStopHandlers.delete(cb);
  }
  /** The UAC prompt or lock screen is (not) showing; it cannot be captured or controlled while it is. */
  onScreenState(cb: (s: { secureDesktop: boolean; locked: boolean }) => void): Unsubscribe {
    this.screenStateHandlers.add(cb);
    return () => void this.screenStateHandlers.delete(cb);
  }
  /** macOS: the employee has to allow Screen Recording or Accessibility. */
  onPermission(cb: (p: PermissionEvent) => void): Unsubscribe {
    this.permissionHandlers.add(cb);
    return () => void this.permissionHandlers.delete(cb);
  }
  onControlStopped(cb: (reason: string) => void): Unsubscribe {
    this.controlStopHandlers.add(cb);
    return () => void this.controlStopHandlers.delete(cb);
  }
  onSas(cb: (sas: string) => void): Unsubscribe {
    this.sasHandlers.add(cb);
    if (this.sas) cb(this.sas);
    return () => void this.sasHandlers.delete(cb);
  }
  waitForSas(timeoutMs = 20_000): Promise<string> {
    if (this.sas) return Promise.resolve(this.sas);
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new AgentError("timeout", "SAS not available")), timeoutMs);
      this.sasWaiters.push((s) => (clearTimeout(t), resolve(s)));
    });
  }
  formattedSas(): string | null {
    return this.sas ? formatSas(this.sas) : null;
  }

  // --------------------------------------------------------- connection
  /** Creates the peer connection and the ctl channel, sends the offer, resolves when the agent's hello arrives. */
  async connect(timeoutMs = 30_000): Promise<CtlHello> {
    if (this.pc || this.started) throw new Error("already connected");
    this.started = true;
    // Commit-before-reveal: no offer exists until the endpoint has committed to its DTLS fingerprint.
    // A relay therefore cannot tailor its certificate toward us to the fingerprint we are about to use.
    const committed = new Promise<string>((resolve, reject) => {
      const t = setTimeout(() => reject(new AgentError("timeout", "The employee's computer did not answer")), timeoutMs);
      this.commitWaiter = (c) => (clearTimeout(t), resolve(c));
    });
    this.opts.sendSignal({ type: "commit_request", to: "endpoint" });
    this.commitment = await committed;
    if (this.closed) throw new AgentError("session_ended", "Closed");
    // A brand-new certificate per round, made only now that the commitment is in: the console's fingerprint must
    // not exist (or be reusable from an earlier round) before the endpoint has committed (review N4). Browsers
    // implement generateCertificate; Node's polyfill does not and makes a fresh one per connection itself.
    const config: RTCConfiguration = { iceServers: this.opts.iceServers ?? [] };
    const gen = (this.opts.RTCPeerConnection as unknown as { generateCertificate?: (a: object) => Promise<RTCCertificate> }).generateCertificate;
    if (typeof gen === "function") {
      try {
        config.certificates = [await gen.call(this.opts.RTCPeerConnection, { name: "ECDSA", namedCurve: "P-256" })];
      } catch {
        /* not supported here: the new connection creates its own certificate */
      }
    }
    const pc = new this.opts.RTCPeerConnection(config);
    this.pc = pc;
    pc.onicecandidate = (e) => {
      if (e.candidate && !this.closed) {
        const c = e.candidate;
        this.opts.sendSignal({
          type: "ice",
          to: "endpoint",
          candidate: { candidate: c.candidate, sdpMid: c.sdpMid ?? null, sdpMLineIndex: c.sdpMLineIndex ?? null },
        });
      }
    };
    pc.ondatachannel = (e) => this.onRemoteChannel(e.channel);
    pc.onconnectionstatechange = () => {
      if (pc.connectionState === "failed" || pc.connectionState === "closed" || pc.connectionState === "disconnected") this.fail("session_ended", "Peer connection closed");
    };
    if (this.opts.receiveVideo) {
      pc.addTransceiver("video", { direction: "recvonly" });
      pc.ontrack = (e) => {
        const stream = e.streams[0] ?? new MediaStream([e.track]);
        for (const cb of this.trackHandlers) cb(stream);
      };
    }
    const ctl = pc.createDataChannel("ctl", { ordered: true });
    this.ctl = ctl;
    ctl.onmessage = (e) => this.onCtlMessage(e.data);
    ctl.onclose = () => this.fail("session_ended", "Control channel closed");

    const hello = new Promise<void>((resolve, reject) => {
      this.helloWaiter = { resolve, reject };
    });
    const timer = setTimeout(() => this.helloWaiter?.reject(new AgentError("timeout", "The employee's computer did not answer")), timeoutMs);
    try {
      const offer = await pc.createOffer();
      await pc.setLocalDescription(offer);
      const sdp = pc.localDescription?.sdp ?? offer.sdp ?? "";
      this.localFp = extractFingerprint(sdp);
      if (!this.localFp) throw new AgentError("internal", "Local offer has no usable DTLS fingerprint");
      this.opts.sendSignal({ type: "offer", to: "endpoint", sdp });
      await hello;
    } finally {
      clearTimeout(timer);
    }
    return this.hello as CtlHello;
  }

  /** Feed `answer` and `ice` messages from the signaling socket here. */
  async handleSignal(msg: IncomingSignal): Promise<void> {
    const pc = this.pc;
    if (msg.type === "commit") {
      if (this.commitment === null && this.commitWaiter) {
        this.deviceSig = msg.deviceSig ?? null;
        const w = this.commitWaiter;
        this.commitWaiter = undefined;
        w(msg.commitment);
      }
      return;
    }
    if (!pc || this.closed) return;
    if (msg.type === "answer") {
      const remoteFp = extractFingerprint(msg.sdp);
      if (!remoteFp || !this.localFp) throw new AgentError("bad_request", "Answer has no usable DTLS fingerprint");
      if (this.remoteSet) return; // one answer per connection
      if (!this.commitment || !(await verifySasCommitment(this.commitment, remoteFp, msg.nonce))) {
        // The certificate in the answer is not the one the employee's computer committed to: someone
        // on the path swapped it. Refuse before any DTLS handshake can succeed.
        this.fail("sas_commitment_failed", "The answer does not match the employee computer's commitment; the connection was refused");
        return;
      }
      await pc.setRemoteDescription({ type: "answer", sdp: msg.sdp });
      this.remoteSet = true;
      this.sas = await computeSas(this.localFp, remoteFp);
      for (const c of this.queuedIce.splice(0)) await this.addIce(c);
      for (const cb of this.sasHandlers) cb(this.sas);
      for (const w of this.sasWaiters.splice(0)) w(this.sas);
    } else if (msg.type === "ice") {
      if (!this.remoteSet) this.queuedIce.push(msg.candidate);
      else await this.addIce(msg.candidate);
    }
  }

  private async addIce(c: IceCandidateInit): Promise<void> {
    try {
      await this.pc?.addIceCandidate({ candidate: c.candidate, sdpMid: c.sdpMid ?? null, sdpMLineIndex: c.sdpMLineIndex ?? null });
    } catch {
      /* a bad candidate must not break the session */
    }
  }

  close(): void {
    this.fail("session_ended", "Closed");
  }

  get isOpen(): boolean {
    return !this.closed && this.ctl?.readyState === "open";
  }

  private fail(code: ErrorCode, message: string): void {
    if (this.closed) return;
    this.closed = true;
    this.closeScreenChannel();
    this.closeInputChannel();
    const err = new AgentError(code, message);
    this.helloWaiter?.reject(err);
    for (const p of [...this.pending.values()]) p.reject(err);
    this.pending.clear();
    for (const s of this.sinks.values()) {
      s.closed = true;
      for (const w of s.waiters.splice(0)) w();
    }
    try {
      this.pc?.close();
    } catch {
      /* already closed */
    }
    for (const cb of this.closeHandlers) cb();
  }

  // ---------------------------------------------------------- ctl in/out
  private sendCtl(req: CtlRequest): void {
    const text = JSON.stringify(req);
    if (new TextEncoder().encode(text).length > LIMITS.ctlMessageBytes) throw new AgentError("too_large", "Message is too large");
    if (!this.ctl || this.ctl.readyState !== "open") throw new AgentError("session_ended", "Not connected to the employee's computer");
    this.ctl.send(text);
  }

  private onCtlMessage(data: unknown): void {
    if (typeof data !== "string") return;
    const json = parseJsonText(data, LIMITS.ctlMessageBytes);
    if (!json.ok) return;
    const parsed = parseCtlEvent(json.value);
    if (!parsed.ok) return;
    const ev = parsed.value;
    switch (ev.t) {
      case "hello":
        this.hello = ev;
        this.effective = ev.effective;
        this.sasConfirmedByAgent = ev.sasConfirmed;
        this.helloWaiter?.resolve();
        return;
      case "caps":
        this.effective = ev.effective;
        this.sasConfirmedByAgent = ev.sasConfirmed;
        for (const cb of this.capsHandlers) cb(ev.effective, ev.sasConfirmed);
        return;
      case "chat":
        for (const cb of this.chatHandlers) cb(ev.text);
        return;
      case "screen.stopped":
        this.closeScreenChannel();
        for (const cb of this.screenStopHandlers) cb(ev.reason);
        return;
      case "screen.state":
        for (const cb of this.screenStateHandlers) cb({ secureDesktop: ev.secureDesktop, locked: ev.locked });
        return;
      case "permission":
        for (const cb of this.permissionHandlers) cb(ev);
        return;
      case "control.stopped":
        this.closeInputChannel();
        for (const cb of this.controlStopHandlers) cb(ev.reason);
        return;
      default:
        break;
    }
    const key = "id" in ev && ev.id ? ev.id : undefined;
    const tid = "transferId" in ev && ev.transferId ? ev.transferId : undefined;
    let handled = false;
    for (const [k, p] of [...this.pending]) {
      if ((key !== undefined || tid !== undefined) && p.onEvent(ev)) {
        this.pending.delete(k);
        handled = true;
      }
    }
    if (!handled && ev.t === "error") {
      const e = new AgentError(ev.code, ev.message);
      for (const cb of this.errorHandlers) cb(e, { id: ev.id, transferId: ev.transferId });
    }
  }

  private request<T>(id: string, req: CtlRequest, onEvent: (ev: CtlEvent, resolve: (v: T) => void, reject: (e: unknown) => void) => boolean, timeoutMs: number): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new AgentError("timeout", "No answer from the employee's computer"));
      }, timeoutMs);
      const done = (fn: () => void) => () => {
        clearTimeout(timer);
        fn();
      };
      this.pending.set(id, {
        resolve: (v) => done(() => resolve(v as T))(),
        reject: (e) => done(() => reject(e))(),
        onEvent: (ev) => {
          const finished = onEvent(
            ev,
            (v) => done(() => resolve(v))(),
            (e) => done(() => reject(e))(),
          );
          return finished;
        },
      });
      try {
        this.sendCtl(req);
      } catch (err) {
        this.pending.delete(id);
        clearTimeout(timer);
        reject(err);
      }
    });
  }

  private isErrorFor(ev: CtlEvent, id?: string, transferId?: string): ev is Extract<CtlEvent, { t: "error" }> {
    return ev.t === "error" && ((id !== undefined && ev.id === id) || (transferId !== undefined && ev.transferId === transferId));
  }

  // ------------------------------------------------- screen and control
  private closeScreenChannel(): void {
    try {
      this.screenChannel?.close();
    } catch {
      /* already closed */
    }
    this.screenChannel = undefined;
  }
  private closeInputChannel(): void {
    try {
      this.inputChannel?.close();
    } catch {
      /* already closed */
    }
    this.inputChannel = undefined;
  }

  async screenDisplays(timeoutMs = 10_000): Promise<ScreenDisplay[]> {
    const id = this.newId();
    return this.request<ScreenDisplay[]>(
      id,
      { t: "screen.displays", id },
      (ev, resolve, reject) => {
        if (ev.t === "screen.displays" && ev.id === id) return resolve(ev.displays), true;
        if (this.isErrorFor(ev, id)) return reject(new AgentError(ev.code, ev.message)), true;
        return false;
      },
      timeoutMs,
    );
  }

  /**
   * Starts the screen view: asks the agent, and once it says `screen.started` creates the `screen` channel (the
   * console creates it, design 3.4). Resolves when the channel is open. Frames arrive through `onScreenChunk`.
   */
  async startScreen(opts: { display?: number; maxFps?: number; maxWidth?: number; codecs?: Array<"h264" | "jpeg">; timeoutMs?: number } = {}): Promise<ScreenStarted> {
    const id = this.newId();
    const started = await this.request<ScreenStarted>(
      id,
      { t: "screen.start", id, display: opts.display ?? 0, maxFps: opts.maxFps ?? LIMITS.screenDefaultFps, maxWidth: opts.maxWidth ?? LIMITS.screenDefaultWidth, codecs: opts.codecs ?? ["h264", "jpeg"] },
      (ev, resolve, reject) => {
        if (ev.t === "screen.started" && ev.id === id) return resolve(ev), true;
        if (this.isErrorFor(ev, id)) return reject(new AgentError(ev.code, ev.message)), true;
        return false;
      },
      opts.timeoutMs ?? 20_000,
    );
    const pc = this.pc;
    if (!pc || this.closed) throw new AgentError("session_ended", "Closed");
    this.closeScreenChannel();
    const ch = pc.createDataChannel("screen", { ordered: true });
    ch.binaryType = "arraybuffer";
    ch.onmessage = (e) => {
      if (typeof e.data === "string") return;
      const bytes = e.data instanceof ArrayBuffer ? new Uint8Array(e.data.slice(0)) : ArrayBuffer.isView(e.data) ? new Uint8Array(e.data.buffer, e.data.byteOffset, e.data.byteLength).slice() : undefined;
      if (bytes) for (const cb of this.screenChunkHandlers) cb(bytes);
    };
    this.screenChannel = ch;
    if (ch.readyState !== "open") {
      await new Promise<void>((resolve, reject) => {
        const t = setTimeout(() => reject(new AgentError("timeout", "The screen channel did not open")), opts.timeoutMs ?? 20_000);
        ch.onopen = () => (clearTimeout(t), resolve());
        ch.onclose = () => (clearTimeout(t), reject(new AgentError("session_ended", "The screen channel closed")));
      });
    }
    return started;
  }

  stopScreen(): void {
    const id = this.newId();
    try {
      this.sendCtl({ t: "screen.stop", id });
    } catch {
      /* already closed */
    }
    this.closeScreenChannel();
  }

  /** Asks for a new full picture. At most one request per 500 ms leaves this client (design review L4). */
  requestKeyframe(now: number = Date.now()): boolean {
    if (now - this.lastKeyframeRequest < 500) return false;
    this.lastKeyframeRequest = now;
    try {
      this.sendCtl({ t: "screen.keyframe" });
      return true;
    } catch {
      return false;
    }
  }

  setScreenQuality(maxFps: number, maxWidth: number): void {
    this.sendCtl({ t: "screen.quality", maxFps, maxWidth });
  }

  /** Asks to control the screen; opens the `input` channel once the agent confirms. Needs the screen view first. */
  async startControl(timeoutMs = 20_000): Promise<void> {
    const id = this.newId();
    await this.request<void>(
      id,
      { t: "control.start", id },
      (ev, resolve, reject) => {
        if (ev.t === "control.started" && ev.id === id) return resolve(), true;
        if (this.isErrorFor(ev, id)) return reject(new AgentError(ev.code, ev.message)), true;
        return false;
      },
      timeoutMs,
    );
    const pc = this.pc;
    if (!pc || this.closed) throw new AgentError("session_ended", "Closed");
    this.closeInputChannel();
    const ch = pc.createDataChannel("input", { ordered: true });
    this.inputChannel = ch;
    if (ch.readyState !== "open") {
      await new Promise<void>((resolve, reject) => {
        const t = setTimeout(() => reject(new AgentError("timeout", "The input channel did not open")), timeoutMs);
        ch.onopen = () => (clearTimeout(t), resolve());
        ch.onclose = () => (clearTimeout(t), reject(new AgentError("session_ended", "The input channel closed")));
      });
    }
  }

  stopControl(): void {
    try {
      this.sendCtl({ t: "control.stop", id: this.newId() });
    } catch {
      /* already closed */
    }
    this.closeInputChannel();
  }

  get controlOpen(): boolean {
    return this.inputChannel?.readyState === "open";
  }

  /**
   * Sends one input event. It is checked here with the same schema the agent uses; false when it is refused or
   * there is no open `input` channel. Mouse moves are dropped (not queued) when the channel is backed up.
   */
  sendInput(event: InputEvent): boolean {
    const ch = this.inputChannel;
    if (!ch || ch.readyState !== "open") return false;
    const n = normalizeInput(event);
    if (!n.ok) return false;
    if (n.value.kind === "mouse_move" && ch.bufferedAmount > 64 * 1024) return false;
    ch.send(JSON.stringify(n.value));
    return true;
  }

  // --------------------------------------------------------- operations
  async sysinfo(timeoutMs = 30_000): Promise<SystemInfo> {
    const id = this.newId();
    return this.request<SystemInfo>(
      id,
      { t: "sysinfo.get", id },
      (ev, resolve, reject) => {
        if (ev.t === "sysinfo.result" && ev.id === id) return resolve(ev.info), true;
        if (this.isErrorFor(ev, id)) return reject(new AgentError(ev.code, ev.message)), true;
        return false;
      },
      timeoutMs,
    );
  }

  exec(shell: ShellKind, command: string, opts: { timeoutMs?: number; onOutput?: (stream: "stdout" | "stderr", data: string, seq: number) => void; onStarted?: () => void } = {}): ShellHandle {
    const id = this.newId();
    const wait = (opts.timeoutMs ?? LIMITS.shellDefaultTimeoutMs) + 15_000;
    const done = this.request<ShellResult>(
      id,
      { t: "shell.exec", id, shell, command, ...(opts.timeoutMs ? { timeoutMs: opts.timeoutMs } : {}) },
      (ev, resolve, reject) => {
        if (ev.t === "shell.started" && ev.id === id) return opts.onStarted?.(), false;
        if (ev.t === "shell.output" && ev.id === id) return opts.onOutput?.(ev.stream, ev.data, ev.seq), false;
        if (ev.t === "shell.exit" && ev.id === id) {
          return resolve({ exitCode: ev.exitCode, signal: ev.signal, timedOut: ev.timedOut, truncated: ev.truncated, durationMs: ev.durationMs }), true;
        }
        if (this.isErrorFor(ev, id)) return reject(new AgentError(ev.code, ev.message)), true;
        return false;
      },
      wait,
    );
    return {
      id,
      done,
      cancel: () => {
        try {
          this.sendCtl({ t: "shell.cancel", id });
        } catch {
          /* already closed */
        }
      },
    };
  }

  /** Sends text as-is on the ctl channel. For protocol tests only. */
  sendRaw(text: string): void {
    if (!this.ctl || this.ctl.readyState !== "open") throw new AgentError("session_ended", "Not connected");
    this.ctl.send(text);
  }

  /** Unattended sessions: tell the computer the console verified its device signature (it may then skip the typed code). */
  sendDeviceVerified(): void {
    this.sendCtl({ t: "device_verified" });
  }

  chat(text: string): void {
    this.sendCtl({ t: "chat", id: this.newId(), text });
  }

  cancelTransfer(transferId: string): void {
    this.sendCtl({ t: "file.cancel", transferId });
  }

  /** Sends a file: hash with WebCrypto, offer, wait for ready, stream 16 KiB chunks, wait for the agent's verified save. */
  async push(name: string, data: Uint8Array, opts: { onProgress?: (sent: number, total: number) => void; timeoutMs?: number } = {}): Promise<{ transferId: string; savedAs: string; sha256: string }> {
    const id = this.newId();
    const transferId = this.newId();
    const sha256 = await sha256Hex(data);
    const timeoutMs = opts.timeoutMs ?? 60_000;
    let ready!: (chunk: number) => void;
    let fail!: (e: unknown) => void;
    const readyP = new Promise<number>((res, rej) => ((ready = res), (fail = rej)));
    const doneP = new Promise<{ savedAs: string; sha256: string }>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new AgentError("timeout", "Transfer timed out"));
      }, timeoutMs + data.length / 50_000);
      this.pending.set(id, {
        resolve: () => undefined,
        reject: (e) => (clearTimeout(timer), fail(e), reject(e)),
        onEvent: (ev) => {
          if (ev.t === "file.push.ready" && ev.id === id) return ready(ev.chunkBytes), false;
          if (ev.t === "file.push.done" && ev.transferId === transferId) return clearTimeout(timer), resolve({ savedAs: ev.savedAs, sha256: ev.sha256 }), true;
          if (this.isErrorFor(ev, id, transferId)) {
            clearTimeout(timer);
            const e = new AgentError(ev.code, ev.message);
            fail(e);
            reject(e);
            return true;
          }
          return false;
        },
      });
    });
    doneP.catch(() => undefined);
    readyP.catch(() => undefined);
    try {
      this.sendCtl({ t: "file.push.offer", id, transferId, name, size: data.length, sha256 });
    } catch (err) {
      this.pending.delete(id);
      throw err;
    }
    const chunkBytes = Math.min(await readyP, LIMITS.fileChunkBytes);
    const channel = this.pc!.createDataChannel(`file:${transferId}`, { ordered: true });
    channel.binaryType = "arraybuffer";
    try {
      await this.channelOpen(channel, 15_000);
      channel.bufferedAmountLowThreshold = LOW;
      for (let off = 0; off < data.length; off += chunkBytes) {
        if (this.closed) throw new AgentError("session_ended", "Connection closed");
        await this.drain(channel, HIGH);
        // slice() copies, so the caller's buffer is never aliased by the transport
        channel.send(data.slice(off, Math.min(off + chunkBytes, data.length)));
        opts.onProgress?.(Math.min(off + chunkBytes, data.length), data.length);
      }
      if (data.length === 0) opts.onProgress?.(0, 0);
      const r = await doneP;
      return { transferId, ...r };
    } catch (err) {
      if (!this.closed) {
        try {
          this.sendCtl({ t: "file.cancel", transferId });
        } catch {
          /* ignore */
        }
      }
      this.pending.delete(id);
      throw err;
    } finally {
      await this.drain(channel, 0, 2000).catch(() => undefined);
      channel.close();
    }
  }

  /** Requests a file. The agent asks the employee; resolves with verified bytes. */
  async pull(path: string, opts: { onProgress?: (received: number, total: number) => void; approvalTimeoutMs?: number } = {}): Promise<PullResult> {
    const id = this.newId();
    const offer = await this.request<Extract<CtlEvent, { t: "file.pull.offer" }>>(
      id,
      { t: "file.pull.request", id, path },
      (ev, resolve, reject) => {
        if (ev.t === "file.pull.offer" && ev.id === id) return resolve(ev), true;
        if (this.isErrorFor(ev, id)) return reject(new AgentError(ev.code, ev.message)), true;
        return false;
      },
      opts.approvalTimeoutMs ?? 120_000,
    );
    if (offer.size > LIMITS.hardMaxFileBytes) {
      this.cancelTransfer(offer.transferId);
      throw new AgentError("too_large", "File is too large");
    }
    const sink = await this.sinkFor(offer.transferId, 20_000);
    sink.buffer = new Uint8Array(offer.size);
    sink.size = offer.size;
    sink.onProgress = (n) => opts.onProgress?.(n, offer.size);
    // Replay anything that arrived before the offer.
    for (const c of sink.early.splice(0)) this.acceptChunk(sink, c);
    // The agent may also fail mid-transfer.
    let ctlError: AgentError | undefined;
    this.pending.set(`pull:${offer.transferId}`, {
      resolve: () => undefined,
      reject: () => undefined,
      onEvent: (ev) => {
        if (this.isErrorFor(ev, undefined, offer.transferId)) {
          ctlError = new AgentError(ev.code, ev.message);
          for (const w of sink.waiters.splice(0)) w();
          return true;
        }
        return false;
      },
    });
    try {
      const deadline = Date.now() + 60_000 + offer.size / 20_000;
      while (sink.bytes < offer.size && !sink.closed && !ctlError && !sink.overflow) {
        if (Date.now() > deadline) throw new AgentError("timeout", "Transfer timed out");
        await new Promise<void>((res) => {
          sink.waiters.push(res);
          setTimeout(res, 500);
        });
      }
      if (ctlError) throw ctlError;
      if (sink.overflow) throw new AgentError("too_large", "The employee's computer sent more data than announced");
      if (sink.bytes < offer.size) throw new AgentError("session_ended", "Transfer interrupted");
      const digest = await sha256Hex(sink.buffer);
      if (digest !== offer.sha256) throw new AgentError("hash_mismatch", "The received file does not match its checksum; it was discarded");
      return { name: offer.name, size: offer.size, sha256: digest, data: sink.buffer };
    } catch (err) {
      sink.buffer = undefined;
      if (!this.closed) {
        try {
          this.sendCtl({ t: "file.cancel", transferId: offer.transferId });
        } catch {
          /* ignore */
        }
      }
      throw err;
    } finally {
      this.pending.delete(`pull:${offer.transferId}`);
      this.sinks.delete(`file:${offer.transferId}`);
      try {
        sink.channel.close();
      } catch {
        /* ignore */
      }
    }
  }

  // ------------------------------------------------------ file channels
  private onRemoteChannel(channel: RTCDataChannel): void {
    if (!channel.label.startsWith("file:")) {
      channel.close();
      return;
    }
    channel.binaryType = "arraybuffer";
    const sink: FileSink = { label: channel.label, channel, bytes: 0, early: [], closed: false, waiters: [], overflow: false };
    this.sinks.set(channel.label, sink);
    channel.onmessage = (e) => {
      const d = e.data as unknown;
      let chunk: Uint8Array | undefined;
      // Copy on arrival: the channel may reuse the delivered buffer while the chunk waits in a queue (review L3).
      if (d instanceof ArrayBuffer) chunk = new Uint8Array(d.slice(0));
      else if (ArrayBuffer.isView(d)) chunk = new Uint8Array(d.buffer, d.byteOffset, d.byteLength).slice();
      if (!chunk) return;
      if (!sink.buffer) {
        // Before file.pull.offer: keep it, but never more than a sane amount.
        sink.bytes += chunk.length;
        if (sink.bytes > LIMITS.hardMaxFileBytes) sink.overflow = true;
        else sink.early.push(chunk.slice());
        return;
      }
      this.acceptChunk(sink, chunk);
    };
    channel.onclose = () => {
      sink.closed = true;
      for (const w of sink.waiters.splice(0)) w();
    };
  }

  private acceptChunk(sink: FileSink, chunk: Uint8Array): void {
    if (!sink.buffer || sink.size === undefined) return;
    // `bytes` already includes early chunks counted before the offer arrived; recompute from the buffer.
    const written = sink.written ?? 0;
    if (written + chunk.length > sink.size) {
      sink.overflow = true;
    } else {
      sink.buffer.set(chunk, written);
      sink.written = written + chunk.length;
    }
    sink.bytes = sink.written ?? written;
    sink.onProgress?.(sink.bytes);
    for (const w of sink.waiters.splice(0)) w();
  }

  private async sinkFor(transferId: string, timeoutMs: number): Promise<FileSink> {
    const label = `file:${transferId}`;
    const end = Date.now() + timeoutMs;
    for (;;) {
      const s = this.sinks.get(label);
      if (s) {
        s.written = 0;
        s.bytes = 0;
        return s;
      }
      if (this.closed) throw new AgentError("session_ended", "Connection closed");
      if (Date.now() > end) throw new AgentError("timeout", "The file channel did not open");
      await new Promise((r) => setTimeout(r, 20));
    }
  }

  private channelOpen(ch: RTCDataChannel, timeoutMs: number): Promise<void> {
    if (ch.readyState === "open") return Promise.resolve();
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new AgentError("timeout", "The file channel did not open")), timeoutMs);
      ch.onopen = () => (clearTimeout(t), resolve());
      ch.onclose = () => (clearTimeout(t), reject(new AgentError("session_ended", "File channel closed")));
    });
  }

  /** Wait until bufferedAmount <= level (backpressure). */
  private async drain(ch: RTCDataChannel, level: number, maxMs = 60_000): Promise<void> {
    const end = Date.now() + maxMs;
    while (ch.bufferedAmount > level) {
      if (ch.readyState !== "open") throw new AgentError("session_ended", "File channel closed");
      if (Date.now() > end) throw new AgentError("timeout", "File channel is stuck");
      await new Promise<void>((res) => {
        const t = setTimeout(res, 25);
        ch.addEventListener(
          "bufferedamountlow",
          () => {
            clearTimeout(t);
            res();
          },
          { once: true },
        );
      });
    }
  }
}
