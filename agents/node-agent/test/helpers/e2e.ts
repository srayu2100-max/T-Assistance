import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RTCPeerConnection } from "node-datachannel/polyfill";
import type { Capability } from "@t-assistance/protocol";
import { AgentClient, type PeerConnectionCtor } from "@t-assistance/rtc-client";
import { TestTech, startWorld, type World, type WsClient } from "../../../../services/session-service/test/helpers/harness.js";
import { loadAgentConfig, type AgentConfig } from "../../src/config.js";
import { LocalLog } from "../../src/locallog.js";
import { AgentSession, type AgentSessionOptions, type SessionResult } from "../../src/session.js";
import { ScriptedUi, type ScriptedAnswers } from "../../src/ui/scripted.js";

export const rtc = RTCPeerConnection as unknown as PeerConnectionCtor;

export async function until(fn: () => boolean | Promise<boolean>, ms = 8000, what = "condition"): Promise<void> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await fn()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`timed out waiting for ${what}`);
}

/** TCP forwarder so a test can cut the agent off from the service abruptly. */
export class CutProxy {
  private readonly sockets = new Set<net.Socket>();
  private readonly server: net.Server;
  port = 0;
  constructor(private readonly targetPort: number) {
    this.server = net.createServer((c) => {
      const up = net.connect(this.targetPort, "127.0.0.1");
      this.sockets.add(c).add(up);
      c.pipe(up).pipe(c);
      const drop = () => {
        c.destroy();
        up.destroy();
      };
      c.on("error", drop);
      up.on("error", drop);
      c.on("close", drop);
      up.on("close", drop);
    });
  }
  async start(): Promise<void> {
    await new Promise<void>((r) => this.server.listen(0, "127.0.0.1", () => r()));
    this.port = (this.server.address() as net.AddressInfo).port;
  }
  async cut(): Promise<void> {
    for (const s of this.sockets) s.destroy();
    await new Promise<void>((r) => this.server.close(() => r()));
  }
}

export interface Rig {
  w: World;
  home: string;
  logDir: string;
  ui: ScriptedUi;
  agent: AgentSession;
  config: AgentConfig;
  done: Promise<SessionResult>;
  tech: TestTech;
  techWs: WsClient;
  client: AgentClient;
  sessionId: string;
  participantId: string;
  proxy?: CutProxy;
  cleanup(): Promise<void>;
}

export interface RigOptions {
  tech?: string;
  requested?: Capability[];
  answers?: ScriptedAnswers;
  agent?: Partial<AgentSessionOptions>;
  config?: Record<string, unknown>;
  /** Do not create the AgentClient / peer connection. */
  noPeer?: boolean;
  proxy?: boolean;
  world?: World;
  /** Wait for the SAS to be confirmed (default true). */
  waitSas?: boolean;
}

/** Service + agent + technician-side AgentClient, all in this process, real loopback WebRTC. */
export async function startRig(o: RigOptions = {}): Promise<Rig> {
  // The hub's own per-participant round limit has its own test; these tests exercise the agent's limits.
  const w = o.world ?? (await startWorld({ deps: { hub: { roundBurst: 1000, roundIntervalMs: 1 } } }));
  const root = mkdtempSync(join(tmpdir(), "ta-e2e-"));
  const home = join(root, "home");
  const logDir = join(root, "logs");
  mkdirSync(home);
  let proxy: CutProxy | undefined;
  let base = w.base;
  if (o.proxy) {
    proxy = new CutProxy(Number(new URL(w.base).port));
    await proxy.start();
    base = `http://127.0.0.1:${proxy.port}`;
  }
  const config = loadAgentConfig({ fileContents: { serverUrl: base, ...o.config }, env: { TASSIST_DEV: "1" }, home });
  const ui = new ScriptedUi(o.answers);
  const tech = await TestTech.login(w, o.tech ?? "bob");
  const requested = o.requested ?? ["chat", "sysinfo", "shell", "files_push", "files_pull"];
  const s = await tech.createSession(requested);
  ui.code = s.code;
  const agent = new AgentSession({ config, ui, home, log: new LocalLog(logDir), rtc, signalLossMs: 1500, reconnectDelayMs: 200, sasRoundLimits: { minGapMs: 0 }, hostname: "e2e-pc", osUser: "e2e", ...o.agent });
  const done = agent.run(s.code);
  const techWs = await tech.connectOk(s.sessionId);
  await techWs.waitFor((m) => m.session?.status === "connected", 8000);
  const client = new AgentClient({ RTCPeerConnection: rtc, iceServers: [], sendSignal: (m) => techWs.send(m) });
  ui.sasSource = () => client.waitForSas(8000).catch(() => null);
  techWs.ws.on("message", (d) => {
    const m = JSON.parse(String(d));
    if (m.type === "answer" || m.type === "commit" || (m.type === "ice" && m.from === "endpoint")) void client.handleSignal(m).catch(() => undefined);
  });
  if (!o.noPeer) {
    await client.connect(15_000);
    if (o.waitSas !== false) await until(() => agent.policy.sasOf(s.participantId), 8000, "SAS confirmation");
    await until(() => client.sasConfirmedByAgent || false, 8000, "caps").catch(() => undefined);
  }
  const rig: Rig = {
    w,
    home,
    logDir,
    ui,
    agent,
    config,
    done,
    tech,
    techWs,
    client,
    sessionId: s.sessionId,
    participantId: s.participantId,
    proxy,
    async cleanup() {
      client.close();
      await agent.end("employee").catch(() => undefined);
      await proxy?.cut().catch(() => undefined);
      if (!o.world) await w.close();
      rmSync(root, { recursive: true, force: true });
    },
  };
  return rig;
}
