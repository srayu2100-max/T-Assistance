// The service (design D4, D5, 5.4): what runs on an enrolled company computer as SYSTEM (Windows, hosted by `ta-helper svc`) or root (a LaunchDaemon).
//   start -> enrol from enrol.json (device key, proof of possession) -> pending -> approved -> the doorbell (Realtime) -> bell -> poll -> Jump -> a session.
// The computer decides every Jump itself: server policy ∩ the local cap (agent.config.json), presence, hours. A refusal is `device.session-refuse` with a reason.
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { homedir } from "node:os";
import { createHash } from "node:crypto";
import { EnrolFileSchema, LIMITS, sanitizeForLog, type Capability, type DevicePolicy, type EnrolFile, type TaDeviceMailMsg, type TaDeviceState } from "@t-assistance/protocol";
import type { PeerConnectionCtor } from "@t-assistance/rtc-client";
import type { AgentConfig, UnattendedConfig } from "../config.js";
import type { SpawnFn } from "../helper.js";
import type { LocalLog } from "../locallog.js";
import { AGENT_VERSION, AgentSession, type AgentSessionOptions, type SessionResult } from "../session.js";
import { DeviceClient, DeviceRequestError, DeviceRevokedError, enrolDevice } from "./device.js";
import type { DeviceKey } from "./devkey.js";
import { collectFacts, enrolFacts, localIps, type Facts } from "./facts.js";
import { readingOf, type PresenceSource } from "./presence.js";
import { RealtimeClient, realtimeUrlFor, type RealtimeOptions } from "./realtime.js";
import { ConsoleUserRunAs, deskCommand, type RunAs } from "./runas.js";
import { WorkerFileIo, defaultWorkerCommand, type WorkerCommand } from "./fileworker.js";
import type { ExecContext } from "../ops/shell.js";
import { drainHelpSpool } from "./helpspool.js";
import { StateStore, type DeviceState } from "./state.js";
import { TrayHost } from "./tray.js";
import { ServiceUi } from "./ui.js";
import { decideHelp, decideJump, effectivePolicy, type PresenceReading } from "./unattended.js";

export interface DeviceServiceOptions {
  config: AgentConfig;
  /** Absolute path of agent.config.json; the local cap is written here once, from the first enrol.json, when it holds none. */
  configFile: string;
  /** `%ProgramData%\T-Assistance` or `/Library/Application Support/T-Assistance`: state.json and enrol.json live here. */
  dataDir: string;
  log: LocalLog;
  helperPath: string;
  key: DeviceKey;
  presence: PresenceSource;
  rtc: PeerConnectionCtor;
  platform?: NodeJS.Platform;
  /** Tests: who operations run as, and how the desk helper is started (default: the console user / `runas-user` or `launchctl asuser`). */
  runas?: RunAs;
  deskCommand?: () => { file: string; args: string[] } | null;
  /** Tests: how the file worker (file I/O as the signed-in person) is started. Default: this program in `file-worker` mode, as the person. */
  fileWorkerCommand?: (exec: ExecContext) => WorkerCommand | null;
  /** Folder used for the session's own bookkeeping (default: the service account's home). */
  home?: string;
  /** The "Get help" tray helper; default on. */
  tray?: boolean;
  /** Environment for the tray helper only (tests keep it apart from the session helper). */
  trayEnv?: NodeJS.ProcessEnv;
  fetch?: typeof fetch;
  facts?: () => Promise<Facts>;
  helperSpawn?: SpawnFn;
  helperEnv?: NodeJS.ProcessEnv;
  now?: () => number;
  /** Monotonic milliseconds (default `performance.now`); tests move it. */
  monotonic?: () => number;
  /** Test hooks for the session each Jump starts (SAS limits, DTLS identity, timeouts, a fake shell). */
  sessionOptions?: Partial<AgentSessionOptions>;
  askTimeoutMs?: number;
  realtime?: Partial<Pick<RealtimeOptions, "WebSocketImpl" | "backoffMs" | "heartbeatMs" | "maxBackoffMs">>;
  /** Intervals (defaults: a heartbeat and poll every 15 minutes, a pending computer is asked every minute, presence is read every 15 s during a session). */
  intervals?: { heartbeatMs?: number; pendingMs?: number; presenceMs?: number; enrolWatchMs?: number; trayMs?: number };
}

const RETRY_MS = 30_000;
/** An unbroken run of 401s this long clears the enrolment (see `unauthorized`). */
export const UNAUTHORIZED_CLEAR_DAYS = 30;
const UNAUTHORIZED_CLEAR_MS = UNAUTHORIZED_CLEAR_DAYS * 86_400_000;

export class DeviceService {
  private readonly store: StateStore;
  private state: DeviceState | null = null;
  private client?: DeviceClient;
  private rt?: RealtimeClient;
  private rtDoorbell: string | null = null;
  private session?: AgentSession;
  private running = false;
  private timer?: NodeJS.Timeout;
  private pollLock: Promise<unknown> = Promise.resolve();
  private anonKey: string | null = null;
  private tray?: TrayHost;
  private rejectedToken = "";
  private lastReading: PresenceReading = { state: "unknown", user: null, locked: false, idleS: null };
  private readonly runas: RunAs;
  private local: UnattendedConfig | undefined;
  private readonly platform: NodeJS.Platform;
  private readonly now: () => number;
  private readonly mono: () => number;
  /** For tests and the status line. */
  readonly events: Array<{ at: number; what: string }> = [];

  constructor(private readonly o: DeviceServiceOptions) {
    this.platform = o.platform ?? process.platform;
    this.now = o.now ?? Date.now;
    this.mono = o.monotonic ?? (() => performance.now());
    this.store = new StateStore(join(o.dataDir, "state.json"));
    this.runas = o.runas ?? new ConsoleUserRunAs(o.presence);
    this.local = o.config.unattended;
  }

  get currentState(): DeviceState | null {
    return this.state;
  }
  get activeSession(): AgentSession | undefined {
    return this.session;
  }
  get realtimeJoined(): boolean {
    return this.rt?.isJoined ?? false;
  }

  private note(what: string, detail: Record<string, string | number | boolean | null> = {}): void {
    this.events.push({ at: this.now(), what });
    try {
      this.o.log.append({ type: `service_${what}`, detail });
    } catch {
      /* the local log is a record, not a gate: a full disk or a missing folder must not stop the service */
    }
  }
  private get iv() {
    const i = this.o.intervals ?? {};
    return {
      heartbeatMs: i.heartbeatMs ?? LIMITS.deviceHeartbeatMinutes * 60_000,
      pendingMs: i.pendingMs ?? 60_000,
      presenceMs: i.presenceMs ?? 15_000,
      enrolWatchMs: i.enrolWatchMs ?? 60_000,
      trayMs: i.trayMs ?? 30_000,
    };
  }

  // ----------------------------------------------------------------- lifecycle
  async start(): Promise<void> {
    if (this.running) return;
    this.running = true;
    this.note("started");
    this.state = this.store.load();
    if (this.state) this.attach(this.state);
    this.schedule(0);
    if (this.o.tray !== false) this.tray = new TrayHost({
      helperPath: this.o.helperPath,
      command: () => this.deskCmd(),
      log: this.o.log,
      spawn: this.o.helperSpawn,
      env: this.o.trayEnv ?? this.o.helperEnv,
      onHelp: async (problem) => {
        if (!this.client || this.state?.state !== "active") return;
        await this.client.help(problem, this.lastReading.user);
      },
    });
  }

  async stop(): Promise<void> {
    this.running = false;
    if (this.timer) clearTimeout(this.timer);
    this.rt?.stop();
    this.rt = undefined;
    await this.tray?.stop();
    await this.session?.end("employee").catch(() => undefined);
  }

  private schedule(ms: number): void {
    if (!this.running) return;
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.tick(), ms);
    this.timer.unref?.();
  }

  /** Folders no file operation may ever touch, even by name: the agent's data (device key, state, enrolment), its config and install folder, and its logs. */
  private agentFolders(): string[] {
    const out = [this.o.dataDir, dirname(this.o.configFile), this.o.log.dir];
    if (this.o.helperPath) out.push(dirname(this.o.helperPath));
    if (this.platform === "darwin") out.push("/Library/Logs", "/Library/Application Support/T-Assistance");
    if (this.platform === "win32") out.push(join(process.env.ProgramData ?? "C:\\ProgramData", "T-Assistance"));
    return [...new Set(out)];
  }

  private deskCmd(): { file: string; args: string[] } | null {
    // The console user's uid is only known to the presence helper; the last reading is good enough (a stale one just fails to start and is retried).
    return this.o.deskCommand ? this.o.deskCommand() : deskCommand(this.platform, this.o.helperPath, this.consoleWho);
  }
  private consoleWho: { uid?: number; gid?: number; user?: string } | undefined;

  // ----------------------------------------------------------------------- tick
  /** One round: enrol if needed, else heartbeat (which also tells a pending computer when it is approved) and poll. */
  async tick(): Promise<void> {
    if (!this.running) return;
    let next = this.iv.heartbeatMs;
    try {
      const info = await this.o.presence.read();
      this.lastReading = readingOf(info);
      this.consoleWho = info.consoleUser ? { ...(info.uid !== undefined ? { uid: info.uid } : {}), ...(info.gid !== undefined ? { gid: info.gid } : {}), user: info.consoleUser } : undefined;
      // Windows: the service starts the tray inside the person's session. macOS: a LaunchAgent runs it and spools the text (see helpspool.ts).
      if (this.platform === "darwin") await this.drainSpool(info.uid);
      else void this.tray?.ensure(info.consoleUser !== null && info.consoleUser !== "");
      if (!this.state) next = await this.enrolStep();
      else next = await this.deviceStep();
    } catch (e) {
      if (e instanceof DeviceRevokedError) next = await this.unauthorized();
      else {
        this.note("error", { error: sanitizeForLog(String(e), 200) });
        next = e instanceof DeviceRequestError && e.retryAfterSeconds ? e.retryAfterSeconds * 1000 : RETRY_MS;
      }
    }
    this.schedule(next);
  }

  private async drainSpool(uid: number | undefined): Promise<void> {
    if (!this.client || this.state?.state !== "active") return;
    for (const r of drainHelpSpool(join(this.o.dataDir, "help"), uid)) {
      await this.client.help(r.problem, this.lastReading.user).catch((e) => this.note("help_failed", { error: sanitizeForLog(String(e), 200) }));
    }
  }

  // -------------------------------------------------------------------- enrolment
  private enrolCandidates(): string[] {
    return [join(this.o.dataDir, "enrol.json"), join(dirname(this.o.configFile), "enrol.json")];
  }

  /** Reads the first enrol.json that parses; a stray or expired one is ignored (and said so once). */
  private readEnrol(): { file: string; enrol: EnrolFile } | null {
    for (const file of this.enrolCandidates()) {
      if (!existsSync(file)) continue;
      try {
        const e = EnrolFileSchema.safeParse(JSON.parse(readFileSync(file, "utf8")));
        if (!e.success) {
          this.note("enrol_file_invalid", { file });
          continue;
        }
        if (Date.parse(e.data.expiresAt) <= this.now()) {
          this.note("enrol_file_expired", { file });
          continue;
        }
        return { file, enrol: e.data };
      } catch {
        this.note("enrol_file_unreadable", { file });
      }
    }
    return null;
  }

  private async enrolStep(): Promise<number> {
    const found = this.readEnrol();
    if (!found) return this.iv.enrolWatchMs;   // nothing pushed yet (Group Policy or MDM may deliver it later)
    const { file, enrol } = found;
    const tokenHash = createHash("sha256").update(enrol.token).digest("hex");
    if (tokenHash === this.rejectedToken) return this.iv.enrolWatchMs;
    // The file can neither redirect the computer to another server nor to another company: the agent's own config is the authority.
    if (stripSlash(enrol.url) !== stripSlash(this.o.config.serverUrl) || (this.o.config.tenant && this.o.config.tenant.toUpperCase() !== enrol.tenant.toUpperCase())) {
      this.note("enrol_file_other_server");
      this.rejectedToken = tokenHash;
      return this.iv.enrolWatchMs;
    }
    // The local cap comes from the installer's policy, once, and is then only ever read (design D4).
    if (!this.local) {
      this.local = { maxCaps: [...enrol.policy.caps], allowWhenNobody: enrol.policy.whenNobody === "senior", ...(enrol.anonKey ? { anonKey: enrol.anonKey } : {}) };
      this.writeLocalCap(this.local);
    }
    this.anonKey = this.local.anonKey ?? enrol.anonKey ?? null;
    const facts = await (this.o.facts ?? (() => collectFacts({ platform: this.platform })))();
    let out: { assetId: string };
    try {
      out = await enrolDevice({ serverUrl: this.o.config.serverUrl, tenant: enrol.tenant, token: enrol.token, key: this.o.key, facts: enrolFacts(facts, AGENT_VERSION), fetch: this.o.fetch });
    } catch (e) {
      if (e instanceof DeviceRequestError && e.status === 404) {
        // The same 404 for every kind of failure: this token is no good (expired, revoked, another company). Wait for a new file.
        this.rejectedToken = tokenHash;
        this.note("enrol_rejected");
        return this.iv.enrolWatchMs;
      }
      throw e;
    }
    const jwk = await this.o.key.publicKey();
    const { deviceKeyThumbprint } = await import("@t-assistance/protocol");
    const st: DeviceState = {
      v: 1, assetId: out.assetId, thumbprint: await deviceKeyThumbprint(jwk), serverUrl: this.o.config.serverUrl, tenant: enrol.tenant, ctrReserved: 0, after: 0, state: "pending",
      doorbell: null, connection: enrol.policy.connection, policy: null, enrolledAt: new Date(this.now()).toISOString(),
    };
    this.store.save(st);
    this.state = st;
    this.attach(st);
    // The token has done its job; the file is removed so it is not left lying around (a re-push by GPO is ignored: the computer is enrolled).
    try {
      rmSync(file, { force: true });
    } catch {
      /* a read-only share: harmless */
    }
    this.note("enrolled", { assetId: out.assetId });
    return 0;   // ask at once whether it is approved
  }

  private writeLocalCap(cap: UnattendedConfig): void {
    try {
      const f = this.o.configFile;
      const cur = existsSync(f) ? (JSON.parse(readFileSync(f, "utf8")) as Record<string, unknown>) : {};
      cur.unattended = cap;
      const tmp = `${f}.tmp`;
      writeFileSync(tmp, JSON.stringify(cur, null, 2) + "\n");
      renameSync(tmp, f);
      this.note("local_cap_written", { caps: cap.maxCaps.join(","), allowWhenNobody: cap.allowWhenNobody });
    } catch (e) {
      // Without a written cap the in-memory copy still holds for this run; the next run derives the same one from the same file only if it still exists, so say so.
      this.note("local_cap_not_written", { error: sanitizeForLog(String(e), 200) });
    }
  }

  private attach(st: DeviceState): void {
    this.client = new DeviceClient({
      serverUrl: this.o.config.serverUrl, assetId: st.assetId, key: this.o.key, ctrReserved: st.ctrReserved, fetch: this.o.fetch,
      persistCtr: (r) => {
        if (this.state) this.store.save((this.state = { ...this.state, ctrReserved: r }));
      },
    });
    this.anonKey ??= this.local?.anonKey ?? null;
  }

  private osLabel?: string;
  /** The real operating system name ("Windows 11 Pro", "macOS 14.5"), as the facts report it: Talio shows it, not "win32". Read once. */
  private async osName(): Promise<string> {
    if (this.osLabel === undefined) {
      try {
        this.osLabel = (await (this.o.facts ?? (() => collectFacts({ platform: this.platform })))()).os;
      } catch {
        this.osLabel = this.platform === "win32" ? "Windows" : this.platform === "darwin" ? "macOS" : this.platform;
      }
    }
    return this.osLabel;
  }

  // ----------------------------------------------------------------------- device
  private async deviceStep(): Promise<number> {
    const client = this.client!;
    const r = this.lastReading;
    let hb: TaDeviceState;
    try {
      hb = await client.heartbeat({ agentVersion: AGENT_VERSION, user: r.user ? r.user.slice(0, 120) : null, presence: r.state, uptimeS: Math.floor(process.uptime()), os: (await this.osName()).slice(0, 120), ips: localIps() });
    } catch (e) {
      // The server allows one heartbeat a minute (429). That says nothing about the state or the mailbox: ask `device.state` (not limited) and carry on.
      if (!(e instanceof DeviceRequestError && e.status === 429)) throw e;
      hb = await client.state();
    }
    if (this.state?.unauthorizedSince !== undefined) {
      const { unauthorizedSince: _gone, unauthorizedMs: _ms, ...rest } = this.state;
      this.lastUnauthorizedMono = undefined;
      this.store.save((this.state = rest));
      this.note("authorized_again");
    }
    await this.applyState(hb);
    if (hb.state === "pending") return this.iv.pendingMs;
    if (hb.state !== "active") {
      // The real server answers 401 for a disabled or removed computer and never reports those states; if one ever does say "removed", believe it. Anything else waits.
      if (hb.state === "removed") {
        await this.revoked("the server says this computer was removed");
        return this.iv.enrolWatchMs;
      }
      return this.unauthorized();
    }
    await this.pollNow();
    return hb.connection === "standby" ? this.iv.heartbeatMs : this.iv.heartbeatMs;
  }

  private async applyState(s: { state: string; doorbell: string | null; connection: "always" | "standby"; policy: DevicePolicy | null }): Promise<void> {
    const cur = this.state!;
    const next: DeviceState = { ...cur, state: s.state === "active" ? "active" : "pending", doorbell: s.doorbell, connection: s.connection, policy: s.policy ?? cur.policy };
    if (JSON.stringify(next) !== JSON.stringify(cur)) this.store.save((this.state = next));
    if (s.state === "active" && s.doorbell && s.connection === "always" && this.anonKey) this.ringOn(s.doorbell);
    else this.ringOff();
  }

  private ringOn(doorbell: string): void {
    if (this.rt && this.rtDoorbell === doorbell) return;
    this.ringOff();
    const url = this.local?.realtimeUrl ?? realtimeUrlFor(this.o.config.serverUrl);
    this.rtDoorbell = doorbell;
    this.rt = new RealtimeClient({
      url, anonKey: this.anonKey!, doorbell, ...this.o.realtime,
      onBell: () => void this.pollNow().catch((e) => this.onPollError(e)),
      // After every (re)join, ask once: a bell may have rung while the link was down.
      onJoined: () => void this.pollNow().catch((e) => this.onPollError(e)),
    });
    this.rt.start();
    this.note("doorbell_subscribed", { topic: `ta:d:${doorbell}` });
  }
  private ringOff(): void {
    this.rt?.stop();
    this.rt = undefined;
    this.rtDoorbell = null;
  }
  private onPollError(e: unknown): void {
    if (e instanceof DeviceRevokedError) void this.unauthorized();
    else this.note("poll_error", { error: sanitizeForLog(String(e), 200) });
  }

  /** `device.poll` and what is in the mailbox, one at a time. */
  pollNow(): Promise<void> {
    // A flood of bells asks for one more look, not one per bell: while a poll is running and another is already waiting, everyone shares the waiting one.
    if (this.pollWaiting) return this.pollWaiting;
    const run = this.pollLock.then(() => {
      this.pollWaiting = undefined;
      return this.pollOnce();
    });
    this.pollWaiting = run;
    this.pollLock = run.catch(() => undefined);
    return run;
  }
  private pollWaiting?: Promise<void>;
  private async pollOnce(): Promise<void> {
    if (!this.client || this.state?.state !== "active") return;
    const mail = await this.client.poll(this.state.after);
    for (const m of mail.msgs) {
      await this.handle(m.msg).catch((e) => {
        if (e instanceof DeviceRevokedError) throw e;
        this.note("mail_error", { error: sanitizeForLog(String(e), 200) });
      });
      this.advance(m.id);
    }
    if (mail.next > (this.state?.after ?? 0)) this.advance(mail.next);
  }
  private advance(after: number): void {
    if (this.state && after > this.state.after) this.store.save((this.state = { ...this.state, after }));
  }

  private async handle(m: TaDeviceMailMsg): Promise<void> {
    switch (m.type) {
      case "policy":
        if (this.state) this.store.save((this.state = { ...this.state, policy: m.policy }));
        this.note("policy_updated");
        return;
      case "revoke":
        await this.revoked("the server revoked this computer");
        return;
      case "help_update":
        this.note("help_update", { state: m.state });
        return;
      case "jump":
        await this.onJump(m);
        return;
    }
  }

  // ------------------------------------------------------------------------ Jump
  private async onJump(m: Extract<TaDeviceMailMsg, { type: "jump" }>): Promise<void> {
    const client = this.client!;
    const local = this.local;
    const refuse = async (reason: Parameters<DeviceClient["sessionRefuse"]>[1]) => {
      this.note("jump_refused", { sessionId: m.sessionId, reason });
      await client.sessionRefuse(m.sessionId, reason).catch((e) => {
        if (e instanceof DeviceRevokedError) throw e;
      });
    };
    if (!local) return refuse("local_cap");
    if (this.session) return refuse("policy_denied");   // one session at a time; more technicians join it by invitation
    const pol = effectivePolicy(this.state!.policy, local);
    const reading = readingOf(await this.o.presence.read());
    this.lastReading = reading;
    // "Get help" (a queue Accept) makes an attended session on the server: the person is asked and types the code, whatever the unattended policy says (review H2).
    const attended = m.queueItemId !== null;
    const d = attended
      ? decideHelp({ localCaps: local.maxCaps, signedIn: reading.user !== null, requested: m.requested, maxMinutes: this.state!.policy ? pol.maxMinutes : 60 })
      : decideJump({ policy: pol, presence: reading.state, technicianRoles: m.participant.technician.roles, requested: m.requested, now: this.now(), timeZone: local.timeZone });
    if (!d.accept) return refuse(d.reason);
    let acc;
    try {
      acc = await client.sessionAccept(m.sessionId);
    } catch (e) {
      if (e instanceof DeviceRequestError) {
        this.note("accept_failed", { sessionId: m.sessionId, status: e.status });   // no longer waiting (another sweep ended it, 409) or an outage
        return;
      }
      throw e;
    }
    this.note("jump_accepted", { sessionId: m.sessionId, mode: d.mode, granted: d.granted.join(","), attended });
    const present = reading.state !== "nobody";
    const ui = new ServiceUi({ log: this.o.log, askTimeoutMs: this.o.askTimeoutMs, signedIn: () => this.lastReading.user !== null });
    ui.ctx = { mode: d.mode, caps: attended ? d.granted : pol.caps, reason: m.reason, company: m.technician.company ?? null, ...(attended ? { attended: true } : {}) };
    const session = new AgentSession({
      config: this.o.config, ui, home: this.o.home ?? homedir(), log: this.o.log, rtc: this.o.rtc, platform: this.platform, helperPath: this.o.helperPath,
      helperSpawn: this.o.helperSpawn, helperEnv: this.o.helperEnv, helperCommand: () => this.deskCmd(),
      unattended: {
        sessionId: acc.sessionId, endpointToken: acc.endpointToken, deviceKey: this.o.key, requested: d.granted, runas: this.runas, attended,
        fileIo: (exec) => new WorkerFileIo({ exec, command: this.o.fileWorkerCommand ?? defaultWorkerCommand(this.platform, this.o.helperPath) }), typedCode: d.typedCode, maxMinutes: d.maxMinutes,
        refuse: (reason) => client.sessionRefuse(m.sessionId, reason),
        presence: async () => readingOf(await this.o.presence.read()),
      },
      extraForbiddenDirs: this.agentFolders(),
      ...this.o.sessionOptions,
    });
    this.session = session;
    // Watch presence while the session runs: a person who signs in changes the rules (banner at once; under `ask` view and control pause).
    let was = present;
    const watch = setInterval(() => {
      void (async () => {
        const r = readingOf(await this.o.presence.read().catch(() => ({ consoleUser: "", locked: false, idleS: null })));
        this.lastReading = r;
        const now = r.state !== "nobody";
        if (!attended) ui.ctx.mode = now ? pol.whenPresent : "nobody";
        if (now && !was && !attended) await session.personArrived(pol.whenPresent);
        was = now;
      })();
    }, this.iv.presenceMs);
    watch.unref?.();
    void session.runUnattended().then((res: SessionResult) => {
      clearInterval(watch);
      this.session = undefined;
      this.note("session_over", { sessionId: m.sessionId, reason: res.reason });
    });
  }

  // ---------------------------------------------------------------------- unauthorized
  /**
   * The server answered 401 to a correctly signed request twice. It answers 401 for a REMOVED computer and also for a DISABLED one (and cannot tell the two apart
   * to the computer), so a 401 alone must never destroy the key (review M1). The computer stops any session, drops the doorbell and keeps asking `device.state`
   * at the heartbeat pace; when the server accepts it again (re-enabled) everything resumes with the same key and enrolment. Only an unbroken run of 401s
   * lasting `UNAUTHORIZED_CLEAR_DAYS` clears the enrolment, so a computer that was really removed does not keep a live key forever. An explicit
   * `revoke` message or the state "removed" clears at once.
   * Returns the delay until the next try.
   */
  async unauthorized(): Promise<number> {
    if (!this.state) return this.iv.heartbeatMs;
    const mono = this.mono();
    const first = this.state.unauthorizedSince === undefined;
    // Time spent in 401s is summed from a monotonic clock, a round at a time (at most a day per round, and nothing for the first round after a restart):
    // a wall-clock jump, forward or back, changes nothing (review R4).
    const delta = first || this.lastUnauthorizedMono === undefined ? 0 : Math.min(Math.max(0, mono - this.lastUnauthorizedMono), 86_400_000);
    this.lastUnauthorizedMono = mono;
    const total = (this.state.unauthorizedMs ?? 0) + delta;
    this.store.save((this.state = { ...this.state, unauthorizedSince: this.state.unauthorizedSince ?? this.now(), unauthorizedMs: total }));
    if (first) {
      this.note("unauthorized", { since: new Date(this.state.unauthorizedSince!).toISOString() });
      this.ringOff();
      await this.session?.end("policy", "revoked").catch(() => undefined);
      this.session = undefined;
    }
    if (total >= UNAUTHORIZED_CLEAR_MS) {
      await this.revoked(`the server has not accepted this computer for ${UNAUTHORIZED_CLEAR_DAYS} days`);
      return this.iv.enrolWatchMs;
    }
    return this.iv.heartbeatMs;
  }
  private lastUnauthorizedMono?: number;

  // ---------------------------------------------------------------------- revoked
  /** Removed, disabled or revoked: stop everything, forget everything, and go back to waiting for an enrol.json. The key is destroyed so a new enrolment makes a new one. */
  async revoked(why: string): Promise<void> {
    this.note("revoked", { why });
    this.ringOff();
    await this.session?.end("policy", "revoked").catch(() => undefined);
    this.session = undefined;
    this.store.clear();
    this.state = null;
    this.client = undefined;
    await this.o.key.destroy().catch(() => undefined);
  }
}

const stripSlash = (u: string): string => u.replace(/\/+$/, "").toLowerCase();

export type { Capability };
