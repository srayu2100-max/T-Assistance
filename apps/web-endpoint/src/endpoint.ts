import {
  LIMITS,
  computeSas,
  computeSasCommitment,
  extractFingerprint,
  SasRoundLimiter,
  newSasNonce,
  type SasRoundLimits,
  parseCtlRequest,
  parseJsonText,
  parseServerToClient,
  sanitizeForDisplay,
  type Capability,
  type ClientToServer,
  type CtlEvent,
  type ErrorCode,
  type IceCandidateInit,
  type OpAuthorize,
  type ServerToClient,
  type VerifiedTechnician,
} from "@t-assistance/protocol";
import { createBrowserDtlsIdentity, type DtlsIdentity } from "./dtls.js";
import { generateDeviceKey, signHello, type DeviceKey } from "./crypto.js";
import { TalioTransport, type SignalLink } from "./talio-transport.js";
import { ConsentModel, bannerText, buildJoinRequest, webCapabilities } from "./model.js";

export interface EndpointDeps {
  /** Base URL of the session service, no trailing slash; "" means the page's own origin. */
  baseUrl: string;
  fetchFn: typeof fetch;
  WebSocketCtor: typeof WebSocket;
  /** The company's tenant key. When set, the endpoint talks to the talio-tassist function over HTTP (T1) instead of a WebSocket; `baseUrl` is then the function's URL. */
  tenant?: string;
  RTCPeerConnection: new (config?: RTCConfiguration) => RTCPeerConnection;
  signalLossMs?: number;
  /** Creates the certificate committed to before an offer (tests inject a Node implementation). */
  createDtlsIdentity?: () => Promise<DtlsIdentity>;
  /** Overrides the commit/offer round limits (tests); defaults come from LIMITS. */
  sasRoundLimits?: Partial<SasRoundLimits>;
}

export interface ApprovalRequest {
  participantId: string;
  technician: VerifiedTechnician;
  requested: Capability[];
}

export type EndpointEvent =
  | { type: "change" }
  | { type: "request"; request: ApprovalRequest }
  /** Ask the employee to TYPE the code the technician reads out. The code itself is never shown here. */
  | { type: "sas"; participantId: string; name: string }
  | { type: "chat"; from: "technician" | "me"; name: string; text: string }
  | { type: "notice"; text: string; level: "info" | "warning" }
  | { type: "ended"; reason: string };

export class JoinFailure extends Error {}

interface Peer {
  pc: RTCPeerConnection;
  ctl?: RTCDataChannel;
  video?: RTCRtpTransceiver;
  /** Digits the employee has to type. */
  sas?: string;
  /** The employee typed it correctly. */
  sasOk?: boolean;
}

function clean(t: VerifiedTechnician): VerifiedTechnician {
  return {
    displayName: sanitizeForDisplay(t.displayName, LIMITS.displayNameChars),
    ...(t.account ? { account: sanitizeForDisplay(t.account, LIMITS.shortTextChars) } : {}),
    ...(t.company ? { company: sanitizeForDisplay(t.company, LIMITS.shortTextChars) } : {}),
    ...(t.email ? { email: sanitizeForDisplay(t.email, LIMITS.shortTextChars) } : {}),
    ...(t.department ? { department: sanitizeForDisplay(t.department, LIMITS.shortTextChars) } : {}),
    teams: t.teams.map((x) => sanitizeForDisplay(x, LIMITS.shortTextChars)),
  };
}

/**
 * The browser endpoint (design 1, M10): joins with a code, shows the verified technician, and shares the
 * screen only after the employee approves, with a banner for as long as it is shared. It never runs
 * commands or touches files; chat goes over the same ctl data channel as the agent's.
 */
export class WebEndpoint {
  readonly model = new ConsentModel();
  private key?: DeviceKey;
  private sessionId = "";
  private token = "";
  private ws?: WebSocket;
  private tlink?: SignalLink;
  private tt?: TalioTransport;
  private connected = false;
  private ended = false;
  private lossTimer?: ReturnType<typeof setTimeout>;
  private welcome?: { resolve(): void; reject(e: unknown): void };
  private iceServers: RTCIceServer[] = [];
  private screen?: MediaStream;
  private readonly peers = new Map<string, Peer>();
  private readonly names = new Map<string, VerifiedTechnician>();
  private readonly pendingOps = new Map<string, (r: { ok: boolean; reason?: ErrorCode }) => void>();
  private readonly handlers = new Set<(e: EndpointEvent) => void>();
  private offerChain: Promise<unknown> = Promise.resolve();
  private readonly commits = new Map<string, { identity: DtlsIdentity; nonce: string }>();
  private readonly sasFailures = new Map<string, number>();
  private readonly sasRounds: SasRoundLimiter;
  private readonly heldChat = new Map<string, Array<{ text: string; id: string }>>();
  technician?: VerifiedTechnician;
  requested: Capability[] = [];

  constructor(private readonly d: EndpointDeps) {
    this.sasRounds = new SasRoundLimiter(d.sasRoundLimits);
  }

  on(cb: (e: EndpointEvent) => void): () => void {
    this.handlers.add(cb);
    return () => this.handlers.delete(cb);
  }
  private emit(e: EndpointEvent): void {
    for (const h of this.handlers) h(e);
  }

  get isEnded(): boolean {
    return this.ended;
  }
  get sharing(): boolean {
    return this.model.screenActive;
  }
  banner(): string {
    return bannerText(this.model.viewers());
  }

  // --------------------------------------------------------------------- join
  async join(codeInput: string): Promise<{ technician: VerifiedTechnician; requested: Capability[] }> {
    this.key = await generateDeviceKey();
    const body = buildJoinRequest(codeInput, this.key.publicJwk);
    if (!body) throw new JoinFailure("The code has 9 digits.");
    if (this.d.tenant) this.tt = new TalioTransport({ serverUrl: this.d.baseUrl, tenant: this.d.tenant }, () => this.key?.privateKey, this.d.fetchFn);
    let res: Response;
    try {
      if (this.tt) { const o = await this.tt.join({ code: (body as any).code, endpoint: (body as any).endpoint, deviceKey: (body as any).deviceKey }); res = new Response(JSON.stringify(o.body ?? {}), { status: o.status }); }
      else res = await this.d.fetchFn(`${this.d.baseUrl}/sessions/join`, {
        method: "POST",
        credentials: "same-origin",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
    } catch {
      throw new JoinFailure("Could not reach the support server.");
    }
    if (res.status === 404) throw new JoinFailure("That code is not valid, has expired, or was already used.");
    if (res.status === 429) throw new JoinFailure("Too many attempts. Wait a few minutes and try again.");
    if (!res.ok) throw new JoinFailure(`The support server refused the request (${res.status}).`);
    const j = (await res.json()) as { sessionId: string; endpointToken: string; technician: VerifiedTechnician; requested: Capability[] };
    if (typeof j.sessionId !== "string" || typeof j.endpointToken !== "string") throw new JoinFailure("Unexpected answer from the support server.");
    this.sessionId = j.sessionId;
    this.token = j.endpointToken;
    this.technician = clean(j.technician);
    this.requested = webCapabilities(j.requested);
    try {
      if (this.tt) { this.tt.setSession(this.sessionId, this.token); const l = await this.tt.iceServers(); if (Array.isArray(l)) this.iceServers = l as RTCIceServer[]; }
      else {
        const ice = await this.d.fetchFn(`${this.d.baseUrl}/sessions/${encodeURIComponent(this.sessionId)}/ice-servers`, { headers: { authorization: `Bearer ${this.token}` } });
        if (ice.ok) this.iceServers = ((await ice.json()) as { iceServers: RTCIceServer[] }).iceServers ?? [];
      }
    } catch {
      /* direct connections only */
    }
    return { technician: this.technician, requested: this.requested };
  }

  // ---------------------------------------------------------------- signaling
  connect(): Promise<void> {
    if (this.tt) {
      const tt = this.tt;
      return new Promise<void>((resolve, reject) => {
        this.welcome = { resolve, reject };
        tt.connect({
          onMessage: (m) => void this.onSignal(m).catch(() => undefined),
          onInvalid: () => undefined,
          onClose: () => { this.tlink = undefined; this.onClosed(); },
        }).then((l) => { this.tlink = l; }, () => reject(new JoinFailure("The support server closed the connection.")));
      });
    }
    return new Promise<void>((resolve, reject) => {
      const base = this.d.baseUrl || `${location.protocol}//${location.host}`;
      const url = base.replace(/^http/, "ws") + "/signal";
      const ws = new this.d.WebSocketCtor(url);
      this.ws = ws;
      this.welcome = { resolve, reject };
      ws.onmessage = (e) => {
        if (typeof e.data !== "string") return;
        const json = parseJsonText(e.data, LIMITS.wsMaxPayloadBytes);
        const msg = json.ok ? parseServerToClient(json.value) : null;
        if (msg?.ok) void this.onSignal(msg.value).catch(() => undefined);
      };
      ws.onclose = () => {
        if (this.ws !== ws) return;
        this.ws = undefined;
        if (!this.connected) reject(new JoinFailure("The support server closed the connection."));
        this.onClosed();
      };
      ws.onerror = () => undefined;
    });
  }

  private send(m: ClientToServer): boolean {
    if (this.tt) return this.tlink ? this.tlink.send(m) : false;
    if (!this.ws || this.ws.readyState !== 1) return false;
    this.ws.send(JSON.stringify(m));
    return true;
  }

  private onClosed(): void {
    if (this.ended) return;
    this.connected = false;
    for (const [id, r] of this.pendingOps) {
      r({ ok: false, reason: "not_authorized_by_server" });
      this.pendingOps.delete(id);
    }
    this.emit({ type: "notice", level: "warning", text: "Lost the connection to the support server." });
    if (!this.lossTimer) this.lossTimer = setTimeout(() => void this.end("connection lost"), this.d.signalLossMs ?? LIMITS.agentSignalLossSeconds * 1000);
    const retry = () => {
      if (this.ended || this.connected) return;
      this.connect().catch(() => setTimeout(retry, 1000));
    };
    setTimeout(retry, 1000);
  }

  private async onSignal(m: ServerToClient): Promise<void> {
    if (this.ended) return;
    switch (m.type) {
      case "challenge": {
        const proof = await signHello((this.key as DeviceKey).privateKey, this.sessionId, m.nonce);
        this.send({ type: "hello", as: "endpoint", sessionId: this.sessionId, token: this.token, proof });
        return;
      }
      case "welcome":
        this.connected = true;
        if (this.lossTimer) clearTimeout(this.lossTimer);
        this.lossTimer = undefined;
        for (const p of m.session.participants) this.names.set(p.id, clean(p.technician));
        this.welcome?.resolve();
        this.emit({ type: "change" });
        return;
      case "session":
        for (const p of m.session.participants) {
          this.names.set(p.id, clean(p.technician));
          if (["left", "removed", "rejected"].includes(p.state)) this.drop(p.id);
        }
        this.emit({ type: "change" });
        return;
      case "participant_request": {
        const t = clean(m.technician);
        this.names.set(m.participant.id, t);
        this.emit({ type: "request", request: { participantId: m.participant.id, technician: t, requested: webCapabilities(m.requested) } });
        return;
      }
      case "consent_request": {
        const t = this.names.get(m.participantId);
        if (t) this.emit({ type: "request", request: { participantId: m.participantId, technician: t, requested: webCapabilities(m.requested) } });
        return;
      }
      case "commit_request":
        this.offerChain = this.offerChain.then(() => this.onCommitRequest(m.from)).catch(() => undefined);
        return;
      case "offer":
        this.offerChain = this.offerChain.then(() => this.onOffer(m.from, m.sdp)).catch(() => undefined);
        return;
      case "ice":
        await this.peers.get(m.from)?.pc.addIceCandidate({ candidate: m.candidate.candidate, sdpMid: m.candidate.sdpMid ?? null, sdpMLineIndex: m.candidate.sdpMLineIndex ?? null }).catch(() => undefined);
        return;
      case "op_authorized": {
        const r = this.pendingOps.get(m.opId);
        if (r) {
          this.pendingOps.delete(m.opId);
          r({ ok: m.ok, reason: m.reason });
        }
        return;
      }
      case "participant_gone":
        this.drop(m.participantId);
        this.emit({ type: "change" });
        return;
      case "end":
        await this.end(m.reason, false);
        return;
      case "ping":
        this.send({ type: "pong" });
        return;
      default:
        return;
    }
  }

  // ----------------------------------------------------------------- consent
  /**
   * The employee pressed Allow. `screen` must come from getDisplayMedia() called inside that click
   * (a browser requirement and the reason the picker only appears after approval).
   */
  approve(participantId: string, granted: Capability[], screen?: MediaStream): void {
    const t = this.names.get(participantId);
    if (!t) return;
    const caps = webCapabilities(granted);
    if (caps.includes("view")) {
      if (!screen) caps.splice(caps.indexOf("view"), 1);
      else this.adoptScreen(screen);
    }
    if (caps.length === 0) return this.decline(participantId);
    this.model.approve(participantId, t, caps);
    this.model.screenActive = this.screen !== undefined && this.model.needsCapture();
    this.send({ type: "consent", participantId, granted: caps });
    this.emit({ type: "change" });
    void this.refreshPeer(participantId);
  }

  decline(participantId: string): void {
    this.model.remove(participantId);
    this.send({ type: "consent", participantId, granted: null });
    this.emit({ type: "change" });
  }

  private adoptScreen(stream: MediaStream): void {
    if (this.screen && this.screen !== stream) this.screen.getTracks().forEach((t) => t.stop());
    this.screen = stream;
    this.model.screenActive = true;
    for (const t of stream.getVideoTracks()) t.addEventListener("ended", () => void this.stopSharing());
  }

  /** Stop button, or the browser's own "stop sharing": end capture and remove `view` everywhere. */
  async stopSharing(): Promise<void> {
    this.screen?.getTracks().forEach((t) => t.stop());
    this.screen = undefined;
    for (const peer of this.peers.values()) await peer.video?.sender.replaceTrack(null).catch(() => undefined);
    const changed = this.model.revokeViewForAll();
    for (const pid of changed) {
      this.send({ type: "consent", participantId: pid, granted: this.model.grantedTo(pid) });
      this.sendCaps(pid); // the console clears its video and drops "View screen" from what it shows as allowed
    }
    this.emit({ type: "change" });
  }

  private drop(pid: string): void {
    this.model.remove(pid);
    this.commits.delete(pid);
    this.sasFailures.delete(pid);
    const p = this.peers.get(pid);
    this.peers.delete(pid);
    try {
      p?.pc.close();
    } catch {
      /* closed */
    }
    if (!this.model.needsCapture() && this.screen) {
      this.screen.getTracks().forEach((t) => t.stop());
      this.screen = undefined;
      this.model.screenActive = false;
    }
  }

  // -------------------------------------------------------------------- peers
  /** Commit to our certificate fingerprint before the technician creates an offer (see protocol/sas.ts). */
  private async onCommitRequest(pid: string): Promise<void> {
    if (this.model.grantedTo(pid).length === 0) return;
    // Rounds are rationed: each one is another chance for an interceptor's codes to collide (review N1).
    const round = this.sasRounds.take(pid);
    if (round === "too_fast") return; // a retry inside the minimum gap is ignored, not a mismatch
    if (round !== "ok") {
      this.commits.delete(pid);
      this.send({ type: "sas_result", participantId: pid, matched: false });
      this.failedSas(pid, `Too many security-check rounds (${round}).`);
      return;
    }
    const identity = await (this.d.createDtlsIdentity ?? createBrowserDtlsIdentity)();
    const nonce = newSasNonce();
    const commitment = await computeSasCommitment(identity.fingerprint, nonce);
    if (this.ended || this.model.grantedTo(pid).length === 0) return;
    this.commits.set(pid, { identity, nonce });
    this.send({ type: "commit", to: pid, commitment });
  }

  private async onOffer(pid: string, sdp: string): Promise<void> {
    if (this.model.grantedTo(pid).length === 0) return; // nothing is shown before the employee approved
    const remoteFp = extractFingerprint(sdp);
    if (!remoteFp) return;
    const commit = this.commits.get(pid);
    this.commits.delete(pid);
    if (!commit) return; // an offer without a prior commitment is never answered
    this.peers.get(pid)?.pc.close();
    const pc = new this.d.RTCPeerConnection({ iceServers: this.iceServers, ...commit.identity.rtcConfig });
    const peer: Peer = { pc };
    this.peers.set(pid, peer);
    pc.onicecandidate = (e) => {
      if (e.candidate) this.send({ type: "ice", to: pid, candidate: { candidate: e.candidate.candidate, sdpMid: e.candidate.sdpMid ?? null, sdpMLineIndex: e.candidate.sdpMLineIndex ?? null } as IceCandidateInit });
    };
    pc.ondatachannel = (e) => {
      if (e.channel.label !== "ctl" || peer.ctl) return e.channel.close();
      peer.ctl = e.channel;
      e.channel.onmessage = (m) => void this.onCtl(pid, m.data);
      const hello = () => this.ctlSend(pid, { t: "hello", agentVersion: "web", platform: "web", shells: [], effective: this.effective(pid), sasConfirmed: false, maxFileBytes: 0 });
      if (e.channel.readyState === "open") hello();
      else e.channel.onopen = hello;
    };
    await pc.setRemoteDescription({ type: "offer", sdp });
    peer.video = pc.getTransceivers().find((t) => t.receiver.track.kind === "video");
    if (peer.video) {
      peer.video.direction = "sendonly";
      const track = this.screen?.getVideoTracks()[0];
      if (track && this.model.mayView(pid)) await peer.video.sender.replaceTrack(track);
    }
    const answer = await pc.createAnswer();
    await pc.setLocalDescription(answer);
    const answerSdp = pc.localDescription?.sdp ?? answer.sdp ?? "";
    const localFp = extractFingerprint(answerSdp);
    if (localFp !== commit.identity.fingerprint) {
      peer.pc.close();
      this.peers.delete(pid);
      return;
    }
    this.send({ type: "answer", to: pid, sdp: answerSdp, nonce: commit.nonce });
    peer.sas = await computeSas(localFp, remoteFp);
    this.emit({ type: "sas", participantId: pid, name: this.names.get(pid)?.displayName ?? "the technician" });
  }

  private effective(pid: string): Capability[] {
    return this.model.grantedTo(pid).filter((c) => c !== "view" || this.model.mayView(pid));
  }

  /** The employee typed the code the technician read out. Anything but an exact match closes the connection. */
  confirmSas(participantId: string, typed: string): boolean {
    const peer = this.peers.get(participantId);
    const matched = !!peer?.sas && typed.replace(/\D/g, "") === peer.sas;
    this.send({ type: "sas_result", participantId, matched });
    if (matched) {
      if (peer) peer.sasOk = true;
      this.sasRounds.confirm(participantId);
      this.sendCaps(participantId); // the console shows "typed correctly" only when told
      const held = this.heldChat.get(participantId) ?? [];
      this.heldChat.delete(participantId);
      for (const m of held) void this.onCtl(participantId, JSON.stringify({ t: "chat", id: m.id, text: m.text }));
    } else {
      this.failedSas(participantId, "The security code did not match.");
    }
    this.emit({ type: "change" });
    return matched;
  }

  /** A wrong code or a suspected interception: close that peer; the second time removes the technician. */
  private failedSas(participantId: string, why: string): void {
    const peer = this.peers.get(participantId);
    const n = (this.sasFailures.get(participantId) ?? 0) + 1;
    this.sasFailures.set(participantId, n);
    peer?.pc.close();
    this.peers.delete(participantId);
    this.heldChat.delete(participantId);
    const remove = n >= LIMITS.sasMismatchesBeforeRemoval;
    this.emit({ type: "notice", level: "warning", text: `${why} ${remove ? "This technician was removed." : "The connection was closed."} Someone may be intercepting it; tell IT.` });
    if (remove) this.drop(participantId);
    this.emit({ type: "change" });
  }

  /** A grant changed after the peer exists (extra approval): attach or detach the track and tell the technician. */
  private async refreshPeer(pid: string): Promise<void> {
    const peer = this.peers.get(pid);
    if (!peer) return;
    const track = this.screen?.getVideoTracks()[0];
    await peer.video?.sender.replaceTrack(track && this.model.mayView(pid) ? track : null).catch(() => undefined);
    this.sendCaps(pid);
  }

  private sendCaps(pid: string): void {
    this.ctlSend(pid, { t: "caps", effective: this.effective(pid), sasConfirmed: this.peers.get(pid)?.sasOk === true });
  }

  // --------------------------------------------------------------------- chat
  private ctlSend(pid: string, ev: CtlEvent): void {
    const ch = this.peers.get(pid)?.ctl;
    if (ch && ch.readyState === "open") ch.send(JSON.stringify(ev));
  }

  private authorize(msg: Omit<OpAuthorize, "type">): Promise<{ ok: boolean; reason?: ErrorCode }> {
    if (!this.connected) return Promise.resolve({ ok: false, reason: "not_authorized_by_server" });
    return new Promise((resolve) => {
      const t = setTimeout(() => {
        this.pendingOps.delete(msg.opId);
        resolve({ ok: false, reason: "timeout" });
      }, LIMITS.opAuthorizeTimeoutMs);
      this.pendingOps.set(msg.opId, (r) => (clearTimeout(t), resolve(r)));
      this.send({ type: "op_authorize", ...msg });
    });
  }

  private async onCtl(pid: string, data: unknown): Promise<void> {
    const json = typeof data === "string" ? parseJsonText(data, LIMITS.ctlMessageBytes) : null;
    const req = json?.ok ? parseCtlRequest(json.value) : null;
    if (!req?.ok) return this.ctlSend(pid, { t: "error", code: "bad_request", message: "Unknown or invalid message" });
    const r = req.value;
    if (r.t !== "chat") return this.ctlSend(pid, { t: "error", ...("id" in r ? { id: r.id } : {}), code: "not_authorized_by_server", message: "The browser does not support this" });
    if (!this.model.mayChat(pid)) return this.ctlSend(pid, { t: "error", id: r.id, code: "not_granted", message: "The employee has not allowed chat" });
    if (!this.peers.get(pid)?.sasOk) {
      // Not before the code is confirmed (review N2): whoever is in the middle knows the code and could ask for it.
      const held = this.heldChat.get(pid) ?? [];
      if (held.length === 0) this.emit({ type: "notice", level: "info", text: "A chat message is waiting. It stays hidden until you have typed the security code correctly." });
      if (held.length < 20) held.push({ text: r.text, id: r.id });
      this.heldChat.set(pid, held);
      return;
    }
    const opId = crypto.randomUUID();
    const a = await this.authorize({ opId, participantId: pid, capability: "chat", op: "chat", summary: { op: "chat", direction: "to_endpoint", length: r.text.length } });
    if (!a.ok) return this.ctlSend(pid, { t: "error", id: r.id, code: a.reason ?? "not_authorized_by_server", message: "Not allowed" });
    this.emit({ type: "chat", from: "technician", name: this.names.get(pid)?.displayName ?? "Technician", text: sanitizeForDisplay(r.text, LIMITS.chatChars) });
    this.send({ type: "op_result", opId, outcome: "completed", detail: {} });
  }

  async sendChat(text: string): Promise<void> {
    const t = sanitizeForDisplay(text, LIMITS.chatChars).trim();
    if (!t) return;
    for (const pid of this.peers.keys()) {
      if (!this.model.mayChat(pid)) continue;
      const opId = crypto.randomUUID();
      const a = await this.authorize({ opId, participantId: pid, capability: "chat", op: "chat", summary: { op: "chat", direction: "to_technician", length: t.length } });
      if (!a.ok) continue;
      this.ctlSend(pid, { t: "chat", id: crypto.randomUUID(), text: t });
      this.send({ type: "op_result", opId, outcome: "completed", detail: {} });
    }
    this.emit({ type: "chat", from: "me", name: "You", text: t });
  }

  // ---------------------------------------------------------------------- end
  async end(reason = "ended by you", tellServer = true): Promise<void> {
    if (this.ended) return;
    this.ended = true;
    if (this.lossTimer) clearTimeout(this.lossTimer);
    this.screen?.getTracks().forEach((t) => t.stop());
    this.screen = undefined;
    this.model.screenActive = false;
    for (const p of this.peers.values()) {
      try {
        p.pc.close();
      } catch {
        /* closed */
      }
    }
    this.peers.clear();
    if (tellServer) this.send({ type: "end" });
    this.ws?.close(1000);
    void this.tlink?.close({ sendEnd: false });
    this.emit({ type: "ended", reason });
    this.emit({ type: "change" });
  }
}
