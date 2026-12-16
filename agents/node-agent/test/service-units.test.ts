import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DeviceKeySchema, verifyDeviceCommit, deviceCommitMessage, bytesToBase64Url, type DevicePolicy } from "@t-assistance/protocol";
import { ConfigError, loadAgentConfig, parseUnattended } from "../src/config.js";
import { LocalLog } from "../src/locallog.js";
import { HelperDeviceKey, MemDeviceKey } from "../src/service/devkey.js";
import { parseMacMdm, parseMacSerial, parseWinFacts } from "../src/service/facts.js";
import { HelperPresence, parseConsoleInfo, readingOf } from "../src/service/presence.js";
import { realtimeUrlFor } from "../src/service/realtime.js";
import { ConsoleUserRunAs, asUserCommand, deskCommand } from "../src/service/runas.js";
import { StateStore, serviceDataDir, serviceLogDir } from "../src/service/state.js";
import { ServiceUi } from "../src/service/ui.js";
import { decideJump, effectivePolicy, isPresent, withinHours } from "../src/service/unattended.js";
import { serviceProblem } from "../src/privilege.js";
import type { SpawnFn } from "../src/helper.js";
import { FAKE_HELPER } from "./helpers/service-rig.js";

const tmp: string[] = [];
const mk = () => {
  const d = mkdtempSync(join(tmpdir(), "ta-su-"));
  tmp.push(d);
  return d;
};
afterEach(() => {
  vi.useRealTimers();
  for (const d of tmp.splice(0)) rmSync(d, { recursive: true, force: true });
});

const SERVER: DevicePolicy = { whenPresent: "ask", whenNobody: "senior", caps: ["sysinfo", "shell", "view"], hours: null, maxMinutes: 60, requireReason: false };

describe("effective policy = server ∩ local cap", () => {
  it("never widens", () => {
    const p = effectivePolicy(SERVER, { maxCaps: ["sysinfo", "chat"], allowWhenNobody: true });
    expect(p.caps).toEqual(["sysinfo"]);
    expect(p.serverCaps).toEqual(["sysinfo", "shell", "view"]);
  });
  it("a local cap that forbids nobody-present turns senior into nobody", () => {
    expect(effectivePolicy(SERVER, { maxCaps: ["sysinfo"], allowWhenNobody: false }).whenNobody).toBe("nobody");
  });
  it("no server policy allows nothing", () => {
    expect(effectivePolicy(null, { maxCaps: ["sysinfo"], allowWhenNobody: true }).caps).toEqual([]);
  });
});

describe("decideJump (design 5.4 table)", () => {
  const local = { maxCaps: ["sysinfo", "shell", "view"] as never[], allowWhenNobody: true };
  const base = { technicianRoles: ["technician"], requested: ["sysinfo", "shell"] as never[], now: Date.parse("2026-12-14T10:00:00Z") };
  it("ask when someone is present, with the typed code", () => {
    const d = decideJump({ ...base, policy: effectivePolicy(SERVER, local), presence: "present" });
    expect(d).toMatchObject({ accept: true, mode: "ask", typedCode: true, granted: ["sysinfo", "shell"] });
  });
  it("notify when someone is present and the policy says notify", () => {
    const d = decideJump({ ...base, policy: effectivePolicy({ ...SERVER, whenPresent: "notify" }, local), presence: "present" });
    expect(d).toMatchObject({ accept: true, mode: "notify", typedCode: false });
  });
  it("unknown presence counts as present (ask) and also needs the senior rule (the stricter of both)", () => {
    expect(decideJump({ ...base, technicianRoles: ["senior_technician"], policy: effectivePolicy(SERVER, local), presence: "unknown" })).toMatchObject({ accept: true, mode: "ask" });
  });
  it("nobody there: senior only", () => {
    expect(decideJump({ ...base, policy: effectivePolicy(SERVER, local), presence: "nobody" })).toEqual({ accept: false, reason: "policy_denied" });
    expect(decideJump({ ...base, technicianRoles: ["senior_technician"], policy: effectivePolicy(SERVER, local), presence: "nobody" })).toMatchObject({ accept: true, mode: "nobody", typedCode: false });
  });
  it("nobody there, policy nobody: nobody_present", () => {
    expect(decideJump({ ...base, technicianRoles: ["senior_technician"], policy: effectivePolicy({ ...SERVER, whenNobody: "nobody" }, local), presence: "nobody" })).toEqual({ accept: false, reason: "nobody_present" });
  });
  it("outside the hours", () => {
    expect(decideJump({ ...base, policy: effectivePolicy({ ...SERVER, hours: [] }, local), presence: "present" })).toEqual({ accept: false, reason: "outside_hours" });
  });
  it("a request the local cap leaves nothing of is local_cap; one the server never allowed is policy_denied", () => {
    expect(decideJump({ ...base, requested: ["shell"], policy: effectivePolicy(SERVER, { maxCaps: ["sysinfo"], allowWhenNobody: true }), presence: "present" })).toEqual({ accept: false, reason: "local_cap" });
    expect(decideJump({ ...base, requested: ["files_push"], policy: effectivePolicy(SERVER, local), presence: "present" })).toEqual({ accept: false, reason: "policy_denied" });
  });
  it("hours are weekly windows in the given time zone", () => {
    const monday10 = Date.parse("2026-12-14T10:00:00Z");
    expect(withinHours([{ day: 1, from: "09:00", to: "17:00" }], monday10, "UTC")).toBe(true);
    expect(withinHours([{ day: 1, from: "11:00", to: "17:00" }], monday10, "UTC")).toBe(false);
    expect(withinHours([{ day: 2, from: "00:00", to: "23:59" }], monday10, "UTC")).toBe(false);
    expect(withinHours(null, monday10)).toBe(true);
  });
  it("presence: signed in, unlocked, input in the last 10 minutes", () => {
    expect(isPresent({ consoleUser: true, locked: false, idleS: 599 })).toBe(true);
    expect(isPresent({ consoleUser: true, locked: false, idleS: 601 })).toBe(false);
    expect(isPresent({ consoleUser: true, locked: true, idleS: 1 })).toBe(false);
    expect(isPresent({ consoleUser: false, locked: false, idleS: 1 })).toBe(false);
    expect(readingOf({ consoleUser: "x", locked: false, idleS: null }).state).toBe("unknown");
    expect(readingOf({ consoleUser: null, locked: false, idleS: null }).state).toBe("nobody");
  });
});

describe("ask: 60 seconds, then refused (fake timers)", () => {
  it("no answer from the dialog within the limit is a refusal that is never downgraded", async () => {
    vi.useFakeTimers();
    let asked: { timeoutS?: number } | undefined;
    const screen = {
      helperRequest: (msg: { timeoutS?: number }, _m: unknown, ms: number) => {
        asked = msg;
        return new Promise((r) => setTimeout(() => r("timeout"), ms));
      },
      setStandingBanner: async () => true,
    };
    const ui = new ServiceUi({ log: { append: () => undefined } as never, signedIn: () => true });
    ui.attachScreen(screen as never);
    ui.ctx = { mode: "ask", caps: ["sysinfo", "shell"], reason: null, company: null };
    let out: unknown;
    void ui.askParticipant({ requested: ["sysinfo", "shell"], technician: { displayName: "Anna", teams: [] }, participantId: "p", name: "Anna" } as never).then((r) => (out = r));
    await vi.advanceTimersByTimeAsync(59_000);
    expect(out).toBeUndefined();
    await vi.advanceTimersByTimeAsync(4_000);
    expect(out).toMatchObject({ granted: null, refusal: "declined_by_employee" });
    expect(asked?.timeoutS).toBe(60);
  });
});

describe("senior rule when nobody is there or presence is unknown (review L2)", () => {
  const ui = () => {
    const u = new ServiceUi({ log: { append: () => undefined } as never, signedIn: () => false });
    u.ctx = { mode: "nobody", caps: ["sysinfo", "shell"], reason: null, company: null };
    return u;
  };
  const prompt = (roles: string[]) => ({ requested: ["sysinfo"], technician: { displayName: "Bo", teams: [] }, participantId: "p2", roles, upgrade: false, current: [] }) as never;
  it("an invited technician who is not senior is refused while nobody is at the computer; a senior one is let in", async () => {
    expect(await ui().askParticipant(prompt(["technician"]))).toMatchObject({ granted: null, refusal: "policy_denied" });
    expect(await ui().askParticipant(prompt(["senior_technician"]))).toMatchObject({ granted: ["sysinfo"] });
  });
  it("unknown presence needs a senior technician as well as the ask/notify rule", () => {
    const base = { policy: effectivePolicy(SERVER, { maxCaps: ["sysinfo", "shell", "view"], allowWhenNobody: true }), presence: "unknown" as const, requested: ["sysinfo" as const], now: Date.now() };
    expect(decideJump({ ...base, technicianRoles: ["technician"] })).toEqual({ accept: false, reason: "policy_denied" });
    expect(decideJump({ ...base, technicianRoles: ["senior_technician"] })).toMatchObject({ accept: true, mode: "ask" });
  });
});

describe("agent.config.json: unattended", () => {
  it("accepts a strict block and rejects anything unknown", () => {
    expect(parseUnattended({ maxCaps: ["sysinfo", "sysinfo"], allowWhenNobody: false }, true)).toEqual({ maxCaps: ["sysinfo"], allowWhenNobody: false });
    expect(() => parseUnattended({ maxCaps: ["sysinfo"], allowWhenNobody: false, extra: 1 }, true)).toThrow(ConfigError);
    expect(() => parseUnattended({ maxCaps: ["root"], allowWhenNobody: false }, true)).toThrow(ConfigError);
    expect(() => parseUnattended({ maxCaps: [], allowWhenNobody: "yes" }, true)).toThrow(ConfigError);
    expect(() => parseUnattended({ maxCaps: [], allowWhenNobody: true, anonKey: "bad key!" }, true)).toThrow(ConfigError);
    expect(() => parseUnattended({ maxCaps: [], allowWhenNobody: true, timeZone: "Not/AZone" }, true)).toThrow(ConfigError);
  });
  it("realtimeUrl is a development-only loopback setting", () => {
    expect(() => parseUnattended({ maxCaps: [], allowWhenNobody: true, realtimeUrl: "ws://127.0.0.1:1/x" }, true)).toThrow(ConfigError);
    expect(parseUnattended({ maxCaps: [], allowWhenNobody: true, realtimeUrl: "ws://127.0.0.1:1/x" }, false).realtimeUrl).toBe("ws://127.0.0.1:1/x");
    expect(() => parseUnattended({ maxCaps: [], allowWhenNobody: true, realtimeUrl: "ws://evil.example/x" }, false)).toThrow(ConfigError);
  });
  it("only with the talio transport", () => {
    expect(() => loadAgentConfig({ fileContents: { serverUrl: "http://127.0.0.1:1", unattended: { maxCaps: [], allowWhenNobody: true } }, env: { TASSIST_DEV: "1" }, home: "/tmp" })).toThrow(ConfigError);
  });
});

describe("small parsers", () => {
  it("the presence line is bounded; odd input is rejected", () => {
    expect(parseConsoleInfo('{"consoleUser":"ann","uid":501,"gid":20,"home":"/Users/ann","locked":false,"idleS":12}')).toEqual({ consoleUser: "ann", uid: 501, gid: 20, home: "/Users/ann", locked: false, idleS: 12 });
    expect(parseConsoleInfo('{"consoleUser":null,"locked":false,"idleS":null}')).toEqual({ consoleUser: null, locked: false, idleS: null });
    expect(parseConsoleInfo("nope")).toBeNull();
    expect(parseConsoleInfo('{"consoleUser":5,"locked":false}')).toBeNull();
    expect(parseConsoleInfo('{"consoleUser":"a","locked":false,"idleS":-1}')).toBeNull();
  });
  it("facts parsers", () => {
    expect(parseMacSerial('  | "IOPlatformSerialNumber" = "C02TEST123"\n')).toBe("C02TEST123");
    expect(parseMacMdm("MDM enrollment: Yes (User Approved)")).toBe(true);
    expect(parseMacMdm("MDM enrollment: No")).toBe(false);
    expect(parseWinFacts("domain=True\nserial=SN1\nmdm=False")).toEqual({ domainJoined: true, serial: "SN1", mdm: false });
  });
  it("data folders and the Realtime URL", () => {
    expect(serviceDataDir("darwin")).toBe("/Library/Application Support/T-Assistance");
    expect(serviceDataDir("win32", { ProgramData: "C:\\ProgramData" })).toBe("C:\\ProgramData\\T-Assistance");
    expect(serviceLogDir("darwin")).toBe("/Library/Logs/T-Assistance");
    expect(realtimeUrlFor("https://abcd.supabase.co/functions/v1/talio-tassist")).toBe("wss://abcd.supabase.co/realtime/v1/websocket");
  });
  it("desk helper command per platform", () => {
    expect(deskCommand("win32", "C:\\x\\ta-helper.exe", undefined)).toEqual({ file: "C:\\x\\ta-helper.exe", args: ["runas-user", "--", "C:\\x\\ta-helper.exe", "desk"] });
    expect(deskCommand("darwin", "/x/ta-helper", { uid: 501, user: "tester" })).toEqual({ file: "/bin/launchctl", args: ["asuser", "501", "/usr/bin/sudo", "-n", "-u", "tester", "-H", "/x/ta-helper", "desk"] });
    expect(deskCommand("darwin", "/x/ta-helper", undefined)).toBeNull();
    // never root in the person's session: the user name is checked, and uid and group list come from sudo (review M3)
    expect(deskCommand("darwin", "/x/ta-helper", { uid: 501, user: "a b; rm" })).toBeNull();
    expect(deskCommand("darwin", "/x/ta-helper", { uid: 501, user: "tester" })!.args).toContain("/usr/bin/sudo");
  });
  it("asUserCommand: Windows quotes the program through runas-user, other platforms need a uid and gid", () => {
    expect(asUserCommand("win32", "C:\\Program Files\\T\\ta-helper.exe", {}, { file: "C:\\Program Files\\T\\node.exe", args: ["main.mjs", "file-worker"] })!.args).toEqual(["runas-user", "--", '"C:\\Program Files\\T\\node.exe"', "main.mjs", "file-worker"]);
    expect(asUserCommand("linux", "/x", {}, { file: "/n", args: [] })).toBeNull();
    expect(asUserCommand("linux", "/x", { uid: 1, gid: 2 }, { file: "/n", args: ["a"] })).toEqual({ file: "/n", args: ["a"], uid: 1, gid: 2 });
  });
  it("the service refuses to run as an ordinary user", () => {
    expect(serviceProblem({ platform: "linux", getuid: () => 1000 })).toBeTruthy();
    expect(serviceProblem({ platform: "linux", getuid: () => 0 })).toBeUndefined();
    expect(serviceProblem({ platform: "win32", whoamiGroups: () => "Mandatory Label\\High Mandatory Level S-1-16-12288" })).toBeTruthy();
    expect(serviceProblem({ platform: "win32", whoamiGroups: () => "Mandatory Label\\System Mandatory Level S-1-16-16384" })).toBeUndefined();
  });
});

describe("run as", () => {
  const src = (c: unknown) => ({ read: async () => c as never });
  it("elevated is system; otherwise the console user; nobody signed in is refused", async () => {
    const r = new ConsoleUserRunAs(src({ consoleUser: "ann", uid: 501, gid: 20, home: "/Users/ann", locked: false, idleS: 1 }));
    expect(await r.resolve(true)).toEqual({ ok: true, exec: { runsAs: "system" } });
    expect(await r.resolve(false)).toMatchObject({ ok: true, exec: { runsAs: "user", uid: 501, gid: 20, home: "/Users/ann" } });
    const n = new ConsoleUserRunAs(src({ consoleUser: null, locked: false, idleS: null }));
    expect(await n.resolve(false)).toEqual({ ok: false, code: "nobody_present" });
    expect(await n.resolve(true)).toMatchObject({ ok: true });
    expect(await n.userHome()).toBeUndefined();
  });
});

describe("state file", () => {
  it("is atomic, private and cleared on revoke", () => {
    const f = join(mk(), "sub", "state.json");
    mkdirSync(join(f, ".."), { recursive: true });
    const st = new StateStore(f);
    expect(st.load()).toBeNull();
    const s = { v: 1 as const, assetId: "a", thumbprint: "t", serverUrl: "http://127.0.0.1:1", tenant: "AAAAAAAAAAAAAAAA", ctrReserved: 5, after: 3, state: "active" as const, doorbell: null, connection: "always" as const, policy: null, enrolledAt: "2026-12-14T00:00:00Z" };
    st.save(s);
    expect(st.load()).toMatchObject({ assetId: "a", after: 3 });
    expect(statSync(f).mode & 0o077).toBe(0);
    writeFileSync(f, "{broken");
    expect(st.load()).toBeNull();
    st.save(s);
    st.clear();
    expect(st.load()).toBeNull();
  });
});

describe("the device key behind ta-helper devkey (fake helper)", () => {
  const fakeSpawn = (env: Record<string, string>): SpawnFn => (_f, args, o) => spawn(process.execPath, [FAKE_HELPER, ...args], { ...o, env: { ...o.env, ...env } });
  it("init gives a P-256 JWK, sign gives a 64-byte signature that verifies, delete forgets the key", async () => {
    const dir = mk();
    const key = new HelperDeviceKey(join(dir, "ta-helper"), { spawn: fakeSpawn({ FAKE_HELPER_KEYFILE: join(dir, "key.json") }) });
    const jwk = await key.publicKey();
    expect(DeviceKeySchema.safeParse(jwk).success).toBe(true);
    const data = new TextEncoder().encode(deviceCommitMessage("s1", "p1", "c".repeat(64)));
    const sig = await key.sign(data);
    expect(sig).toHaveLength(64);
    expect(await verifyDeviceCommit(jwk, "s1", "p1", "c".repeat(64), bytesToBase64Url(sig))).toBe(true);
    expect(await verifyDeviceCommit(jwk, "s1", "p2", "c".repeat(64), bytesToBase64Url(sig))).toBe(false);
    await key.destroy();
    const again = new HelperDeviceKey(join(dir, "ta-helper"), { spawn: fakeSpawn({ FAKE_HELPER_KEYFILE: join(dir, "key.json") }) });
    expect((await again.publicKey()).x).not.toBe(jwk.x);
  });
  it("check passes, and a data folder the helper calls unsafe is reported with its reason (the service then does not start)", async () => {
    const dir = mk();
    const ok = new HelperDeviceKey(join(dir, "ta-helper"), { spawn: fakeSpawn({ FAKE_HELPER_KEYFILE: join(dir, "key.json") }) });
    await expect(ok.check()).resolves.toBeUndefined();
    const bad = new HelperDeviceKey(join(dir, "ta-helper"), { spawn: fakeSpawn({ FAKE_HELPER_KEYFILE: join(dir, "key.json"), FAKE_HELPER_CHECK: "refuse" }) });
    await expect(bad.check()).rejects.toThrow(/writable by others/);
  });
  it("an unattended config without the company's tenant key is refused (review M4)", () => {
    const base = { serverUrl: "https://x.example/functions/v1/talio-tassist", transport: "talio", unattended: { maxCaps: ["sysinfo"], allowWhenNobody: true } };
    expect(() => loadAgentConfig({ fileContents: base, env: {}, home: "/h" })).toThrow(/tenant/);
    expect(loadAgentConfig({ fileContents: { ...base, tenant: "AAAAAAAAAAAAAAAA" }, env: {}, home: "/h" }).unattended).toBeDefined();
  });
  it("MemDeviceKey signs the same way", async () => {
    const k = new MemDeviceKey();
    const sig = await k.sign(new TextEncoder().encode(deviceCommitMessage("s", "p", "d".repeat(64))));
    expect(await verifyDeviceCommit(await k.publicKey(), "s", "p", "d".repeat(64), bytesToBase64Url(sig))).toBe(true);
  });
  it("HelperPresence reads the helper's line and falls back to unknown (never nobody)", async () => {
    const dir = mk();
    const f = join(dir, "presence.json");
    writeFileSync(f, JSON.stringify({ consoleUser: "ann", uid: 1, gid: 1, home: "/h", locked: true, idleS: 3 }));
    const p = new HelperPresence(join(dir, "ta-helper"), { spawn: fakeSpawn({ FAKE_HELPER_PRESENCE_FILE: f }) });
    expect(await p.read()).toMatchObject({ consoleUser: "ann", locked: true, idleS: 3 });
    writeFileSync(f, "garbage");
    const r = await p.read();
    expect(readingOf(r).state).toBe("unknown");
  });
});
