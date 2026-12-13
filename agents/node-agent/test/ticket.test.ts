// W1b: the agent joins by itself with the one-time link its download carried (docs/design/v2-ways-to-help.md D-W6).
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { encodeTicket, type ServerToClient, type Session } from "@t-assistance/protocol";
import { ConfigError, loadAgentConfig } from "../src/config.js";
import { LocalLog } from "../src/locallog.js";
import { AgentSession } from "../src/session.js";
import { TalioTransport, type JoinOutcome, type LinkHandlers, type SignalLink, type SignalTransport } from "../src/transport.js";
import { PENDING_ENV, PENDING_FILE, STATE_FILE, TicketStore, bundleResourcesDir, linkHash, pendingNameFromEnv, userDataDir } from "../src/ticket.js";
import { ScriptedUi } from "../src/ui/scripted.js";
import { until } from "./helpers/e2e.js";

const L = "k7Qx_-Zr2Wm9AaBbCcDdEeFfGgHhIiJjKkLlMmNnOo".slice(0, 43).padEnd(43, "A");
const L2 = "Z".repeat(43);
const TENANT = "AAAAAAAAAAAAAAAA";
const BASE = "https://x.invalid/functions/v1/talio-tassist";
const OK_BODY = { sessionId: "sess-1", endpointToken: "tok", tenant: TENANT, company: "Riverside Hotel", technician: { displayName: "Somchai P.", teams: [] }, requested: ["view"], protocol: 2, awaitingStart: true };

let dirs: string[] = [];
const tmp = () => { const d = mkdtempSync(join(tmpdir(), "ta-tk-")); dirs.push(d); return d; };
afterEach(() => { dirs.splice(0).forEach((d) => rmSync(d, { recursive: true, force: true })); vi.useRealTimers(); });

const welcomeSession = (): Session => ({ id: "sess-1", status: "waiting_for_consent", ownerParticipantId: "p1", participants: [], requested: ["view"], createdAt: "2026-12-14T08:00:00.000Z", expiresAt: "2026-12-14T16:00:00.000Z", awaitingStart: true, joinedVia: "link" });
class FakeTransport implements SignalTransport {
  joins: Array<Record<string, unknown>> = [];
  connected = false;
  constructor(private script: Array<JoinOutcome | Error>) {}
  async join(body: Record<string, unknown>): Promise<JoinOutcome> { this.joins.push(body); const x = this.script.shift()!; if (x instanceof Error) throw x; return x; }
  async iceServers() { return []; }
  setSession() {}
  async connect(h: LinkHandlers): Promise<SignalLink> {
    const link: SignalLink = { open: true, send: () => true, close: async () => undefined };
    this.connected = true;
    queueMicrotask(() => h.onMessage({ type: "welcome", you: { endpoint: true }, session: welcomeSession() } as ServerToClient));
    return link;
  }
}
const config = (extra: Record<string, unknown> = {}) => loadAgentConfig({ fileContents: { transport: "talio", serverUrl: BASE, requireSas: true, ...extra }, env: {} });

function rig(opts: { script: Array<JoinOutcome | Error>; cfg?: Record<string, unknown>; pending?: string | Uint8Array; bundle?: string; state?: unknown; delays?: number[] }) {
  const base = tmp(), resources = join(base, "Resources"), userDir = join(base, "user");
  mkdirSync(resources, { recursive: true }); mkdirSync(userDir, { recursive: true });
  if (opts.bundle !== undefined) writeFileSync(join(resources, "join.json"), opts.bundle);
  if (opts.pending !== undefined) writeFileSync(join(userDir, PENDING_FILE), opts.pending);
  if (opts.state !== undefined) writeFileSync(join(userDir, STATE_FILE), JSON.stringify(opts.state));
  const store = new TicketStore({ resourcesDir: resources, userDir });
  const ui = new ScriptedUi(); ui.code = "482915736";
  const transport = new FakeTransport(opts.script);
  const agent = new AgentSession({ config: config(opts.cfg), ui, home: base, log: new LocalLog(join(base, "logs")), rtc: (() => { throw new Error("no rtc"); }) as never, transport, ticket: store, linkRetryDelaysMs: opts.delays ?? [1, 1, 1], hostname: "FO-PC-02", osUser: "nita" });
  return { agent, ui, transport, store, base, resources, userDir, run: () => agent.run() };
}
const ticket = (l = L) => new TextDecoder().decode(encodeTicket(l));
const finish = async (r: ReturnType<typeof rig>, done: Promise<unknown>) => { await until(() => r.transport.connected, 3000, "connect"); await r.agent.end("employee"); await done; };

describe("config: the support build has no tenant", () => {
  it("talio transport without a tenant is fine; a bad tenant is still refused", () => {
    expect(config().tenant).toBeUndefined();
    expect(config({ tenant: TENANT }).tenant).toBe(TENANT);
    expect(() => config({ tenant: "short" })).toThrow(ConfigError);
  });
});

describe("TicketStore", () => {
  it("reads a Mac bundle's join.json and the Windows pending file; the pending file wins", () => {
    const r = rig({ script: [], bundle: ticket(L2), pending: ticket(L) });
    expect(r.store.current()).toEqual({ link: L });
    rmSync(join(r.userDir, PENDING_FILE));
    expect(r.store.current()).toEqual({ link: L2 });
  });
  it("ignores an oversize file, extra keys, serverUrl and a symlink; never throws", () => {
    for (const bad of ["x".repeat(600), `{"v":1,"link":"${L}","serverUrl":"https://evil.example"}`, `{"v":1,"link":"${L}","x":1}`, "{", ""]) {
      const r = rig({ script: [], bundle: bad });
      expect(r.store.current(), bad.slice(0, 20)).toBeNull();
    }
    const r = rig({ script: [] });
    writeFileSync(join(r.base, "real.json"), ticket(L)); symlinkSync(join(r.base, "real.json"), join(r.resources, "join.json"));
    expect(r.store.current()).toBeNull();
  });
  it("records used hashes (50 at most), writes state.json 0600, deletes the pending file", () => {
    const r = rig({ script: [], pending: ticket(L) });
    r.store.consume(L);
    expect(existsSync(join(r.userDir, PENDING_FILE))).toBe(false);
    const st = JSON.parse(readFileSync(join(r.userDir, STATE_FILE), "utf8"));
    expect(st).toEqual({ v: 1, usedLinks: [linkHash(L)] });
    expect(readFileSync(join(r.userDir, STATE_FILE), "utf8")).not.toContain(L);
    if (process.platform !== "win32") expect(statSync(join(r.userDir, STATE_FILE)).mode & 0o777).toBe(0o600);
    for (let i = 0; i < 60; i++) r.store.consume(String(i).padStart(43, "B"));
    expect(JSON.parse(readFileSync(join(r.userDir, STATE_FILE), "utf8")).usedLinks).toHaveLength(50);
  });
  it("a corrupt or foreign state.json is ignored", () => {
    const r = rig({ script: [], pending: ticket(L), state: { v: 1, usedLinks: [], evil: true } });
    expect(r.store.current()).toEqual({ link: L });
    expect(r.store.savedTenant()).toBeUndefined();
  });
  it("L2: two downloads at once each read their own pending file, and each deletes only its own", () => {
    const a = "pending-join-aaaaaaaaaaaaaaaa.json", b = "pending-join-bbbbbbbbbbbbbbbb.json";
    const r = rig({ script: [] });
    writeFileSync(join(r.userDir, a), ticket(L)); writeFileSync(join(r.userDir, b), ticket(L2));
    const sa = new TicketStore({ resourcesDir: r.resources, userDir: r.userDir, pendingName: a }), sb = new TicketStore({ resourcesDir: r.resources, userDir: r.userDir, pendingName: b });
    expect(sa.current()).toEqual({ link: L }); expect(sb.current()).toEqual({ link: L2 });
    sa.consume(L);
    expect(existsSync(join(r.userDir, a))).toBe(false); expect(existsSync(join(r.userDir, b))).toBe(true);
    expect(sb.current()).toEqual({ link: L2 });
  });
  it("L2: only the exact launcher file name is taken from the environment", () => {
    const ok = "pending-join-0123456789abcdef.json";
    expect(pendingNameFromEnv({ [PENDING_ENV]: ok })).toBe(ok);
    for (const bad of [undefined, "", "pending-join.json", "../pending-join-0123456789abcdef.json", "pending-join-0123456789ABCDEF.json", "pending-join-0123456789abcdef.json\u0000", "C:\\x\\pending-join-0123456789abcdef.json", "pending-join-0123456789abcdef.json/../x"]) {
      expect(pendingNameFromEnv({ [PENDING_ENV]: bad }), String(bad)).toBeUndefined();
    }
    const r = rig({ script: [] });
    expect(new TicketStore({ resourcesDir: r.resources, userDir: r.userDir, pendingName: "../x.json" }).current()).toBeNull();   // an unfit name falls back to the old file
  });
  it("L6: the Mac ticket is read from the bundle's Resources, whichever config file was chosen", () => {
    const r = rig({ script: [], bundle: ticket(L2) });
    const bundled = join(r.resources, "agent.config.json"), userConfig = join(r.base, "user-config", "agent.config.json");
    expect(bundleResourcesDir(bundled)).toBe(r.resources);
    // the old code took dirname(<chosen file>): a user-level config hid the ticket
    expect(new TicketStore({ resourcesDir: join(r.base, "user-config"), userDir: r.userDir }).current()).toBeNull();
    expect(new TicketStore({ resourcesDir: bundleResourcesDir(bundled), userDir: r.userDir }).current()).toEqual({ link: L2 });
    void userConfig;
    const main = readFileSync(new URL("../src/main.ts", import.meta.url), "utf8");
    expect(main).toContain("resourcesDir: bundleResourcesDir(bundledConfig)"); expect(main).not.toMatch(/resourcesDir: dirname\(file\)/);
  });
  it("userDataDir per system", () => {
    expect(userDataDir({ platform: "win32", home: "C:\\Users\\n", env: { LOCALAPPDATA: "C:\\L" } })).toMatch(/T-Assistance$/);
    expect(userDataDir({ platform: "darwin", home: "/Users/n" })).toBe("/Users/n/Library/Application Support/T-Assistance");
  });
});

describe("AgentSession joins by link", () => {
  it("a Mac join.json: join {link}, no code prompt, tenant saved, hash recorded, waits for Start", async () => {
    const r = rig({ script: [{ status: 200, body: OK_BODY }], bundle: ticket() });
    const done = r.run(); await finish(r, done);
    expect(r.ui.codePrompts).toBe(0);
    expect(r.transport.joins).toHaveLength(1);
    expect(Object.keys(r.transport.joins[0]!).sort()).toEqual(["deviceKey", "endpoint", "link"]);   // no tenant, no code
    expect(r.transport.joins[0]!.link).toBe(L);
    expect(r.store.savedTenant()).toBe(TENANT);
    expect(JSON.parse(readFileSync(join(r.userDir, STATE_FILE), "utf8")).usedLinks).toEqual([linkHash(L)]);
    expect(r.ui.noticeText()).toContain("Connecting to IT");
    expect(r.ui.noticeText()).toContain("Connected to IT (Riverside Hotel). Waiting for Somchai P. to start.");
    expect(r.ui.noticeText()).not.toContain(L);
  });
  it("a Windows pending file is deleted after use", async () => {
    const r = rig({ script: [{ status: 200, body: OK_BODY }], pending: ticket() });
    const done = r.run(); await finish(r, done);
    expect(existsSync(join(r.userDir, PENDING_FILE))).toBe(false);
  });
  it("a used hash goes straight to the code prompt (with the saved tenant)", async () => {
    const r = rig({ script: [{ status: 200, body: { ...OK_BODY, awaitingStart: undefined } }], bundle: ticket(), state: { v: 1, tenant: TENANT, usedLinks: [linkHash(L)] } });
    const done = r.run(); await finish(r, done);
    expect(r.ui.codePrompts).toBe(1);
    expect(r.transport.joins[0]).toMatchObject({ code: "482915736", tenant: TENANT });
    expect(r.transport.joins[0]).not.toHaveProperty("link");
  });
  it("404: the message, the hash recorded, the pending file gone, then the code prompt when a tenant is known", async () => {
    const r = rig({ script: [{ status: 404, body: null }, { status: 200, body: OK_BODY }], pending: ticket(), state: { v: 1, tenant: TENANT, usedLinks: [] } });
    const done = r.run(); await finish(r, done);
    expect(r.ui.noticeText()).toContain("This download link was already used or has expired. Ask IT for a new one, or go to talioenterprisesuite.cloud/help.");
    expect(JSON.parse(readFileSync(join(r.userDir, STATE_FILE), "utf8")).usedLinks).toContain(linkHash(L));
    expect(existsSync(join(r.userDir, PENDING_FILE))).toBe(false);
    expect(r.ui.codePrompts).toBe(1);
  });
  it("404 with no tenant known: the run ends with the /help message and no code prompt", async () => {
    const r = rig({ script: [{ status: 404, body: null }], bundle: ticket() });
    const res = await r.run();
    expect(res.reason).toBe("error");
    expect(r.ui.codePrompts).toBe(0);
    expect(r.ui.noticeText()).toContain("talioenterprisesuite.cloud/help");
    expect(JSON.parse(readFileSync(join(r.userDir, STATE_FILE), "utf8")).usedLinks).toEqual([linkHash(L)]);
  });
  it("a network error is tried 3 more times (5 s, 15 s, 45 s with fake timers) and the hash is NOT recorded", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const r = rig({ script: [new Error("offline"), new Error("offline"), { status: 429, body: null }, new Error("offline"), { status: 200, body: OK_BODY }], bundle: ticket(), state: { v: 1, tenant: TENANT, usedLinks: [] } });
    const agent = new AgentSession({ config: config(), ui: r.ui, home: r.base, log: new LocalLog(join(r.base, "logs2")), rtc: (() => undefined) as never, transport: r.transport, ticket: r.store, hostname: "h", osUser: "u" });
    const real = () => new Promise<void>((x) => setImmediate(x));
    const settle = async (n: number) => { for (let i = 0; i < n; i++) await real(); };
    // real async work (webcrypto, files) is not driven by the fake timers: wait for the count in real time (up to 10 s) instead of a fixed number of turns,
    // and for "still N" give the agent a few real turns to prove it did not move
    const until = async (count: number) => { const end = Date.now() + 10_000; while (r.transport.joins.length < count && Date.now() < end) await real(); await settle(20); };
    const p = agent.run();
    await until(1); expect(r.transport.joins).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(4_999); await settle(50); expect(r.transport.joins).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1); await until(2); expect(r.transport.joins).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(14_999); await settle(50); expect(r.transport.joins).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1); await until(3); expect(r.transport.joins).toHaveLength(3);
    await vi.advanceTimersByTimeAsync(45_000); await until(5);
    expect(r.transport.joins.slice(0, 4).every((j) => j.link === L)).toBe(true);
    expect(r.transport.joins).toHaveLength(5);                                   // then the code prompt (a tenant is known)
    expect(r.transport.joins[4]).toMatchObject({ code: "482915736", tenant: TENANT });
    expect(r.ui.noticeText()).toContain("IT may be waiting for this computer");   // L1: no definite answer ever came, so it does not claim "already used"
    expect(JSON.parse(readFileSync(join(r.userDir, STATE_FILE), "utf8")).usedLinks).toEqual([]);   // nothing recorded: the link may still work later
    vi.useRealTimers();
    await agent.end("employee"); await p;
  });
  it("L1: a lost answer followed by a 404 says the connection may have been made, not just 'already used'", async () => {
    const r = rig({ script: [new Error("reset"), { status: 404, body: null }], bundle: ticket(), delays: [1] });
    const res = await r.run();
    expect(res.reason).toBe("error");
    expect(r.ui.noticeText()).toContain("IT may be waiting for this computer");
    expect(r.ui.noticeText()).not.toContain("already used or has expired");
    expect(r.ui.noticeText()).toContain("talioenterprisesuite.cloud/help");
    expect(JSON.parse(readFileSync(join(r.userDir, STATE_FILE), "utf8")).usedLinks).toEqual([linkHash(L)]);   // a 404 is definite: the link is spent
  });
  it("L1: a 404 as the first and only answer still says 'already used or has expired'", async () => {
    const r = rig({ script: [{ status: 404, body: null }], bundle: ticket() });
    await r.run(); expect(r.ui.noticeText()).toContain("already used or has expired");
  });
  it("serverUrl or a tenant inside join.json is ignored: the file is refused whole and the code prompt is used", async () => {
    const r = rig({ script: [{ status: 200, body: OK_BODY }], bundle: `{"v":1,"link":"${L}","serverUrl":"https://evil.example/f","tenant":"BBBBBBBBBBBBBBBB"}`, state: { v: 1, tenant: TENANT, usedLinks: [] } });
    const done = r.run(); await finish(r, done);
    expect(r.ui.codePrompts).toBe(1);
    expect(r.transport.joins[0]).toMatchObject({ tenant: TENANT });
    expect(JSON.stringify(r.transport.joins)).not.toContain("evil.example");
  });
  it("without a ticket and without any tenant the agent says where to go", async () => {
    const r = rig({ script: [] });
    const res = await r.run();
    expect(res.reason).toBe("error");
    expect(r.ui.noticeText()).toContain("talioenterprisesuite.cloud/help");
    expect(r.ui.codePrompts).toBe(0);
  });
  it("a code passed in by the caller beats the ticket", async () => {
    const r = rig({ script: [{ status: 200, body: OK_BODY }], bundle: ticket(), cfg: { tenant: TENANT } });
    const done = r.agent.run("482915736"); await finish(r, done);
    expect(r.transport.joins[0]).toMatchObject({ code: "482915736", tenant: TENANT });
  });
  it("the saved tenant is used by a later code prompt of a new run", async () => {
    const a = rig({ script: [{ status: 200, body: OK_BODY }], bundle: ticket() });
    const d1 = a.run(); await finish(a, d1);
    const store2 = new TicketStore({ resourcesDir: a.resources, userDir: a.userDir });   // a second start of the same app: join.json is still there, its hash is used
    expect(store2.current()).toBeNull();
    expect(store2.savedTenant()).toBe(TENANT);
    const ui = new ScriptedUi(); ui.code = "111 222 333";
    const t2 = new FakeTransport([{ status: 200, body: { ...OK_BODY, awaitingStart: undefined } }]);
    const agent = new AgentSession({ config: config(), ui, home: a.base, log: new LocalLog(join(a.base, "logs3")), rtc: (() => undefined) as never, transport: t2, ticket: store2, hostname: "h", osUser: "u" });
    const done = agent.run(); await until(() => t2.connected); await agent.end("employee"); await done;
    expect(t2.joins[0]).toMatchObject({ code: "111222333", tenant: TENANT });
  });
});

describe("TalioTransport join body", () => {
  it("a link join sends no tenant and the agent's protocol; a code join sends tenant and protocol", async () => {
    const seen: any[] = [];
    const f = (async (_u: string, init: any) => (seen.push(JSON.parse(init.body)), new Response(JSON.stringify(OK_BODY), { status: 200 }))) as unknown as typeof fetch;
    const t = new TalioTransport({ ...config(), tenant: undefined } as never, () => undefined, f);
    await t.join({ link: L, endpoint: {}, deviceKey: {} });
    await t.join({ code: "482915736", tenant: TENANT, endpoint: {}, deviceKey: {} });
    expect(seen[0]).toEqual({ link: L, endpoint: {}, deviceKey: {}, protocol: 2 });
    expect(seen[1]).toEqual({ code: "482915736", tenant: TENANT, endpoint: {}, deviceKey: {}, protocol: 2 });
  });
});
