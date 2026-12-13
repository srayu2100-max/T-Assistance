import { LIMITS, computeSas, extractFingerprint, type IceCandidateInit } from "@t-assistance/protocol";
import type { PeerConnectionCtor } from "@t-assistance/rtc-client";
import type { DtlsIdentity } from "./dtls.js";
import type { ScreenSink } from "./ops/screen.js";

export interface PeerHandlers {
  onIce(participantId: string, candidate: IceCandidateInit): void;
  onCtlOpen(peer: Peer): void;
  onCtlMessage(peer: Peer, data: unknown): void;
  onFileChannel(peer: Peer, channel: RTCDataChannel): void;
  /** The console opened its `screen` channel (it creates it after `screen.started`). */
  onScreenChannel(peer: Peer, sink: ScreenSink): void;
  /** The console's `input` channel; text messages only. */
  onInputChannel(peer: Peer, channel: RTCDataChannel): void;
  onClosed(peer: Peer): void;
}

/**
 * One RTCPeerConnection per participant (design 6.4 item 24). Data channels are
 * accepted only on this connection, so a message can only ever be attributed to
 * the participant whose offer created it. The DTLS fingerprint in the offer is
 * recorded; libdatachannel verifies the handshake against it.
 */
export class Peer {
  private pc?: RTCPeerConnection;
  private ctl?: RTCDataChannel;
  private fileChannels = 0;
  private screen?: RTCDataChannel;
  private input?: RTCDataChannel;
  private closed = false;
  private remoteReady?: Promise<void>;
  remoteFingerprint: string | null = null;
  localFingerprint: string | null = null;
  sas: string | null = null;

  constructor(
    readonly participantId: string,
    private readonly rtc: PeerConnectionCtor,
    private readonly iceServers: RTCIceServer[],
    private readonly handlers: PeerHandlers,
    /** The certificate committed to before the offer arrived; the answer must carry exactly its fingerprint. */
    private readonly identity?: DtlsIdentity,
  ) {}

  get isClosed(): boolean {
    return this.closed;
  }
  get ctlOpen(): boolean {
    return !this.closed && this.ctl?.readyState === "open";
  }

  /** Apply the participant's offer and return our answer SDP plus the SAS. */
  async accept(offerSdp: string): Promise<{ answerSdp: string; sas: string }> {
    const remoteFp = extractFingerprint(offerSdp);
    if (!remoteFp) throw new Error("offer has no usable DTLS fingerprint");
    this.remoteFingerprint = remoteFp;
    const pc = new this.rtc({ iceServers: this.iceServers, ...(this.identity?.rtcConfig ?? {}) } as RTCConfiguration);
    this.pc = pc;
    pc.onicecandidate = (e) => {
      if (e.candidate && !this.closed) {
        const c = e.candidate;
        this.handlers.onIce(this.participantId, { candidate: c.candidate, sdpMid: c.sdpMid ?? null, sdpMLineIndex: c.sdpMLineIndex ?? null });
      }
    };
    pc.ondatachannel = (e) => this.onChannel(e.channel);
    pc.onconnectionstatechange = () => {
      if (pc.connectionState === "failed" || pc.connectionState === "closed") this.close();
    };
    this.remoteReady = pc.setRemoteDescription({ type: "offer", sdp: offerSdp });
    await this.remoteReady;
    const answer = await pc.createAnswer();
    await pc.setLocalDescription(answer);
    const answerSdp = pc.localDescription?.sdp ?? answer.sdp ?? "";
    const localFp = extractFingerprint(answerSdp);
    if (!localFp) throw new Error("answer has no usable DTLS fingerprint");
    if (this.identity && localFp !== this.identity.fingerprint) throw new Error("answer fingerprint differs from the committed one");
    this.localFingerprint = localFp;
    this.sas = await computeSas(localFp, remoteFp);
    return { answerSdp, sas: this.sas };
  }

  async addIce(c: IceCandidateInit): Promise<void> {
    if (!this.pc || this.closed) return;
    try {
      await this.remoteReady;
      await this.pc.addIceCandidate({ candidate: c.candidate, sdpMid: c.sdpMid ?? null, sdpMLineIndex: c.sdpMLineIndex ?? null });
    } catch {
      /* a bad candidate must not end the session */
    }
  }

  private onChannel(ch: RTCDataChannel): void {
    if (this.closed) return ch.close();
    if (ch.label === "ctl") {
      if (this.ctl) return ch.close();
      this.ctl = ch;
      ch.binaryType = "arraybuffer";
      ch.onmessage = (e) => this.handlers.onCtlMessage(this, e.data);
      ch.onclose = () => this.close();
      if (ch.readyState === "open") this.handlers.onCtlOpen(this);
      else ch.onopen = () => this.handlers.onCtlOpen(this);
      return;
    }
    // At most one `screen` and one `input` channel per participant (design 3.4).
    if (ch.label === "screen") {
      if (this.screen) return ch.close();
      this.screen = ch;
      ch.binaryType = "arraybuffer";
      ch.bufferedAmountLowThreshold = LIMITS.screenBufferLowWater;
      ch.onclose = () => {
        if (this.screen === ch) this.screen = undefined;
      };
      const sink: ScreenSink = {
        isOpen: () => !this.closed && ch.readyState === "open",
        bufferedAmount: () => ch.bufferedAmount,
        send: (d) => ch.send(d as unknown as ArrayBuffer),
      };
      if (ch.readyState === "open") this.handlers.onScreenChannel(this, sink);
      else ch.onopen = () => this.handlers.onScreenChannel(this, sink);
      return;
    }
    if (ch.label === "input") {
      if (this.input) return ch.close();
      this.input = ch;
      ch.binaryType = "arraybuffer";
      ch.onclose = () => {
        if (this.input === ch) this.input = undefined;
      };
      this.handlers.onInputChannel(this, ch);
      return;
    }
    if (ch.label.startsWith("file:") && this.fileChannels < LIMITS.transfersPerAgent * 2) {
      this.fileChannels++;
      ch.binaryType = "arraybuffer";
      // The cap is on channels open at once; concurrency per agent is bounded by TransferLimiter.
      let released = false;
      const release = () => {
        if (!released) {
          released = true;
          this.fileChannels--;
        }
      };
      ch.addEventListener("close", release);
      ch.addEventListener("error", release);
      this.handlers.onFileChannel(this, ch);
      return;
    }
    ch.close();
  }

  /** The screen channel's sink, for the screen service. */
  screenSink(): ScreenSink | undefined {
    const ch = this.screen;
    if (!ch) return undefined;
    return { isOpen: () => !this.closed && ch.readyState === "open", bufferedAmount: () => ch.bufferedAmount, send: (d) => ch.send(d as unknown as ArrayBuffer) };
  }

  sendCtl(text: string): boolean {
    if (!this.ctlOpen || !this.ctl) return false;
    try {
      this.ctl.send(text);
      return true;
    } catch {
      return false;
    }
  }

  /** Agent-created channel for sending a file (pull). */
  createFileChannel(transferId: string): RTCDataChannel | undefined {
    if (this.closed || !this.pc) return undefined;
    const ch = this.pc.createDataChannel(`file:${transferId}`, { ordered: true });
    ch.binaryType = "arraybuffer";
    ch.bufferedAmountLowThreshold = LIMITS.fileBufferLowWater;
    return ch;
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    try {
      this.pc?.close();
    } catch {
      /* already closed */
    }
    this.handlers.onClosed(this);
  }
}
