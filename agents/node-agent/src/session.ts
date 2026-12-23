import { webcrypto } from "node:crypto";
import { hostname as osHostname, userInfo } from "node:os";
import {
  HELLO_PROOF_DOMAIN,
  HELP_URL,
  bytesToBase64Url,
  deviceCommitMessage,
  LIMITS,
  SasRoundLimiter,
  type SasRoundLimits,
  computeSasCommitment,
  newSasNonce,
  parseJsonText,
  parseServerToClient,
  sanitizeForDisplay,
  sanitizeForLog,
  type Capability,
  type ClientToServer,
  type EndpointInfo,
  type ErrorCode,
  type OpAuthorize,
  type OpResult,
  type Participant,
  type ServerToClient,
  type Session,
  type SystemInfo,
  type VerifiedTechnician,
} from "@t-assistance/protocol";
import type { PeerConnectionCtor } from "@t-assistance/rtc-client";
import type { AgentConfig } from "./config.js";
import { SignalClosed, TalioTransport, WsTransport, type SignalLink, type SignalTransport } from "./transport.js";
import { createDtlsIdentity, type DtlsIdentity, type DtlsIdentityFactory } from "./dtls.js";
import type { LocalLog } from "./locallog.js";
import type { JoinTicketSource } from "./ticket.js";
import { collectSystemInfo } from "./ops/sysinfo.js";
import { ShellRunner, type ExecContext } from "./ops/shell.js";
import type { FileIo } from "./ops/fileio.js";
import { ScreenService } from "./ops/screen.js";
import { HelperClient, type SpawnFn } from "./helper.js";
import { existsSync } from "node:fs";
import { Peer } from "./peer.js";
import { AGENT_CAPABILITIES, AgentPolicy, UNATTENDED_CAPABILITIES } from "./policy.js";
import type { DeviceKey } from "./service/devkey.js";
import type { RunAs } from "./service/runas.js";
import type { PresenceReading } from "./service/unattended.js";
import { RequestHandler } from "./requests.js";
import type { BannerState, EmployeeUi, UserCommand } from "./ui/types.js";

export const AGENT_VERSION = "0.1.1";

/** `person`: the person at the computer pressed End session on the banner (service mode). `policy`: the computer's own rules ended it (maxMinutes, banner lost). */
export type SessionEndReason = "employee" | "server" | "signaling_lost" | "error" | "person" | "policy";
export interface SessionResult {
  reason: SessionEndReason;
  message?: string;
  sessionId?: string;
}

export interface AgentSessionOptions {
  config: AgentConfig;
  /** Tests may pass a transport; by default `config.transport` decides. */
  transport?: SignalTransport;
  ui: EmployeeUi;
  home: string;
  log: LocalLog;
  rtc: PeerConnectionCtor;
  platform?: NodeJS.Platform;
  /** Defaults to 30 s (LIMITS.agentSignalLossSeconds); tests use less. */
  signalLossMs?: number;
  reconnectDelayMs?: number;
  opAuthorizeTimeoutMs?: number;
  transferIdleMs?: number;
  hostname?: string;
  osUser?: string;
  shell?: ShellRunner;
  /** Absolute path of ta-helper (see resolveHelperPath): Windows shell jobs, and screen and control on Windows and macOS. */
  helperPath?: string;
  /** Service mode: how to start `ta-helper desk` inside the signed-in person's session. */
  helperCommand?: () => { file: string; args: string[] } | null;
  /** Tests run a fake helper in place of the binary. */
  helperSpawn?: SpawnFn;
  helperEnv?: NodeJS.ProcessEnv;
  /** Test knobs for the screen service. */
  bannerConfirmTimeoutMs?: number;
  helperRestarts?: number;
  collect?: () => Promise<SystemInfo>;
  /** Overrides the commit/offer round limits (tests); defaults come from LIMITS. */
  sasRoundLimits?: Partial<SasRoundLimits>;
  /** Creates the DTLS certificate committed to before an offer. Defaults to a fresh self-signed P-256 certificate. */
  dtlsIdentity?: DtlsIdentityFactory;
  /** Directories whose files are never offered to a pull (config, logs). */
  extraForbiddenDirs?: string[];
  /** The one-time join ticket the download carried (talio transport only). Without it, or when used, the code prompt is shown as before. */
  ticket?: JoinTicketSource;
  /** Waits before the retries of a link join after a network error or 429 (default 5 s, 15 s, 45 s). Tests use less. */
  linkRetryDelaysMs?: number[];
  /** Service mode: this session is a Jump to an enrolled company computer that the device already accepted (design D4, 5.4). */
  unattended?: UnattendedSessionOptions;
}

/** Everything the service hands the session after `device.session-accept`. The rules (ask, notify, senior, caps) are applied by the service's UI, not here. */
export interface UnattendedSessionOptions {
  sessionId: string;
  /** Shown once by `device.session-accept`. */
  endpointToken: string;
  /** Signs `deviceSig` and the proof of every endpoint request; the key itself stays in the helper. */
  deviceKey: DeviceKey;
  /** What the owner asked for (the jump message): the first consent decision is made for this list. */
  requested: Capability[];
  runas: RunAs;
  /**
   * This Jump came from "Get help" (a queue Accept): the server made an ATTENDED session. The person who asked is at the computer; they are asked for consent
   * and type the security code, there is no device key step, no policy mode and no `elevated`.
   */
  attended?: boolean;
  /** File bytes are read and written by a child running as the signed-in person (review H1). */
  fileIo: (exec: ExecContext) => FileIo;
  /** `ask`: the typed security code is required on top of the device key. */
  typedCode: boolean;
  /** The session ends itself after this many minutes (the server also ends it). */
  maxMinutes: number;
  /** The computer refuses (after accepting, because the person's 60 s answer outlasts the server's 30 s accept window): `session-refuse` and end. */
  refuse(reason: "declined_by_employee" | "policy_denied" | "local_cap"): Promise<void>;
  /** Who is at the computer right now (read when a technician arrives and again while the session runs). */
  presence(): Promise<PresenceReading>;
}

class StartError extends Error {
  /** The employee may simply type another code (a typo or a wrong code), unlike a network or rate-limit failure. */
  constructor(
    message: string,
    readonly retryable = false,
  ) {
    super(message);
  }
}
/** How many times the employee may type the join code before the agent gives up. */
const CODE_ATTEMPTS = 3;
const HELP_TEXT = HELP_URL.replace(/^https:\/\//, "");
const LINK_GONE = `This download link was already used or has expired. Ask IT for a new one, or go to ${HELP_TEXT}.`;
// Review L1: a join whose answer was lost (network error, 5xx) may have been committed by the server, and the next try then sees "used". The agent cannot
// tell the two apart, so it says so honestly instead of "already used": the technician sees a Joined computer that never polls and can answer "Not this computer".
const LINK_UNSURE = `The connection broke while this download was connecting, so IT may be waiting for this computer. Tell IT, or ask for a new code and go to ${HELP_TEXT}.`;
const LINK_RETRY_MS = [5_000, 15_000, 45_000];

type KnownParticipant = { tech: VerifiedTechnician; name: string };

const FATAL_CLOSE = new Set([4400, 4401, 4403, 4409, 4429]);

function b64url(buf: ArrayBuffer): string {
  return Buffer.from(buf).toString("base64url");
}

function verified(t: VerifiedTechnician): VerifiedTechnician {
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
 * The agent's state machine: join, signaling, consent prompts, one Peer per
 * participant, local-first revocation, and a hard end on signaling loss.
 */
export class AgentSession {
  readonly policy: AgentPolicy;
  readonly requests: RequestHandler;
  readonly screen: ScreenService;
  private readonly shell: ShellRunner;
  private readonly platform: NodeJS.Platform;
  private readonly caps: readonly Capability[];
  private readonly signalLossMs: number;
  private readonly reconnectDelayMs: number;
  private readonly opTimeoutMs: number;

  private sessionId = "";
  private endpointToken = "";
  private privateKey?: CryptoKey;
  private link?: SignalLink;
  private readonly transport: SignalTransport;
  private iceServers: RTCIceServer[] = [];
  private ended = false;
  private lossTimer?: NodeJS.Timeout;
  private reconnecting = false;
  private readonly known = new Map<string, KnownParticipant>();
  private readonly peers = new Map<string, Peer>();
  private readonly asking = new Set<string>();
  private readonly lastCaps = new Map<string, string>();
  /** Per participant: the certificate and nonce behind the commitment we sent; used once, by the next offer. */
  private readonly commits = new Map<string, { identity: DtlsIdentity; nonce: string }>();
  private readonly sasFailures = new Map<string, number>();
  private readonly sasRounds: SasRoundLimiter;
  private readonly pendingOps = new Map<string, { resolve(r: { ok: true } | { ok: false; code: ErrorCode }): void; timer: NodeJS.Timeout }>();
  private uiQueue: Promise<unknown> = Promise.resolve();
  private offerChain: Promise<unknown> = Promise.resolve();
  private welcomeWaiter?: { resolve(): void; reject(e: unknown): void };
  private resolveResult!: (r: SessionResult) => void;
  private readonly result = new Promise<SessionResult>((res) => (this.resolveResult = res));

  constructor(private readonly o: AgentSessionOptions) {
    this.platform = o.platform ?? process.platform;
    const unattendedCaps = o.unattended && !o.unattended.attended;
    this.caps = unattendedCaps ? UNATTENDED_CAPABILITIES : AGENT_CAPABILITIES;
    this.policy = new AgentPolicy(o.config.requireSas, unattendedCaps ? UNATTENDED_CAPABILITIES : AGENT_CAPABILITIES);
    this.sasRounds = new SasRoundLimiter(o.sasRoundLimits);
    this.shell = o.shell ?? new ShellRunner({ home: o.home, platform: this.platform, helperPath: o.helperPath });
    this.transport = o.transport ?? (o.unattended
      ? new TalioTransport(o.config, () => undefined, undefined, (d) => o.unattended!.deviceKey.sign(d))
      : o.config.transport === "talio"
      ? new TalioTransport(o.config, () => this.privateKey)
      : new WsTransport(o.config, async (nonce) => {
          const data = new TextEncoder().encode(HELLO_PROOF_DOMAIN + this.sessionId + "\n" + nonce);
          const sig = await webcrypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, this.privateKey as CryptoKey, data);
          return { type: "hello", as: "endpoint", sessionId: this.sessionId, token: this.endpointToken, proof: b64url(sig) };
        }));
    this.signalLossMs = o.signalLossMs ?? LIMITS.agentSignalLossSeconds * 1000;
    this.reconnectDelayMs = o.reconnectDelayMs ?? 1000;
    this.opTimeoutMs = o.opAuthorizeTimeoutMs ?? LIMITS.opAuthorizeTimeoutMs;
    this.screen = new ScreenService({
      log: o.log,
      policy: this.policy,
      ui: o.ui,
      platform: this.platform,
      allowSynthetic: o.config.dev,
      makeHelper: (handlers) =>
        new HelperClient({ helperPath: o.helperPath ?? "", spawn: o.helperSpawn, env: o.helperEnv, maxRestarts: o.helperRestarts, ...(o.helperCommand ? { command: o.helperCommand } : {}), ...handlers }),
      opAuthorize: (m) => this.opAuthorize(m),
      opResult: (id, outcome, detail) => this.opResult(id, outcome, detail),
      nameOf: (pid) => this.known.get(pid)?.name ?? "A technician",
      sendCtl: (pid, ev) => this.peers.get(pid)?.sendCtl(JSON.stringify(ev)) ?? false,
      sink: (pid) => this.peers.get(pid)?.screenSink(),
      revokeLocal: (caps, reason) => this.revokeLocal(caps, reason),
      bannerConfirmTimeoutMs: o.bannerConfirmTimeoutMs,
      ...(o.unattended ? { unattended: true, onEnd: () => void this.end("person"), onBannerLost: () => void this.onBannerLost() } : {}),
    });
    (o.ui as { attachScreen?(s: ScreenService): void }).attachScreen?.(this.screen);
    this.requests = new RequestHandler({
      screen: this.screen,
      config: o.config,
      home: o.home,
      log: o.log,
      ui: o.ui,
      policy: this.policy,
      shell: this.shell,
      forbiddenDirs: [o.log.dir, ...(o.extraForbiddenDirs ?? [])],
      platform: this.platform,
      transferIdleMs: o.transferIdleMs ?? 30_000,
      collect: o.collect ?? (() => collectSystemInfo({ agentVersion: AGENT_VERSION, platform: this.platform })),
      opAuthorize: (m) => this.opAuthorize(m),
      opResult: (id, outcome, detail) => this.opResult(id, outcome, detail),
      nameOf: (pid) => this.known.get(pid)?.name ?? "A technician",
      peerOf: (pid) => this.peers.get(pid),
      ...(o.unattended ? { runas: o.unattended.runas, userFileIo: o.unattended.fileIo, onDeviceVerified: (pid: string) => void this.onDeviceVerified(pid) } : {}),
    });
  }

  get id(): string {
    return this.sessionId;
  }
  get isEnded(): boolean {
    return this.ended;
  }

  // ===================================================================== run
  async run(code?: string): Promise<SessionResult> {
    const ui = this.o.ui;
    ui.onCommand((c) => this.onUserCommand(c));
    ui.showStart();
    await this.checkHelper();
    try {
      // 1. The download's own ticket: join by the one-time link, no typing (D-W6). A code passed in by the caller always wins.
      const joinedByLink = code === undefined && this.o.config.transport === "talio" && this.o.ticket ? await this.joinWithTicket(this.o.ticket) : false;
      // 2. Otherwise the code prompt as before, with the company key from the config or from an earlier link join.
      if (!joinedByLink) {
        const tenant = this.o.config.tenant ?? this.o.ticket?.savedTenant();
        if (this.o.config.transport === "talio" && !tenant) throw new StartError(`This app does not know your company yet. Go to ${HELP_TEXT}, type the code IT gave you and download the support app.`);
        for (let attempt = 1; ; attempt++) {
          try {
            await this.join(code ?? (await ui.askCode()), tenant);
            break;
          } catch (err) {
            // A mistyped or wrong code is asked again (a code passed in by the caller is not).
            if (!(err instanceof StartError && err.retryable) || code !== undefined || attempt >= CODE_ATTEMPTS) throw err;
            ui.notify({ kind: "warning", text: `${err.message} (attempt ${attempt} of ${CODE_ATTEMPTS})` });
          }
        }
      }
      await this.refreshIce(true);
      await this.connectOnce();
    } catch (err) {
      const msg = err instanceof StartError ? err.message : err instanceof SignalClosed ? "The support server refused the connection." : "Could not reach the support server.";
      ui.notify({ kind: "warning", text: msg });
      await this.end("error", msg);
    }
    return this.result;
  }

  /**
   * Service mode: the Jump was accepted, so there is no code to type and no ticket. The session is connected at once; the first consent decision is made for the
   * owner as soon as the first snapshot arrives (the server made them `active` with nothing consented, 4.4).
   */
  async runUnattended(): Promise<SessionResult> {
    const u = this.o.unattended;
    if (!u) throw new Error("not an unattended session");
    this.o.ui.onCommand((c) => this.onUserCommand(c));
    await this.checkHelper();
    this.sessionId = u.sessionId;
    this.endpointToken = u.endpointToken;
    this.transport.setSession(this.sessionId, this.endpointToken);
    this.o.log.append({ type: "session_joined", sessionId: this.sessionId, outcome: "success", detail: { server: this.o.config.serverUrl, via: "device" } });
    try {
      await this.refreshIce(true);
      await this.connectOnce();
      this.maxTimer = setTimeout(() => {
        this.o.ui.notify({ kind: "warning", text: "The time this computer allows for a session is over. Ending it." });
        void this.end("policy", "maxMinutes");
      }, u.maxMinutes * 60_000);
      this.maxTimer.unref();
    } catch (err) {
      if (this.ended) return this.result;   // stopped while connecting (the service shut down): nothing more to say or log
      const msg = err instanceof SignalClosed ? "The support server refused the connection." : "Could not reach the support server.";
      this.o.ui.notify({ kind: "warning", text: msg });
      await this.end("error", msg);
    }
    return this.result;
  }
  private maxTimer?: NodeJS.Timeout;

  /**
   * Windows: `ta-helper job --selftest` must pass, or `shell` is refused for the whole session (design D3, fail closed:
   * there is no unjobbed fallback). Other systems have nothing to check.
   */
  private async checkHelper(): Promise<void> {
    this.checkScreen();
    const r = await this.shell.selfCheck();
    if (r.ok) {
      this.policy.setUnavailable([]);
      return;
    }
    this.policy.setUnavailable(["shell"]);
    this.o.log.append({ type: "helper_selfcheck_failed", outcome: "failure", detail: { reason: r.reason } });
    this.o.ui.notify({ kind: "warning", text: "Running commands is switched off on this computer because the T-Assistance helper did not start. Tell IT." });
  }

  /**
   * Screen view and remote control need the helper. Windows and macOS use the installed binary; Linux only in a
   * development run (the helper is then the synthetic one). Without it the two capabilities are not offered at all.
   */
  private checkScreen(): void {
    const path = this.o.helperPath;
    const osOk = this.platform === "win32" || this.platform === "darwin" || (this.platform === "linux" && this.o.config.dev);
    const present = !!path && (!!this.o.helperSpawn || existsSync(path));
    if (osOk && present) {
      this.policy.setUnavailable([], "screen");
      return;
    }
    this.policy.setUnavailable(["view", "control"], "screen");
    this.o.log.append({ type: "screen_unavailable", outcome: "failure", detail: { reason: !osOk ? "unsupported system" : "ta-helper not found" } });
  }

  // ==================================================================== join
  private async makeEndpoint(): Promise<{ endpoint: EndpointInfo; deviceKey: { kty: string; crv: string; x: string; y: string } }> {
    const pair = (await webcrypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, false, ["sign", "verify"])) as CryptoKeyPair;
    this.privateKey = pair.privateKey;
    const j = (await webcrypto.subtle.exportKey("jwk", pair.publicKey)) as { kty: string; crv: string; x: string; y: string };
    const endpoint: EndpointInfo = {
      kind: "agent",
      platform: this.platform === "win32" ? "windows" : this.platform === "darwin" ? "macos" : "linux",
      protocol: 3,
      hostname: sanitizeForLog(this.o.hostname ?? osHostname(), LIMITS.shortTextChars),
      osUser: sanitizeForLog(this.o.osUser ?? safeUser(), LIMITS.shortTextChars),
      agentVersion: AGENT_VERSION,
    };
    return { endpoint, deviceKey: { kty: j.kty, crv: j.crv, x: j.x, y: j.y } };
  }
  private accept(body: NonNullable<Awaited<ReturnType<SignalTransport["join"]>>["body"]>): void {
    if (typeof body.sessionId !== "string" || typeof body.endpointToken !== "string") throw new StartError("The support server sent an unexpected answer.");
    this.sessionId = body.sessionId;
    this.endpointToken = body.endpointToken;
    this.transport.setSession(this.sessionId, this.endpointToken);
  }

  /**
   * Joins with the one-time link of the download. Returns true when joined. Otherwise the reason has been shown and the code prompt
   * follows (false), or, when no company key is known to type a code for, the run ends (StartError). The link's hash is recorded
   * (and the pending file deleted) after a success or a definite 404, never after a network error or 429.
   */
  private async joinWithTicket(src: JoinTicketSource): Promise<boolean> {
    const t = src.current();
    if (!t) return false;
    const ui = this.o.ui, delays = this.o.linkRetryDelaysMs ?? LINK_RETRY_MS;
    ui.notify({ kind: "info", text: "Connecting to IT…" });
    let unsure = false;   // an earlier try ended without a definite answer
    const gone = (): boolean => {
      const text = unsure ? LINK_UNSURE : LINK_GONE;
      if (this.o.config.tenant ?? src.savedTenant()) { ui.notify({ kind: "warning", text }); return false; }
      throw new StartError(text);
    };
    for (let attempt = 0; ; attempt++) {
      let res: Awaited<ReturnType<SignalTransport["join"]>> | undefined;
      try {
        const id = await this.makeEndpoint();
        res = await this.transport.join({ link: t.link, ...id });
      } catch { res = undefined; }
      if (!res || res.status >= 500) unsure = true;
      if (res && res.status === 404) {
        src.consume(t.link);
        this.o.log.append({ type: "link_join_failed", outcome: "denied", detail: { reason: unsure ? "not_found_after_error" : "not_found" } });
        return gone();
      }
      if (res && res.status >= 200 && res.status <= 299 && res.body) {
        this.accept(res.body);
        src.consume(t.link);
        const b = res.body;
        if (typeof b.tenant === "string" && /^[A-Za-z2-7]{16}$/.test(b.tenant)) src.saveTenant(b.tenant);
        const company = typeof b.company === "string" ? sanitizeForDisplay(b.company, LIMITS.shortTextChars) : "";
        const tech = b.technician && typeof (b.technician as { displayName?: unknown }).displayName === "string" ? sanitizeForDisplay((b.technician as { displayName: string }).displayName, LIMITS.displayNameChars) : "the technician";
        this.o.log.append({ type: "session_joined", sessionId: this.sessionId, outcome: "success", detail: { server: this.o.config.serverUrl, via: "link" } });
        ui.notify({ kind: "info", text: `Connected to IT${company ? ` (${company})` : ""}. Waiting for ${tech} to start.` });
        return true;
      }
      // network error, 429 or another status: retry later, and do not record the link as used
      if (attempt >= delays.length) {
        this.o.log.append({ type: "link_join_failed", outcome: "failure", detail: { reason: res ? `status_${res.status}` : "network" } });
        return gone();
      }
      await new Promise((r) => setTimeout(r, delays[attempt]));
    }
  }

  private async join(rawCode: string, tenant?: string): Promise<void> {
    const code = rawCode.replace(/[\s-]/g, "");
    if (!/^\d{9}$/.test(code)) throw new StartError("That does not look like a join code: it has 9 digits.", true);
    const id = await this.makeEndpoint();
    let res: Awaited<ReturnType<SignalTransport["join"]>>;
    try {
      res = await this.transport.join({ code, ...(tenant ? { tenant } : {}), ...id });
    } catch {
      throw new StartError("Could not reach the support server.");
    }
    if (res.status === 404) throw new StartError("That code is not valid, has expired, or was already used. Ask IT for a new one.", true);
    if (res.status === 429) throw new StartError("Too many attempts. Wait a few minutes and try again.");
    if (res.status < 200 || res.status > 299) throw new StartError(`The support server refused the request (${res.status}).`);
    if (!res.body) throw new StartError("The support server sent an unexpected answer.");
    this.accept(res.body);
    this.o.log.append({ type: "session_joined", sessionId: this.sessionId, outcome: "success", detail: { server: this.o.config.serverUrl } });
  }

  private async refreshIce(first = false): Promise<void> {
    try {
      const list = await this.transport.iceServers();
      if (Array.isArray(list)) {
        this.iceServers = list.filter(
          (x): x is RTCIceServer => typeof x === "object" && x !== null && (typeof (x as RTCIceServer).urls === "string" || Array.isArray((x as RTCIceServer).urls)),
        );
      }
    } catch {
      if (first) this.o.ui.notify({ kind: "warning", text: "Could not get relay (TURN) settings; direct connections only." });
    }
  }

  // ============================================================== signaling
  private async connectOnce(): Promise<void> {
    const handlers = {
      onMessage: (m: ServerToClient) => {
        void this.onSignal(m).catch((err) => this.o.log.append({ type: "internal_error", sessionId: this.sessionId, outcome: "failure", detail: { error: String(err) } }));
      },
      onInvalid: () => this.o.log.append({ type: "signal_invalid_message", sessionId: this.sessionId, outcome: "failure" }),
      onClose: (code: number) => {
        this.link = undefined;
        this.onSignalClosed(code);
      },
    };
    this.connecting = true;
    try {
      this.link = await this.transport.connect(handlers);
    } finally {
      this.connecting = false;
    }
    // The first snapshot can be handled before `connect` returns (the Talio transport delivers it from inside); what it asked to send waits here.
    for (const m of this.preLink.splice(0)) this.link.send(m);
  }
  private connecting = false;
  private readonly preLink: ClientToServer[] = [];

  private sendSignal(msg: ClientToServer): boolean {
    if (this.link) return this.link.send(msg);
    if (this.connecting) {
      this.preLink.push(msg);
      return true;
    }
    return false;
  }

  private async onSignal(m: ServerToClient): Promise<void> {
    if (this.ended) return;
    switch (m.type) {
      case "challenge":
        return; // answered by the transport
      case "welcome":
        this.policy.signalingConnected = true;
        if (this.lossTimer) clearTimeout(this.lossTimer);
        this.lossTimer = undefined;
        this.reconnecting = false;
        this.applySnapshot(m.session);
        this.welcomeWaiter?.resolve();
        this.o.log.append({ type: "signaling_connected", sessionId: this.sessionId, outcome: "success" });
        this.banner();
        return;
      case "session":
        this.applySnapshot(m.session);
        this.refreshPeers();
        this.banner();
        return;
      case "participant_request":
        this.known.set(m.participant.id, { tech: verified(m.technician), name: verified(m.technician).displayName });
        this.rolesOf.set(m.participant.id, [...(m.participant.technician.roles ?? [])]);
        this.policy.setCeiling(m.participant.id, m.participant.ceiling);
        this.askParticipant(m.participant.id, m.requested, false);
        return;
      case "consent_request":
        if (this.policy.has(m.participantId)) this.askParticipant(m.participantId, m.requested, true);
        return;
      case "commit_request":
        this.offerChain = this.offerChain.then(() => this.onCommitRequest(m.from)).catch(() => undefined);
        return;
      case "offer":
        this.offerChain = this.offerChain.then(() => this.onOffer(m.from, m.sdp)).catch(() => undefined);
        return;
      case "ice":
        void this.peers.get(m.from)?.addIce(m.candidate);
        return;
      case "op_authorized": {
        const p = this.pendingOps.get(m.opId);
        if (!p) return;
        clearTimeout(p.timer);
        this.pendingOps.delete(m.opId);
        p.resolve(m.ok ? { ok: true } : { ok: false, code: m.reason ?? "not_authorized_by_server" });
        return;
      }
      case "participant_gone":
        await this.cleanupParticipant(m.participantId, m.reason);
        this.banner();
        return;
      case "end":
        await this.end("server", m.reason);
        return;
      case "error":
        this.o.log.append({ type: "server_error", sessionId: this.sessionId, outcome: "failure", detail: { code: m.code, message: m.message } });
        return;
      case "ping":
        this.sendSignal({ type: "pong" });
        return;
      case "answer":
      case "commit":
        return;
    }
  }

  private onSignalClosed(code: number): void {
    if (this.ended) return;
    this.policy.signalingConnected = false;
    for (const [id, p] of this.pendingOps) {
      clearTimeout(p.timer);
      p.resolve({ ok: false, code: "not_authorized_by_server" });
      this.pendingOps.delete(id);
    }
    if (code === 4410) {
      void this.end("server", "session ended");
      return;
    }
    if (FATAL_CLOSE.has(code)) {
      this.o.ui.notify({ kind: "warning", text: "The support server closed the connection and will not accept this device again." });
      void this.end("error", `signaling closed (${code})`);
      return;
    }
    this.o.ui.notify({ kind: "warning", text: "Lost the connection to the support server. Nothing can be run until it returns." });
    this.banner();
    if (!this.lossTimer) {
      this.lossTimer = setTimeout(() => {
        this.o.ui.notify({ kind: "warning", text: "The connection to the support server did not return. Ending the session." });
        void this.end("signaling_lost");
      }, this.signalLossMs);
    }
    if (!this.reconnecting) void this.reconnectLoop();
  }

  private async reconnectLoop(): Promise<void> {
    this.reconnecting = true;
    while (!this.ended && this.reconnecting) {
      await new Promise((r) => setTimeout(r, this.reconnectDelayMs));
      if (this.ended) return;
      try {
        await this.connectOnce();
        return;
      } catch (err) {
        if (err instanceof SignalClosed && FATAL_CLOSE.has(err.code)) {
          void this.end("error", `signaling closed (${err.code})`);
          return;
        }
        if (err instanceof SignalClosed && err.code === 4410) {
          void this.end("server", "session ended");
          return;
        }
      }
    }
  }

  // ================================================================== ops
  private opAuthorize(msg: Omit<OpAuthorize, "type">): Promise<{ ok: true } | { ok: false; code: ErrorCode }> {
    if (!this.policy.signalingConnected || this.ended) return Promise.resolve({ ok: false, code: "not_authorized_by_server" });
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.pendingOps.delete(msg.opId);
        resolve({ ok: false, code: "timeout" });
      }, this.opTimeoutMs);
      this.pendingOps.set(msg.opId, { resolve, timer });
      if (!this.sendSignal({ type: "op_authorize", ...msg })) {
        clearTimeout(timer);
        this.pendingOps.delete(msg.opId);
        resolve({ ok: false, code: "not_authorized_by_server" });
      }
    });
  }

  private opResult(opId: string, outcome: OpResult["outcome"], detail: OpResult["detail"] = {}): void {
    this.sendSignal({ type: "op_result", opId, outcome, detail });
  }

  // ========================================================== participants
  private applySnapshot(s: Session): void {
    for (const p of s.participants) {
      const v = verified(p.technician);
      this.known.set(p.id, { tech: v, name: v.displayName });
      this.rolesOf.set(p.id, [...(p.technician.roles ?? [])]);
      if (p.state === "left" || p.state === "removed" || p.state === "rejected") {
        if (this.policy.has(p.id) || this.peers.has(p.id)) void this.cleanupParticipant(p.id, p.state);
        continue;
      }
      this.policy.setCeiling(p.id, p.ceiling);
      if (p.isOwner) this.ownerId = p.id;
      // Service mode: the server made the owner active with nothing consented (4.4); the computer's policy decides, once, as soon as it sees them.
      if (this.o.unattended && !this.o.unattended.attended && p.isOwner && p.state === "active" && !this.autoAsked.has(p.id)) {
        this.autoAsked.add(p.id);
        this.askParticipant(p.id, this.o.unattended.requested, false);
      }
    }
  }
  private ownerId = "";
  private readonly rolesOf = new Map<string, string[]>();
  private readonly autoAsked = new Set<string>();

  private async cleanupParticipant(pid: string, reason: string): Promise<void> {
    // Local first: stop everything this person had running, then forget them.
    this.policy.remove(pid);
    await this.requests.abortFor(pid);
    const peer = this.peers.get(pid);
    this.peers.delete(pid);
    peer?.close();
    this.lastCaps.delete(pid);
    this.commits.delete(pid);
    this.sasFailures.delete(pid);
    this.o.log.append({ type: "participant_gone", sessionId: this.sessionId, participantId: pid, detail: { reason } });
    const name = this.known.get(pid)?.name;
    if (name) this.o.ui.notify({ kind: "info", text: `${name} is no longer connected (${reason}).` });
  }

  private enqueueUi<T>(task: () => Promise<T>): Promise<T> {
    const p = this.uiQueue.then(task, task);
    this.uiQueue = p.catch(() => undefined);
    return p;
  }

  private askParticipant(pid: string, requestedRaw: Capability[], upgrade: boolean): void {
    if (this.asking.has(pid)) return;
    const known = this.known.get(pid);
    if (!known) return;
    this.asking.add(pid);
    const requested = requestedRaw.filter((c) => this.caps.includes(c) && !this.policy.isUnavailable(c));
    void this.enqueueUi(async () => {
      try {
        if (this.ended) return;
        const current = upgrade ? this.policy.consentOf(pid) : [];
        const dec = await this.o.ui.askParticipant({ participantId: pid, technician: known.tech, roles: this.rolesOf.get(pid) ?? [], requested, upgrade, current });
        if (this.ended) return;
        const picked = (dec.granted ?? []).filter((c) => requested.includes(c));
        if (upgrade) {
          const next = [...new Set([...current, ...picked])];
          if (picked.length === 0) {
            this.o.log.append({ type: "consent_upgrade_declined", sessionId: this.sessionId, participantId: pid, outcome: "denied", detail: { requested } });
            this.o.ui.notify({ kind: "info", text: `You did not grant ${known.name} the extra access they asked for.` });
            return;
          }
          const askEach = picked.includes("shell") ? dec.askEachCommand : this.policy.askEach(pid);
          this.policy.setConsent(pid, next, askEach);
          this.sendSignal({ type: "consent", participantId: pid, granted: next, askEachCommand: askEach });
          this.o.log.append({ type: "consent_changed", sessionId: this.sessionId, participantId: pid, outcome: "success", detail: { granted: next, askEachCommand: askEach } });
        } else if (picked.length === 0 && this.o.unattended && pid === this.ownerId) {
          // The computer says no (the person declined or did not answer in time, the local cap leaves nothing, no banner could be shown): `session-refuse`, never a downgrade.
          this.policy.remove(pid);
          const why = dec.refusal ?? "declined_by_employee";
          this.o.log.append({ type: "unattended_refused", sessionId: this.sessionId, participantId: pid, outcome: "denied", detail: { reason: why, requested } });
          await this.o.unattended.refuse(why).catch(() => undefined);
          await this.end("policy", why);
        } else if (picked.length === 0) {
          this.policy.remove(pid);
          this.sendSignal({ type: "consent", participantId: pid, granted: null });
          this.o.log.append({ type: "consent_declined", sessionId: this.sessionId, participantId: pid, outcome: "denied", detail: { requested } });
          this.o.ui.notify({ kind: "info", text: `You declined ${known.name}.` });
        } else {
          this.policy.setConsent(pid, picked, dec.askEachCommand && picked.includes("shell"));
          this.sendSignal({ type: "consent", participantId: pid, granted: picked, askEachCommand: dec.askEachCommand && picked.includes("shell") });
          this.o.log.append({ type: "consent_granted", sessionId: this.sessionId, participantId: pid, outcome: "success", detail: { granted: picked, askEachCommand: dec.askEachCommand } });
        }
        this.refreshPeers();
        this.banner();
      } finally {
        this.asking.delete(pid);
      }
    });
  }

  // =============================================================== peers
  /** Step 1 of commit-before-reveal: fix a certificate and commit to its fingerprint before any offer exists. */
  private async onCommitRequest(pid: string): Promise<void> {
    if (this.ended) return;
    if (!this.policy.has(pid) || this.policy.consentOf(pid).length === 0) {
      this.o.log.append({ type: "commit_ignored", sessionId: this.sessionId, participantId: pid, outcome: "denied", detail: { reason: "no local consent" } });
      return;
    }
    // Each round is one more chance for an interceptor to hit a matching 6-digit code, so rounds are rationed.
    const round = this.sasRounds.take(pid);
    if (round === "too_fast") {
      // A retry inside the minimum gap is just ignored (it still used up one unconfirmed round); not a mismatch.
      this.o.log.append({ type: "commit_ignored", sessionId: this.sessionId, participantId: pid, outcome: "denied", detail: { reason: "too soon after the previous round" } });
      return;
    }
    if (round !== "ok") {
      this.commits.delete(pid);
      await this.suspectInterception(pid, `too many security-check rounds (${round})`, this.peers.get(pid));
      return;
    }
    const identity = await (this.o.dtlsIdentity ?? createDtlsIdentity)();
    const nonce = newSasNonce();
    const commitment = await computeSasCommitment(identity.fingerprint, nonce);
    if (this.ended || !this.policy.has(pid)) return;
    this.commits.set(pid, { identity, nonce });
    let deviceSig: string | undefined;
    if (this.o.unattended && !this.o.unattended.attended) {
      // Design 4.5: the device key signs the commitment, so a relay that tampers with the mailbox cannot slip in its own fingerprint without a person typing a code.
      try {
        deviceSig = bytesToBase64Url(await this.o.unattended.deviceKey.sign(new TextEncoder().encode(deviceCommitMessage(this.sessionId, pid, commitment))));
      } catch (err) {
        this.commits.delete(pid);
        this.o.log.append({ type: "device_sign_failed", sessionId: this.sessionId, participantId: pid, outcome: "failure", detail: { error: String(err) } });
        return;
      }
      if (this.ended || !this.policy.has(pid)) return;
    }
    this.sendSignal({ type: "commit", to: pid, commitment, ...(deviceSig ? { deviceSig } : {}) });
  }

  private async onOffer(pid: string, sdp: string): Promise<void> {
    if (this.ended) return;
    if (!this.policy.has(pid) || this.policy.consentOf(pid).length === 0) {
      this.o.log.append({ type: "offer_ignored", sessionId: this.sessionId, participantId: pid, outcome: "denied", detail: { reason: "no local consent" } });
      return;
    }
    // An offer without a prior commitment is never answered: it could be part of a fingerprint-matching attack.
    const commit = this.commits.get(pid);
    this.commits.delete(pid);
    if (!commit) {
      this.o.log.append({ type: "offer_ignored", sessionId: this.sessionId, participantId: pid, outcome: "denied", detail: { reason: "no commitment" } });
      return;
    }
    const old = this.peers.get(pid);
    if (old) {
      this.peers.delete(old.participantId);
      old.close();
      this.sendSignal({ type: "sas_reset", participantId: pid });
    }
    this.policy.setSas(pid, false);
    await this.refreshIce();
    const peer = new Peer(
      pid,
      this.o.rtc,
      this.iceServers,
      {
        onIce: (p, candidate) => void this.sendSignal({ type: "ice", to: p, candidate }),
        onCtlOpen: (pr) => this.onCtlOpen(pr),
        onCtlMessage: (pr, data) => {
          if (this.peers.get(pr.participantId) === pr) this.requests.handle(pr.participantId, data);
        },
        onScreenChannel: (pr, _sink) => {
          if (this.peers.get(pr.participantId) === pr) this.screen.onScreenChannelOpen(pr.participantId);
        },
        onInputChannel: (pr, ch) => {
          ch.onmessage = (e) => {
            if (this.peers.get(pr.participantId) === pr) this.screen.onInput(pr.participantId, e.data);
          };
        },
        onFileChannel: (pr, ch) => {
          if (this.peers.get(pr.participantId) === pr) this.requests.onFileChannel(pr.participantId, ch);
          else ch.close();
        },
        onClosed: (pr) => {
          if (this.ended) return;
          if (this.peers.get(pr.participantId) === pr) {
            this.peers.delete(pr.participantId);
            this.verifyPending.delete(pr.participantId);
            void this.requests.abortFor(pr.participantId);
            this.policy.setSas(pr.participantId, false);
            // A closed connection is not a mismatch: tell the server the SAS no longer holds.
            this.sendSignal({ type: "sas_reset", participantId: pr.participantId });
            this.banner();
          }
        },
      },
      commit.identity,
    );
    this.peers.set(pid, peer);
    let answer: { answerSdp: string; sas: string };
    try {
      answer = await peer.accept(sdp);
    } catch (err) {
      this.o.log.append({ type: "offer_rejected", sessionId: this.sessionId, participantId: pid, outcome: "failure", detail: { error: String(err) } });
      this.peers.delete(pid);
      peer.close();
      return;
    }
    if (this.ended || this.peers.get(pid) !== peer) return;
    this.sendSignal({ type: "answer", to: pid, sdp: answer.answerSdp, nonce: commit.nonce });
    // Service mode: no typed code unless the person was asked; the console proves the device key first (`device_verified` on ctl, design 4.5).
    // An attended (Get help) session has no device key step: the person types the code, as in any attended session.
    if (this.o.unattended && !this.o.unattended.attended) this.verifyPending.set(pid, { peer, sas: answer.sas });
    else this.confirmSas(pid, peer, answer.sas);
  }

  private readonly verifyPending = new Map<string, { peer: Peer; sas: string }>();

  /**
   * The console checked `deviceSig` against the asset's key and its own pin and says so on `ctl` (4.5 step 3). Accepted once, only for the association this agent committed to
   * and only while that connection is up. Under `ask` the typed code follows; otherwise the device key replaces it.
   */
  private async onDeviceVerified(pid: string): Promise<void> {
    const u = this.o.unattended;
    const pv = this.verifyPending.get(pid);
    if (!u || !pv || this.ended || pv.peer.isClosed || this.peers.get(pid) !== pv.peer) {
      this.o.log.append({ type: "device_verified_ignored", sessionId: this.sessionId, participantId: pid, outcome: "denied" });
      return;
    }
    this.verifyPending.delete(pid);
    const name = this.known.get(pid)?.name ?? "the technician";
    if (u.typedCode) {
      // Under `ask` both are needed: the device key and the code the person types.
      const ok = await this.enqueueUi(async () => {
        if (this.ended || pv.peer.isClosed || this.peers.get(pid) !== pv.peer) return null;
        const typed = await this.o.ui.enterSas(name);
        if (this.ended || pv.peer.isClosed || this.peers.get(pid) !== pv.peer) return null;
        return typed !== null && typed.replace(/\D/g, "") === pv.sas;
      });
      if (ok === null) return;
      if (!ok) {
        this.sendSignal({ type: "sas_result", participantId: pid, matched: false });
        this.o.log.append({ type: "sas_mismatch", sessionId: this.sessionId, participantId: pid, outcome: "failure" });
        await this.afterFailedSas(pid, name, pv.peer);
        this.refreshPeers();
        this.banner();
        return;
      }
    }
    this.policy.setSas(pid, true);
    this.sendSignal({ type: "sas_result", participantId: pid, matched: true, via: "device_key" });
    if (u.typedCode) this.sendSignal({ type: "sas_result", participantId: pid, matched: true, via: "typed" });
    this.o.log.append({ type: "sas_confirmed", sessionId: this.sessionId, participantId: pid, outcome: "success", detail: { via: u.typedCode ? "device_key+typed" : "device_key" } });
    this.sasRounds.confirm(pid);
    void this.requests.releaseChat(pid);
    this.refreshPeers();
    this.banner();
  }

  /**
   * Someone signed in while a session that began with nobody there is running (design 5.4). The banner appears at once; under `ask` the screen view and control are
   * paused until the person allows them again (commands and the rest go on).
   */
  async personArrived(whenPresent: "ask" | "notify"): Promise<void> {
    if (!this.o.unattended || this.o.unattended.attended || this.ended) return;
    this.o.log.append({ type: "person_arrived", sessionId: this.sessionId, outcome: "success", detail: { whenPresent } });
    this.lastBannerKey = "";
    this.banner();
    if (whenPresent !== "ask") return;
    const had = new Map<string, Capability[]>();
    for (const pid of this.policy.participants()) {
      const c = this.policy.consentOf(pid).filter((x) => x === "view" || x === "control");
      if (c.length) had.set(pid, c);
    }
    if (had.size === 0) return;
    await this.revokeLocal(["view", "control"], "person_signed_in");
    for (const [pid, caps] of had) this.askParticipant(pid, caps, true);
  }

  private async onBannerLost(): Promise<void> {
    if (this.ended || !this.o.unattended) return;
    const p = await this.o.unattended.presence().catch(() => undefined);
    if (p?.state === "nobody") return;
    this.o.ui.notify({ kind: "warning", text: "The notice that tells you IT is connected could not be shown, so the session was ended." });
    await this.end("policy", "banner_lost");
  }

  /** The employee types the code the technician reads out; a displayed code answered with "y" would be too easy to wave through. */
  private confirmSas(pid: string, peer: Peer, sas: string): void {
    const name = this.known.get(pid)?.name ?? "the technician";
    void this.enqueueUi(async () => {
      if (this.ended || peer.isClosed || this.peers.get(pid) !== peer) return;
      const typed = await this.o.ui.enterSas(name);
      if (this.ended || peer.isClosed || this.peers.get(pid) !== peer) return;
      const ok = typed !== null && typed.replace(/\D/g, "") === sas;
      this.policy.setSas(pid, ok);
      this.sendSignal({ type: "sas_result", participantId: pid, matched: ok });
      this.o.log.append({ type: ok ? "sas_confirmed" : "sas_mismatch", sessionId: this.sessionId, participantId: pid, outcome: ok ? "success" : "failure" });
      if (ok) {
        this.sasRounds.confirm(pid);
        void this.requests.releaseChat(pid);
      }
      else await this.afterFailedSas(pid, name, peer);
      this.refreshPeers();
      this.banner();
    });
  }

  /** A wrong code (or a suspected interception) closes that peer; the second one removes the participant. */
  private async afterFailedSas(pid: string, name: string, peer?: Peer): Promise<void> {
    const n = (this.sasFailures.get(pid) ?? 0) + 1;
    this.sasFailures.set(pid, n);
    const remove = n >= LIMITS.sasMismatchesBeforeRemoval;
    this.o.ui.notify({
      kind: "warning",
      text: remove
        ? `The security check failed for ${name} again. They have been removed from this session. Someone may be intercepting the connection; tell IT.`
        : `The security check failed for ${name}. The connection was closed. Someone may be intercepting it; tell IT.`,
    });
    if (peer) this.peers.delete(pid);
    await this.requests.abortFor(pid);
    peer?.close();
    if (remove) await this.cleanupParticipant(pid, "sas_mismatch");
    this.refreshPeers();
    this.banner();
  }

  /** Over the round limit: treated exactly like a mismatch (reported to the server, counted, closes the peer). */
  private async suspectInterception(pid: string, why: string, peer?: Peer): Promise<void> {
    const name = this.known.get(pid)?.name ?? "the technician";
    this.policy.setSas(pid, false);
    this.sendSignal({ type: "sas_result", participantId: pid, matched: false });
    this.o.log.append({ type: "sas_mismatch", sessionId: this.sessionId, participantId: pid, outcome: "failure", detail: { reason: why } });
    await this.afterFailedSas(pid, name, peer);
  }

  private capsEvent(pid: string) {
    return { t: "caps" as const, effective: this.policy.effective(pid), sasConfirmed: this.policy.sasOf(pid) };
  }

  private onCtlOpen(peer: Peer): void {
    const pid = peer.participantId;
    const caps = this.capsEvent(pid);
    peer.sendCtl(
      JSON.stringify({
        t: "hello",
        agentVersion: AGENT_VERSION,
        platform: this.platform === "win32" ? "windows" : this.platform === "darwin" ? "macos" : "linux",
        shells: this.shell.availableShells(),
        effective: caps.effective,
        sasConfirmed: caps.sasConfirmed,
        maxFileBytes: this.o.config.maxFileBytes,
        features: [...(this.policy.isUnavailable("view") ? [] : (["screen"] as const)), ...(this.policy.isUnavailable("control") ? [] : (["control"] as const))],
      }),
    );
    this.lastCaps.set(pid, JSON.stringify([caps.effective, caps.sasConfirmed]));
  }

  /** Tell each technician what they can currently do (only when it changed). */
  private refreshPeers(): void {
    for (const [pid, peer] of this.peers) {
      const caps = this.capsEvent(pid);
      const key = JSON.stringify([caps.effective, caps.sasConfirmed]);
      if (this.lastCaps.get(pid) === key) continue;
      if (peer.sendCtl(JSON.stringify(caps))) this.lastCaps.set(pid, key);
    }
  }

  private banner(): void {
    const state: BannerState = {
      connected: this.policy.signalingConnected,
      technicians: this.policy
        .participants()
        .filter((pid) => this.policy.consentOf(pid).length > 0)
        .map((pid) => ({ participantId: pid, name: this.known.get(pid)?.name ?? "technician", effective: this.policy.effective(pid), sasConfirmed: this.policy.sasOf(pid) })),
    };
    // The same state is not printed twice in a row (several events can lead to the same banner).
    const key = JSON.stringify(state);
    if (key === this.lastBannerKey) return;
    this.lastBannerKey = key;
    this.o.ui.showBanner(state);
  }
  private lastBannerKey = "";

  // ========================================================== employee input
  private onUserCommand(cmd: UserCommand): void {
    switch (cmd.kind) {
      case "end":
        void this.end("employee");
        return;
      case "say":
        void this.requests.say(cmd.text).then((n) => {
          if (n === 0) this.o.ui.notify({ kind: "info", text: "Nobody can receive chat messages right now." });
        });
        return;
      case "status":
        this.banner();
        return;
      case "revoke":
        void this.revoke(cmd.capability, cmd.participant);
        return;
    }
  }

  /** Local-first revoke (design 6.4 item 23). */
  async revoke(cap: Capability, filter?: string): Promise<number> {
    const f = filter?.toLowerCase();
    const targets = this.policy.participants().filter((pid) => this.policy.consentOf(pid).includes(cap) && (!f || (this.known.get(pid)?.name ?? "").toLowerCase().includes(f)));
    if (targets.length === 0) {
      this.o.ui.notify({ kind: "info", text: `Nobody currently has "${cap}" access.` });
      return 0;
    }
    for (const pid of targets) {
      this.policy.revoke(pid, [cap]);
      await this.requests.abortFor(pid, [cap]);
      this.refreshPeers();
      const remaining = this.policy.consentOf(pid);
      this.sendSignal({ type: "consent", participantId: pid, granted: remaining, askEachCommand: this.policy.askEach(pid) });
      this.o.log.append({ type: "consent_revoked", sessionId: this.sessionId, participantId: pid, outcome: "success", detail: { capability: cap, remaining } });
      this.o.ui.notify({ kind: "info", text: `Revoked "${cap}" for ${this.known.get(pid)?.name ?? "technician"}.` });
    }
    this.banner();
    return targets.length;
  }

  /**
   * The employee pressed a button on the banner (design 5.3, checklist 30): the policy changes first and synchronously,
   * the decision is written to the local log, and only then do the stream stop and the server and technicians hear.
   */
  async revokeLocal(caps: Capability[], reason: string): Promise<void> {
    const targets = this.policy.participants().filter((pid) => caps.some((c) => this.policy.consentOf(pid).includes(c)));
    const removed = new Map<string, Capability[]>();
    for (const pid of targets) {
      const r = this.policy.revoke(pid, caps);
      removed.set(pid, r);
      this.o.log.append({ type: "consent_revoked_local", sessionId: this.sessionId, participantId: pid, outcome: "success", detail: { capabilities: r, remaining: this.policy.consentOf(pid), reason } });
    }
    for (const pid of targets) {
      await this.requests.abortFor(pid, removed.get(pid));
      this.refreshPeers();
      this.sendSignal({ type: "consent", participantId: pid, granted: this.policy.consentOf(pid), askEachCommand: this.policy.askEach(pid) });
      this.o.log.append({ type: "consent_revoked", sessionId: this.sessionId, participantId: pid, outcome: "success", detail: { capability: (removed.get(pid) ?? []).join(","), remaining: this.policy.consentOf(pid) } });
    }
    if (targets.length) this.o.ui.notify({ kind: "info", text: "Screen sharing and remote control were stopped." });
    this.banner();
  }

  // ==================================================================== end
  async end(reason: SessionEndReason, message?: string): Promise<void> {
    if (this.ended) return;
    this.ended = true;
    this.policy.signalingConnected = false;
    if (this.lossTimer) clearTimeout(this.lossTimer);
    if (this.maxTimer) clearTimeout(this.maxTimer);
    this.reconnecting = false;
    for (const p of this.pendingOps.values()) {
      clearTimeout(p.timer);
      p.resolve({ ok: false, code: "session_ended" });
    }
    this.pendingOps.clear();
    await this.requests.abortAll();
    for (const p of [...this.peers.values()]) p.close();
    this.peers.clear();
    const link = this.link;
    this.link = undefined;
    if (link) await link.close({ sendEnd: reason !== "server", ...(reason === "person" ? { by: "person" as const } : {}) });
    this.o.log.append({ type: "session_ended", sessionId: this.sessionId || undefined, outcome: reason === "error" ? "failure" : "success", detail: { reason, ...(message ? { message } : {}) } });
    this.o.ui.notify({ kind: "info", text: reason === "employee" || reason === "person" ? "Session ended. Nobody has access to this computer now." : `Session ended (${message ?? reason}). Nobody has access to this computer now.` });
    this.resolveResult({ reason, message, sessionId: this.sessionId || undefined });
  }
}

function safeUser(): string {
  try {
    return userInfo().username;
  } catch {
    return "unknown";
  }
}
