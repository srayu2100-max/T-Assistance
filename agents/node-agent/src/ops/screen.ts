import { randomUUID } from "node:crypto";
import { LIMITS, sanitizeForDisplay, splitScreenFrame, type Capability, type CtlEvent, type ErrorCode, type InputEvent, type OpAuthorize, type OpResult } from "@t-assistance/protocol";
import {
  HelperClient,
  VIDEO_CODEC_H264,
  VIDEO_CODEC_JPEG,
  VIDEO_FLAG_KEYFRAME,
  type HelperHandlers,
  type HelperMessage,
  type VideoFrame,
} from "../helper.js";
import type { LocalLog } from "../locallog.js";
import type { AgentPolicy } from "../policy.js";
import type { EmployeeUi } from "../ui/types.js";
import { InputGate, type InputVerdict } from "./input.js";

/** What the screen service needs from the `screen` data channel (a thin wrapper over RTCDataChannel). */
export interface ScreenSink {
  isOpen(): boolean;
  bufferedAmount(): number;
  send(data: Uint8Array): void;
}

export type StopReason = "technician" | "employee" | "revoked" | "permission" | "helper" | "secure_desktop" | "error" | "session_end";

export interface ScreenHost {
  log: LocalLog;
  policy: AgentPolicy;
  ui: EmployeeUi;
  platform: NodeJS.Platform;
  /** Development only: accept the synthetic Linux helper. Never true in production (config.dev). */
  allowSynthetic: boolean;
  makeHelper(handlers: HelperHandlers): HelperClient;
  opAuthorize(msg: Omit<OpAuthorize, "type">): Promise<{ ok: true } | { ok: false; code: ErrorCode }>;
  opResult(opId: string, outcome: OpResult["outcome"], detail?: OpResult["detail"]): void;
  nameOf(pid: string): string;
  sendCtl(pid: string, ev: CtlEvent): boolean;
  sink(pid: string): ScreenSink | undefined;
  /** The employee clicked Stop on the banner: revoke locally first, then tell the server (session.revoke). */
  revokeLocal(caps: Capability[], reason: string): Promise<void>;
  bannerConfirmTimeoutMs?: number;
  helperAnswerTimeoutMs?: number;
  now?: () => number;
  /** Service mode (design 5.3): the banner's button is "End session" (the whole session ends, audited `ended_by_person`) instead of "Stop". */
  unattended?: boolean;
  onEnd?(): void;
  /** The banner window vanished (closed or the helper died) while a standing banner was wanted. */
  onBannerLost?(): void;
}

/** What a standing banner says: shown from the moment a technician is connected and someone is at the computer, whether or not the screen is shared. */
export interface StandingBanner {
  lines: string[];
  buttons: Array<{ name: "stop" | "stop_control" | "end" | "chat"; label: string }>;
}

interface Stream {
  pid: string;
  id: string;
  opId: string;
  display: number;
  width: number;
  height: number;
  codec: "h264" | "jpeg";
  fps: number;
  startedAt: number;
  frames: number;
  seq: number;
  overflow: boolean;
  needKey: boolean;
  badFrames: number;
}

interface Control {
  pid: string;
  id: string;
  opId: string;
  startedAt: number;
  gate: InputGate;
}

type Waiter = { match: (m: HelperMessage) => boolean; resolve: (m: HelperMessage | "gone" | "timeout") => void; timer: NodeJS.Timeout };

const START_LIMIT = 5;
const START_WINDOW_MS = 60_000;
const MAX_BAD_FRAMES = 10;

function expectedHelperPlatform(p: NodeJS.Platform): "windows" | "macos" | "linux" {
  return p === "win32" ? "windows" : p === "darwin" ? "macos" : "linux";
}

/**
 * The helper refuses to start on an operating system it does not support (macOS below 13.3). Its fixed text says what
 * to do, so the technician gets it instead of a bare "helper unavailable" (review L16). Any other failure stays bare.
 */
export function osRefusal(startError: string): string | undefined {
  const m = /^the helper refused to start: os_unsupported: (.*)$/s.exec(startError);
  return m?.[1] ? sanitizeForDisplay(m[1], 200) : undefined;
}

/** Screen view and remote control for the agent (design D1, D2, D10; M1). One viewer at a time. */
export class ScreenService {
  private helper?: HelperClient;
  private stream?: Stream;
  private control?: Control;
  private starting = false;
  private bannerShown = false;
  private controlStarting = false;
  private startingPid?: string;
  private bannerUp = false;
  /** Number of the last `banner.show` sent; the helper echoes it in `banner.shown`. */
  private bannerSeq = 0;
  private pendingStopReason?: StopReason;
  private readonly waiters = new Set<Waiter>();
  private readonly starts = new Map<string, number[]>();
  private readonly lastErrorAt = new Map<string, number>();
  private displaysCache: Array<{ id: number; name: string; width: number; height: number; primary: boolean }> = [];
  private ended = false;
  /** Who last asked for the screen: told `screen.stopped` when the helper gives up before a stream exists. */
  private lastPid?: string;
  private standing?: StandingBanner;
  private readonly extra = new Set<(m: HelperMessage) => void>();

  constructor(private readonly h: ScreenHost) {}

  /** Service mode: messages that are not about the screen (consent.result, sas.typed, presence, help.request) go to these listeners. */
  onHelperMessage(fn: (m: HelperMessage) => void): () => void {
    this.extra.add(fn);
    return () => this.extra.delete(fn);
  }

  /** Starts the helper if needed (null = ready, else the reason). Used by the service's dialogs and standing banner. */
  startHelper(): Promise<string | null> {
    return this.ensureHelper();
  }

  /** Sends one message to the helper and waits for the first helper message `match` accepts. */
  async helperRequest(msg: { t: string; [k: string]: unknown }, match: (m: HelperMessage) => boolean, timeoutMs: number): Promise<HelperMessage | "gone" | "timeout" | "unavailable"> {
    const e = await this.ensureHelper();
    if (e) return "unavailable";
    const wait = this.expect(match, timeoutMs);
    if (!this.toHelper(msg)) {
      this.failWaiters();
      return "unavailable";
    }
    return wait;
  }

  helperSend(msg: { t: string; [k: string]: unknown }): boolean {
    return this.toHelper(msg);
  }

  /**
   * Shows (or, with null, removes) the banner that stands while a technician is connected, whatever they are doing. True once the helper confirmed it is on screen.
   * While the screen is being viewed the viewing banner replaces it and the standing one comes back afterwards.
   */
  async setStandingBanner(spec: StandingBanner | null): Promise<boolean> {
    this.standing = spec ?? undefined;
    if (!spec) {
      if (!this.stream && !this.starting) {
        if (this.bannerUp) this.toHelper({ t: "banner.hide" });
        this.bannerUp = false;
        this.bannerShown = false;
      }
      return true;
    }
    if (this.stream || this.starting) return this.bannerShown;
    const e = await this.ensureHelper();
    if (e) return false;
    return this.showRaw(spec.lines, spec.buttons);
  }

  get hasStandingBanner(): boolean {
    return this.standing !== undefined;
  }

  private now(): number {
    return (this.h.now ?? Date.now)();
  }

  get viewer(): string | undefined {
    return this.stream?.pid;
  }
  get controller(): string | undefined {
    return this.control?.pid;
  }
  get helperState(): string {
    return this.helper?.state ?? "idle";
  }
  get helperRestarts(): number {
    return this.helper?.restartCount ?? 0;
  }

  // ------------------------------------------------------------ plumbing
  private err(pid: string, code: ErrorCode, id?: string, message?: string): void {
    this.h.sendCtl(pid, { t: "error", ...(id ? { id } : {}), code, message: message ?? code.replace(/_/g, " ") });
  }

  private denied(pid: string, cap: Capability, code: ErrorCode, id?: string): void {
    this.h.log.append({ type: "op_refused", participantId: pid, outcome: "denied", detail: { capability: cap, code } });
    this.err(pid, code, id);
  }

  private expect(match: (m: HelperMessage) => boolean, ms: number): Promise<HelperMessage | "gone" | "timeout"> {
    return new Promise((resolve) => {
      const w: Waiter = {
        match,
        resolve: (m) => {
          clearTimeout(w.timer);
          this.waiters.delete(w);
          resolve(m);
        },
        timer: setTimeout(() => w.resolve("timeout"), ms),
      };
      this.waiters.add(w);
    });
  }

  private failWaiters(): void {
    for (const w of [...this.waiters]) w.resolve("gone");
  }

  private async ensureHelper(): Promise<string | null> {
    if (this.helper && this.helper.state === "ready") return null;
    if (this.helper && this.helper.state === "starting") return null;
    // A helper that gave up is replaced by a fresh one (and its restart budget).
    if (this.helper) await this.helper.stop().catch(() => undefined);
    this.helper = undefined;
    const helper = this.h.makeHelper({
      onMessage: (m) => this.onHelper(m),
      onVideo: (f) => this.onVideo(f),
      onRestart: (n, why) => this.onHelperRestart(n, why),
      onGiveUp: () => this.onHelperGiveUp(),
    });
    try {
      const hello = await helper.start();
      const want = expectedHelperPlatform(this.h.platform);
      if (hello.platform !== want && !(this.h.allowSynthetic && hello.platform === "linux")) {
        await helper.stop();
        return `the helper is for ${hello.platform}, not ${want}`;
      }
      if (hello.platform === "linux" && !this.h.allowSynthetic) {
        await helper.stop();
        return "the synthetic helper is only for development";
      }
      this.helper = helper;
      // JPEG instead of H.264 is a quality fact the employee's own log should explain (review M3, owner decision 1).
      if (hello.h264Unavailable) this.h.log.append({ type: "h264_unavailable", outcome: "failure", detail: { reason: hello.h264Unavailable } });
      return null;
    } catch (e) {
      await helper.stop().catch(() => undefined);
      return e instanceof Error ? e.message : String(e);
    }
  }

  private toHelper(m: { t: string; [k: string]: unknown }): boolean {
    return this.helper?.send(m) ?? false;
  }

  // ----------------------------------------------------------- requests
  displays(pid: string, id: string): void {
    void this.displaysAsync(pid, id);
  }

  private async displaysAsync(pid: string, id: string): Promise<void> {
    const g = this.h.policy.mayPerform(pid, "view");
    if (!g.ok) return this.denied(pid, "view", g.code, id);
    const e = await this.ensureHelper();
    if (e) {
      this.h.log.append({ type: "helper_start_failed", participantId: pid, outcome: "failure", detail: { reason: e } });
      return this.err(pid, "helper_unavailable", id, osRefusal(e));
    }
    this.toHelper({ t: "displays" });
    const r = await this.expect((m) => m.t === "displays" || m.t === "error", this.h.helperAnswerTimeoutMs ?? 5000);
    if (typeof r === "string" || r.t !== "displays") return this.err(pid, "helper_unavailable", id);
    this.displaysCache = r.list;
    this.h.sendCtl(pid, { t: "screen.displays", id, displays: r.list.map((d) => ({ ...d })) });
  }

  private rateOk(pid: string): boolean {
    const t = this.now();
    const list = (this.starts.get(pid) ?? []).filter((x) => t - x < START_WINDOW_MS);
    if (list.length >= START_LIMIT) {
      this.starts.set(pid, list);
      return false;
    }
    list.push(t);
    this.starts.set(pid, list);
    return true;
  }

  async start(pid: string, req: { id: string; display: number; maxFps: number; maxWidth: number; codecs: Array<"h264" | "jpeg"> }): Promise<void> {
    const { id } = req;
    const g = this.h.policy.mayPerform(pid, "view");
    if (!g.ok) return this.denied(pid, "view", g.code, id);
    if (this.stream || this.starting) {
      const other = this.stream?.pid ?? this.startingPid;
      const who = other && other !== pid ? sanitizeForDisplay(this.h.nameOf(other), 80) : "";
      return this.err(pid, "busy", id, who ? `${who} is viewing this screen` : "This screen is already being shown to you");
    }
    if (!this.rateOk(pid)) return this.denied(pid, "view", "rate_limited", id);
    this.starting = true;
    this.lastPid = pid;
    this.startingPid = pid;
    let opId: string | undefined;
    try {
      const e = await this.ensureHelper();
      if (e) {
        this.h.log.append({ type: "helper_start_failed", participantId: pid, outcome: "failure", detail: { reason: e } });
        return this.err(pid, "helper_unavailable", id, osRefusal(e));
      }
      opId = randomUUID();
      const auth = await this.h.opAuthorize({ opId, participantId: pid, capability: "view", op: "screen.view", summary: { op: "screen.view", display: req.display } });
      if (!auth.ok) {
        opId = undefined;
        return this.denied(pid, "view", auth.code, id);
      }
      const g2 = this.h.policy.mayPerform(pid, "view");
      if (!g2.ok) {
        this.h.opResult(opId, "failed", { errorCode: g2.code });
        opId = undefined;
        return this.denied(pid, "view", g2.code, id);
      }
      // The banner comes first. No frame exists until the helper has confirmed it is on screen (checklist 29).
      const shown = await this.showBanner(pid, "viewing");
      if (!shown) {
        this.h.opResult(opId, "failed", { errorCode: "helper_unavailable", stoppedBy: "helper" });
        this.h.log.append({ type: "screen_banner_not_confirmed", participantId: pid, outcome: "failure" });
        opId = undefined;
        this.h.sendCtl(pid, { t: "screen.stopped", reason: "helper" });
        this.err(pid, "helper_unavailable", id, "The banner on the employee's screen could not be shown");
        this.hideBannerIfIdle();
        return;
      }
      const hello = this.helper?.hello;
      const codecs = req.codecs.filter((c) => hello?.encoders.includes(c));
      this.toHelper({ t: "capture.start", display: req.display, fps: Math.min(req.maxFps, LIMITS.screenMaxFps), maxWidth: req.maxWidth, codecs });
      const r = await this.expect((m) => m.t === "capture.started" || m.t === "error" || m.t === "permission", this.h.helperAnswerTimeoutMs ?? 5000);
      if (typeof r === "string" || r.t !== "capture.started") {
        const code = typeof r === "string" ? "helper_unavailable" : this.captureErrorCode(pid, r);
        this.h.opResult(opId, "failed", { errorCode: code, stoppedBy: code === "permission_missing" ? "permission" : "helper" });
        opId = undefined;
        this.err(pid, code, id);
        this.hideBannerIfIdle();
        return;
      }
      if (this.ended) return;
      const s: Stream = {
        pid,
        id,
        opId,
        display: r.display,
        width: r.width,
        height: r.height,
        codec: r.codec,
        fps: r.fps,
        startedAt: this.now(),
        frames: 0,
        seq: 0,
        overflow: false,
        needKey: false,
        badFrames: 0,
      };
      opId = undefined;
      this.stream = s;
      this.h.log.append({ type: "screen_view_started", participantId: pid, outcome: "success", detail: { display: s.display, codec: s.codec } });
      this.h.sendCtl(pid, { t: "screen.started", id, display: s.display, width: s.width, height: s.height, codec: s.codec });
      // If the console's channel is already open (a restart), it needs a first full picture.
      if (this.h.sink(pid)?.isOpen()) this.toHelper({ t: "capture.keyframe" });
    } finally {
      if (opId) this.h.opResult(opId, "failed", { errorCode: "internal" });
      this.starting = false;
    }
  }

  private captureErrorCode(pid: string, m: HelperMessage): ErrorCode {
    if (m.t === "permission" || (m.t === "error" && m.code === "permission")) {
      this.askForPermission(pid, "screen_recording");
      return "permission_missing";
    }
    if (m.t === "error") {
      this.h.log.append({ type: "helper_error", participantId: pid, outcome: "failure", detail: { code: m.code } });
      if (m.code === "busy") return "busy";
    }
    return "helper_unavailable";
  }

  /** macOS: the employee has to allow it in System Settings and reopen the app (design 5.3). */
  private askForPermission(pid: string, kind: "screen_recording" | "accessibility"): void {
    this.toHelper({ t: "permission.request", kind });
    this.h.sendCtl(pid, { t: "permission", kind, state: "asking" });
    const what = kind === "screen_recording" ? "Screen Recording" : "Accessibility";
    this.h.ui.notify({ kind: "warning", text: `Open System Settings > Privacy & Security > ${what}, turn on T-Assistance Agent, then reopen it.` });
    this.h.log.append({ type: "permission_requested", participantId: pid, detail: { kind } });
  }

  private async showBanner(pid: string, mode: "viewing" | "controlling"): Promise<boolean> {
    const name = sanitizeForDisplay(this.h.nameOf(pid), 80);
    const lines =
      mode === "controlling"
        ? [`Right now: ${name} is controlling your screen with your mouse and keyboard.`, "Click Stop at any time to end it."]
        : [`Right now: ${name} is viewing your screen.`, "Click Stop at any time to end it."];
    const buttons = [this.h.unattended ? { name: "end", label: "End session" } : { name: "stop", label: "Stop" }, ...(mode === "controlling" ? [{ name: "stop_control", label: "Stop control" }] : []), { name: "chat", label: "Chat with IT" }];
    return this.showRaw(lines, buttons);
  }

  private async showRaw(lines: string[], buttons: Array<{ name: string; label: string }>): Promise<boolean> {
    // A banner that is already up stays confirmed while its text is replaced; a new one is not until the helper says so.
    if (!this.bannerUp) this.bannerShown = false;
    // Every update has its own number and only the helper's echo of that number confirms it: an older update that is
    // answered late must not stand in for this one (review L6).
    const seq = ++this.bannerSeq;
    const wait = this.expect((m) => m.t === "banner.shown" && m.seq === seq, this.h.bannerConfirmTimeoutMs ?? LIMITS.bannerConfirmTimeoutMs);
    if (!this.toHelper({ t: "banner.show", seq, lines, buttons })) return false;
    const r = await wait;
    if (typeof r === "string") return false;
    this.bannerUp = true;
    return this.bannerShown;
  }

  private hideBannerIfIdle(): void {
    if (this.stream || this.starting) return;
    if (this.standing) {
      void this.showRaw(this.standing.lines, this.standing.buttons);
      return;
    }
    if (this.bannerUp) this.toHelper({ t: "banner.hide" });
    this.bannerUp = false;
    this.bannerShown = false;
  }

  keyframe(pid: string): void {
    if (this.stream?.pid !== pid) return;
    this.toHelper({ t: "capture.keyframe" });
  }

  quality(pid: string, req: { maxFps: number; maxWidth: number }): void {
    const s = this.stream;
    if (!s || s.pid !== pid) return;
    s.fps = Math.min(req.maxFps, LIMITS.screenMaxFps);
    // The width of a running capture does not change; only the rate does (the next screen.start picks a new width).
    if (!s.overflow) this.toHelper({ t: "capture.rate", fps: s.fps });
  }

  stop(pid: string, _id: string): void {
    if (this.stream?.pid === pid) void this.stopView("technician");
  }

  /** The console's `screen` channel is open: send it a picture to start from. */
  onScreenChannelOpen(pid: string): void {
    if (this.stream?.pid === pid) this.toHelper({ t: "capture.keyframe" });
  }

  // ------------------------------------------------------------ control
  async controlStart(pid: string, id: string): Promise<void> {
    const g = this.h.policy.mayPerform(pid, "control");
    if (!g.ok) return this.denied(pid, "control", g.code, id);
    if (this.stream?.pid !== pid) return this.err(pid, "not_granted", id, "Start the screen view first");
    if (this.control || this.controlStarting) return this.err(pid, "busy", id);
    this.controlStarting = true;
    try {
      await this.controlStart2(pid, id);
    } finally {
      this.controlStarting = false;
    }
  }

  private async controlStart2(pid: string, id: string): Promise<void> {
    const opId = randomUUID();
    const auth = await this.h.opAuthorize({ opId, participantId: pid, capability: "control", op: "input.control", summary: { op: "input.control" } });
    if (!auth.ok) return this.denied(pid, "control", auth.code, id);
    const g2 = this.h.policy.mayPerform(pid, "control");
    if (!g2.ok || this.stream?.pid !== pid || this.control) {
      this.h.opResult(opId, "failed", { errorCode: g2.ok ? "busy" : g2.code });
      return this.denied(pid, "control", g2.ok ? "busy" : g2.code, id);
    }
    // The employee must be told "controlling" before the first event can act: no input is accepted until the helper
    // confirms the banner with that text (review L2).
    const told = await this.showBanner(pid, "controlling");
    const g3 = this.h.policy.mayPerform(pid, "control");
    if (!told || !g3.ok || this.stream?.pid !== pid || this.control) {
      const code = !told ? "helper_unavailable" : g3.ok ? "busy" : g3.code;
      this.h.opResult(opId, "failed", { errorCode: code });
      // Whatever the reason, the banner may already say "controlling" (it can have been confirmed before control was
      // refused): put "viewing" back whenever the view is still ours and control did not start (review L7).
      if (this.stream?.pid === pid && !this.control) void this.showBanner(pid, "viewing");
      return this.denied(pid, "control", code as ErrorCode, id);
    }
    const gate = new InputGate({ send: (ev) => this.toHelper({ t: "input", event: ev as InputEvent }) });
    this.control = { pid, id, opId, startedAt: this.now(), gate };
    this.h.log.append({ type: "control_started", participantId: pid, outcome: "success" });
    this.h.sendCtl(pid, { t: "control.started", id });
  }

  controlStop(pid: string, _id: string): void {
    if (this.control?.pid === pid) void this.stopControl("technician");
  }

  /** One message from the participant's `input` channel. */
  onInput(pid: string, data: unknown): InputVerdict | "dropped" {
    const c = this.control;
    // Dropped unless control is effective right now. The policy is asked on every event, not remembered.
    if (!c || c.pid !== pid || !this.bannerShown || !this.h.policy.mayPerform(pid, "control").ok) return "dropped";
    return c.gate.push(data);
  }

  private async stopControl(reason: string): Promise<void> {
    const c = this.control;
    if (!c) return;
    this.control = undefined;
    c.gate.releaseAll();
    c.gate.dispose();
    const durationMs = Math.max(0, this.now() - c.startedAt);
    // Only that it happened and for how long: never a key or a position (checklist 31).
    this.h.log.append({ type: "control_finished", participantId: c.pid, outcome: "success", detail: { durationMs, reason } });
    this.h.opResult(c.opId, "completed", { durationMs });
    this.h.sendCtl(c.pid, { t: "control.stopped", reason });
    if (this.stream && this.bannerUp) void this.showBanner(this.stream.pid, "viewing");
  }

  // --------------------------------------------------------- stop paths
  private mapStoppedBy(r: StopReason): StopReason {
    return r;
  }

  async stopView(reason: StopReason): Promise<void> {
    const s = this.stream;
    if (!s) return;
    this.stream = undefined;
    await this.stopControl(reason === "technician" ? "view_stopped" : reason);
    this.toHelper({ t: "capture.stop" });
    if (this.standing && this.bannerUp) void this.showRaw(this.standing.lines, this.standing.buttons);
    else {
      this.bannerUp && this.toHelper({ t: "banner.hide" });
      this.bannerUp = false;
      this.bannerShown = false;
    }
    const durationMs = Math.max(0, this.now() - s.startedAt);
    const failed = reason === "helper" || reason === "permission" || reason === "error";
    this.h.log.append({ type: "screen_view_finished", participantId: s.pid, outcome: failed ? "failure" : "success", detail: { durationMs, frames: s.frames, stoppedBy: this.mapStoppedBy(reason) } });
    this.h.opResult(s.opId, failed ? "failed" : "completed", { durationMs, frames: s.frames, stoppedBy: reason, ...(failed ? { errorCode: reason === "permission" ? "permission_missing" : "helper_unavailable" } : {}) });
    if (reason !== "session_end") this.h.sendCtl(s.pid, { t: "screen.stopped", reason: reason as Exclude<StopReason, "session_end"> });
  }

  /** Revocation or removal (called from RequestHandler.abortFor). */
  async abortFor(pid: string, caps?: readonly Capability[]): Promise<void> {
    const all = !caps;
    if (this.control?.pid === pid && (all || caps.includes("control") || caps.includes("view"))) {
      await this.stopControl("revoked");
    }
    if (this.stream?.pid === pid && (all || caps.includes("view"))) {
      const why = this.pendingStopReason ?? "revoked";
      this.pendingStopReason = undefined;
      await this.stopView(why);
    }
  }

  async abortAll(): Promise<void> {
    this.ended = true;
    await this.stopView("session_end");
    await this.stopControl("session_end");
    this.failWaiters();
    await this.helper?.stop();
    this.helper = undefined;
  }

  // ------------------------------------------------------ helper events
  private onHelper(m: HelperMessage): void {
    for (const w of [...this.waiters]) if (w.match(m)) w.resolve(m);
    for (const fn of [...this.extra]) fn(m);
    switch (m.t) {
      case "banner.shown":
        this.bannerShown = true;
        return;
      case "banner.closed":
        this.bannerShown = false;
        this.bannerUp = false;
        this.h.log.append({ type: "banner_closed", outcome: "failure" });
        void this.stopView("helper");
        if (this.standing) this.h.onBannerLost?.();
        return;
      case "banner.button":
        void this.onButton(m.name);
        return;
      case "capture.stopped": {
        const map: Record<string, StopReason | undefined> = { requested: undefined, banner: "helper", permission: "permission", secure_desktop: "secure_desktop", display_lost: "error", error: "error" };
        const r = map[m.reason] ?? (m.reason === "requested" ? undefined : "error");
        if (r && this.stream) void this.stopView(r);
        return;
      }
      case "secure_desktop":
        if (this.stream) this.h.sendCtl(this.stream.pid, { t: "screen.state", secureDesktop: m.active, locked: false });
        return;
      case "permission": {
        const pid = this.stream?.pid ?? this.control?.pid;
        if (pid && (m.state !== "granted" || this.h.log)) this.h.sendCtl(pid, { t: "permission", kind: m.kind, state: m.state });
        return;
      }
      case "error":
        this.onHelperError(m.code, m.message);
        return;
      default:
        return;
    }
  }

  private onHelperError(code: string, message: string): void {
    const c = this.control;
    if (code === "permission" && c) {
      this.askForPermission(c.pid, "accessibility");
      return;
    }
    if (code === "unknown_key" || code === "input_failed" || code === "unsupported" || code === "banner_required") {
      // At most one a second reaches the technician; the helper limits these too.
      const t = this.now();
      if (c && t - (this.lastErrorAt.get(code) ?? 0) > 1000) {
        this.lastErrorAt.set(code, t);
        this.err(c.pid, code === "banner_required" ? "helper_unavailable" : "unsupported", undefined, sanitizeForDisplay(message, 200));
      }
      return;
    }
    this.h.log.append({ type: "helper_error", outcome: "failure", detail: { code } });
  }

  private async onButton(name: "stop" | "stop_control" | "end" | "chat"): Promise<void> {
    if (name === "chat") {
      this.h.ui.notify({ kind: "info", text: "To write to IT, type: say <your message>" });
      return;
    }
    // Service mode: "End session" ends the whole session for everyone (audited ended_by_person); nothing else is left to revoke.
    if (name === "end" && this.h.unattended && this.h.onEnd) {
      this.h.log.append({ type: "banner_button", outcome: "success", detail: { button: name } });
      this.h.onEnd();
      return;
    }
    // Local first (checklist 30): the policy is changed here, before anything is sent to the server.
    const caps: Capability[] = name === "stop_control" ? ["control"] : ["view", "control"];
    this.h.log.append({ type: "banner_button", outcome: "success", detail: { button: name } });
    if (name !== "stop_control") this.pendingStopReason = "employee";
    await this.h.revokeLocal(caps, "banner");
    this.pendingStopReason = undefined;
    if (name === "stop_control" && this.control) await this.stopControl("employee");
    if (name !== "stop_control" && this.stream) await this.stopView("employee");
  }

  private onHelperRestart(_n: number, reason: string): void {
    this.h.log.append({ type: "helper_restarted", outcome: "failure", detail: { reason: reason.slice(0, 100) } });
    // A fresh helper has no banner and no capture: whatever was running is over.
    this.bannerShown = false;
    this.bannerUp = false;
    this.failWaiters();
    if (this.stream) void this.stopView("helper");
    // A standing banner has to come back on the fresh helper; if it cannot, the session owner decides (service mode ends it while someone is there).
    if (this.standing) {
      const st = this.standing;
      void this.showRaw(st.lines, st.buttons).then((ok) => (ok ? undefined : this.h.onBannerLost?.()));
    }
  }

  private onHelperGiveUp(): void {
    this.h.log.append({ type: "helper_gave_up", outcome: "failure" });
    this.bannerShown = false;
    this.bannerUp = false;
    this.failWaiters();
    const pid = this.lastPid;
    if (this.stream) void this.stopView("helper");
    else if (pid) this.h.sendCtl(pid, { t: "screen.stopped", reason: "helper" });
    this.h.ui.notify({ kind: "warning", text: "The screen helper stopped working, so screen sharing was ended." });
    if (this.standing) this.h.onBannerLost?.();
  }

  // -------------------------------------------------------------- video
  private onVideo(f: VideoFrame): void {
    const s = this.stream;
    if (!s || !this.bannerShown) return; // never a frame without a confirmed banner
    const codec = f.header.codec === VIDEO_CODEC_H264 ? "h264" : f.header.codec === VIDEO_CODEC_JPEG ? "jpeg" : undefined;
    // Everything from the helper is checked against what was announced and against the protocol limits.
    if (codec !== s.codec || f.header.display !== s.display || f.header.width < 1 || f.header.height < 1 || f.header.width > 8192 || f.header.height > 8192 || f.data.length === 0 || f.data.length > LIMITS.screenMaxFrameBytes) {
      if (++s.badFrames >= MAX_BAD_FRAMES) void this.stopView("helper");
      return;
    }
    const sink = this.h.sink(s.pid);
    if (!sink || !sink.isOpen()) return;
    const key = (f.header.flags & VIDEO_FLAG_KEYFRAME) !== 0;
    const buffered = sink.bufferedAmount();
    if (buffered > LIMITS.screenBufferHighWater) {
      if (!s.overflow) {
        // Over 2 MiB queued: slow the helper down; a keyframe follows once the queue has drained.
        s.overflow = true;
        s.needKey = true;
        this.toHelper({ t: "capture.rate", fps: Math.max(1, Math.floor(s.fps / 2)) });
        this.h.log.append({ type: "screen_overflow", participantId: s.pid, detail: { buffered } });
      }
      return;
    }
    if (s.overflow) {
      if (buffered > LIMITS.screenBufferLowWater) return;
      s.overflow = false;
      this.toHelper({ t: "capture.rate", fps: s.fps });
      this.toHelper({ t: "capture.keyframe" });
    }
    if (s.needKey) {
      if (!key && codec === "h264") return;
      s.needKey = false;
    }
    let chunks: Uint8Array[];
    try {
      chunks = splitScreenFrame(f.data, { keyframe: key, codec, display: s.display, width: f.header.width, height: f.header.height, seq: s.seq, ts: f.header.ts });
    } catch {
      if (++s.badFrames >= MAX_BAD_FRAMES) void this.stopView("helper");
      return;
    }
    s.seq = (s.seq + 1) >>> 0;
    s.frames++;
    try {
      for (const c of chunks) sink.send(c);
    } catch {
      /* the channel closed under us; the peer-closed path ends the stream */
    }
  }
}
