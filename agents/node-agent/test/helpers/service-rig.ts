// The service-mode rig: a fake Talio, a fake Realtime, the real DeviceService, the fake helper, and a technician-side AgentClient that talks through the
// fake Talio's relay. Everything runs in this process on loopback; real WebRTC between the agent session and the AgentClient.
import { spawn } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { AgentClient } from "@t-assistance/rtc-client";
import type { Capability, DevicePolicy, EnrolFile } from "@t-assistance/protocol";
import { loadAgentConfig, type AgentConfig } from "../../src/config.js";
import type { SpawnFn } from "../../src/helper.js";
import { LocalLog } from "../../src/locallog.js";
import { DeviceService, type DeviceServiceOptions } from "../../src/service/service.js";
import { MemDeviceKey } from "../../src/service/devkey.js";
import type { ConsoleInfo, PresenceSource } from "../../src/service/presence.js";
import type { RunAs } from "../../src/service/runas.js";
import { FakeRealtime } from "./fake-realtime.js";
import { FakeTalio, type FakeSession } from "./fake-talio.js";
import { rtc, until } from "./e2e.js";

export { until };
const here = dirname(fileURLToPath(import.meta.url));
export const FAKE_HELPER = join(here, "fake-helper.mjs");
export const FILE_WORKER = join(here, "file-worker-main.ts");
export const ANON = "anon-key-for-tests-0123456789";

export const POLICY: DevicePolicy = { whenPresent: "notify", whenNobody: "senior", caps: ["sysinfo", "shell", "chat", "view", "control", "elevated"], hours: null, maxMinutes: 60, requireReason: false };
export const SIGNED_IN: ConsoleInfo = { consoleUser: "tester", uid: 1000, gid: 1000, home: "/tmp", locked: false, idleS: 5 };
export const NOBODY_THERE: ConsoleInfo = { consoleUser: null, locked: false, idleS: null };

export class MutablePresence implements PresenceSource {
  info: ConsoleInfo = SIGNED_IN;
  reads = 0;
  async read(): Promise<ConsoleInfo> {
    this.reads++;
    return this.info;
  }
}

export interface SvcRigOptions {
  /** Local cap in agent.config.json (default: everything, nobody allowed). null = none, the first enrol.json supplies it. */
  local?: { maxCaps: Capability[]; allowWhenNobody: boolean } | null;
  enrolPolicy?: Partial<DevicePolicy> & { connection?: "always" | "standby" };
  helperEnv?: Record<string, string>;
  service?: Partial<DeviceServiceOptions>;
  /** Do not write enrol.json (the test does). */
  noEnrolFile?: boolean;
  fastIntervals?: boolean;
  /** There is no way to start a file worker as the person: file operations must fail closed. */
  noFileWorker?: boolean;
}

export interface SvcRig {
  talio: FakeTalio;
  rt: FakeRealtime;
  svc: DeviceService;
  key: MemDeviceKey;
  presence: MutablePresence;
  dir: string;
  dataDir: string;
  configFile: string;
  config: AgentConfig;
  helper: { log: string; cmd: string; sasFile: string; env: Record<string, string>; lines(prefix?: string): string[]; press(name: string): void; send(msg: object): void };
  /** Who each file worker was started as ("user" every time). */
  workerStarts: string[];
  runas: { calls: boolean[]; resolve: RunAs["resolve"] };
  enrolFile(policy?: Partial<DevicePolicy> & { connection?: "always" | "standby" }): void;
  /** Start, wait until enrolled and approved, and until the doorbell is joined. */
  bootAndApprove(policy?: DevicePolicy): Promise<string>;
  /** A technician presses Jump, and (when `connect`) the technician-side client connects once the session is accepted. */
  jump(o?: { requested?: Capability[]; roles?: string[]; reason?: string | null }): FakeSession;
  tech(s: FakeSession): Promise<{ client: AgentClient; stop(): void }>;
  assetId(): string;
  cleanup(): Promise<void>;
}

export async function startSvcRig(o: SvcRigOptions = {}): Promise<SvcRig> {
  const dir = mkdtempSync(join(tmpdir(), "ta-svc-"));
  const dataDir = join(dir, "data");
  const home = join(dir, "home");
  mkdirSync(dataDir);
  mkdirSync(home);
  // The install folder (config, helper) is apart from the home folder, as on a real computer: the agent forbids its own folders.
  const installDir = join(dir, "install");
  mkdirSync(installDir);
  const talio = new FakeTalio();
  const rt = new FakeRealtime();
  talio.ring = (b) => setTimeout(() => rt.bell(b), 5);
  await talio.start();
  await rt.start();
  const local = o.local === undefined ? { maxCaps: ["sysinfo", "shell", "chat", "view", "control", "elevated"] as Capability[], allowWhenNobody: true } : o.local;
  const fileContents = { serverUrl: talio.base, transport: "talio", tenant: talio.tenant, ...(local ? { unattended: { ...local, anonKey: ANON, realtimeUrl: rt.url } } : {}) };
  const configFile = join(installDir, "agent.config.json");
  writeFileSync(configFile, JSON.stringify(fileContents));
  const config = loadAgentConfig({ fileContents, env: { TASSIST_DEV: "1" }, home });
  const presence = new MutablePresence();
  const key = new MemDeviceKey();
  const hlog = join(dir, "helper.log");
  const hcmd = join(dir, "cmd.jsonl");
  const sasFile = join(dir, "sas.txt");
  writeFileSync(hlog, "");
  writeFileSync(hcmd, "");
  const env: Record<string, string> = { FAKE_HELPER_LOG: hlog, FAKE_HELPER_CMD: hcmd, FAKE_HELPER_SAS_FILE: sasFile, ...o.helperEnv };
  const helperPath = join(installDir, "ta-helper");
  const helperSpawn: SpawnFn = (_f, args, options) => spawn(process.execPath, [FAKE_HELPER, ...(args.includes("desk") ? ["desk"] : args)], { ...options, env: { ...options.env, ...env } });
  const runasCalls: boolean[] = [];
  const workerStarts: string[] = [];
  const runas: RunAs = {
    async resolve(elevated) {
      runasCalls.push(elevated);
      return { ok: true, exec: elevated ? { runsAs: "system" } : { runsAs: "user", home, user: "tester" } };
    },
    async userHome() {
      return presence.info.consoleUser ? home : undefined;
    },
  };
  const svc = new DeviceService({
    config, configFile, dataDir, log: new LocalLog(join(dir, "logs")), helperPath, key, presence, rtc, home, runas, helperSpawn, helperEnv: process.env, tray: false,
    deskCommand: () => ({ file: helperPath, args: ["desk"] }),
    fileWorkerCommand: (exec) => (o.noFileWorker ? null : (workerStarts.push(exec.runsAs), { file: process.execPath, args: ["--import", "tsx", FILE_WORKER] })),
    facts: async () => ({ hostname: "pc-01", platform: "windows", os: "Windows 11", osBuild: "26100", serial: "SN-TEST-1", domainJoined: true, mdmManaged: false }),
    realtime: { backoffMs: 50, maxBackoffMs: 200 },
    askTimeoutMs: 60_000,
    intervals: o.fastIntervals === false ? undefined : { heartbeatMs: 400, pendingMs: 150, presenceMs: 100, enrolWatchMs: 100, trayMs: 100 },
    sessionOptions: { signalLossMs: 3000, reconnectDelayMs: 200, sasRoundLimits: { minGapMs: 0 }, hostname: "pc-01", osUser: "svc", bannerConfirmTimeoutMs: 1500 } as never,
    ...o.service,
  });
  const clients: AgentClient[] = [];
  const stops: Array<() => void> = [];
  const rig: SvcRig = {
    talio, rt, svc, key, workerStarts, presence, dir, dataDir, configFile, config,
    helper: {
      log: hlog, cmd: hcmd, sasFile, env,
      lines: (prefix = "") => (existsSync(hlog) ? readFileSync(hlog, "utf8").split("\n").filter((l) => l.startsWith(prefix)) : []),
      press: (name) => appendFileSync(hcmd, JSON.stringify({ t: "banner.button", name }) + "\n"),
      send: (m) => appendFileSync(hcmd, JSON.stringify(m) + "\n"),
    },
    runas: { calls: runasCalls, resolve: runas.resolve.bind(runas) },
    enrolFile(policy = {}) {
      const { connection, ...rest } = { ...o.enrolPolicy, ...policy };
      const f: EnrolFile = {
        format: "tassist-enrol-v1", token: talio.newToken(), tenant: talio.tenant, url: talio.base, expiresAt: new Date(Date.now() + 3_600_000).toISOString(), anonKey: ANON,
        policy: { ...POLICY, ...rest, connection: connection ?? "always", removeOfflineDays: null },
      };
      writeFileSync(join(dataDir, "enrol.json"), JSON.stringify(f));
    },
    async bootAndApprove(policy = POLICY) {
      if (!o.noEnrolFile) rig.enrolFile();
      await svc.start();
      await until(() => talio.devices.size === 1, 8000, "enrolment");
      const id = rig.assetId();
      talio.approve(id, policy);
      await until(() => rt.joins.length > 0 && svc.realtimeJoined, 8000, "doorbell join");
      return id;
    },
    jump(j = {}) {
      return talio.jump(rig.assetId(), { requested: j.requested ?? ["sysinfo"], roles: j.roles, reason: j.reason ?? null });
    },
    async tech(s) {
      const client = new AgentClient({ RTCPeerConnection: rtc, iceServers: [], sendSignal: (m) => talio.techSend(s, m as never) });
      clients.push(client);
      const pump = setInterval(() => {
        for (const m of talio.techInbox(s)) void client.handleSignal(m).catch(() => undefined);
      }, 10);
      const stop = () => clearInterval(pump);
      stops.push(stop);
      return { client, stop };
    },
    assetId: () => [...talio.devices.keys()][0]!,
    async cleanup() {
      for (const s of stops) s();
      for (const c of clients) c.close();
      await svc.stop().catch(() => undefined);
      await rt.stop();
      await talio.stop();
      rmSync(dir, { recursive: true, force: true });
    },
  };
  return rig;
}
