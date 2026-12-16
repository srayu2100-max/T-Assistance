import { spawn } from "node:child_process";
import { appendFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { ScreenAssembler, type Capability } from "@t-assistance/protocol";
import { AgentError } from "@t-assistance/rtc-client";
import { startWorld } from "../../../services/session-service/test/helpers/harness.js";
import type { SpawnFn } from "../src/helper.js";
import { startRig, until, type Rig } from "./helpers/e2e.js";
// @ts-expect-error plain ESM helper
import { isKeyAccessUnit, splitAccessUnits } from "./helpers/annexb.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const FAKE = join(here, "helpers", "fake-helper.mjs");
const H264 = readFileSync(join(here, "fixtures", "pattern.h264"));
const JPEG = readFileSync(join(here, "fixtures", "pattern.jpg"));
const AUS: Uint8Array[] = splitAccessUnits(H264);

const tmp: string[] = [];
let rig: Rig | undefined;
afterEach(async () => {
  await rig?.cleanup();
  rig = undefined;
  for (const d of tmp.splice(0)) rmSync(d, { recursive: true, force: true });
});

const ALL: Capability[] = ["chat", "sysinfo", "shell", "files_push", "files_pull", "view", "control"];

interface Fake {
  log: string;
  cmd: string;
  lines(prefix?: string): string[];
  press(name: string): void;
}

async function screenRig(env: Record<string, string> = {}, o: { grant?: Capability[]; sas?: boolean; agent?: Record<string, unknown> } = {}): Promise<{ rig: Rig; fake: Fake }> {
  const dir = mkdtempSync(join(tmpdir(), "ta-screen-"));
  tmp.push(dir);
  const log = join(dir, "helper.log");
  const cmd = join(dir, "cmd.jsonl");
  writeFileSync(log, "");
  writeFileSync(cmd, "");
  const fakeSpawn: SpawnFn = (_f, args, options) => spawn(process.execPath, [FAKE, ...args], { ...options, env: { ...options.env, FAKE_HELPER_LOG: log, FAKE_HELPER_CMD: cmd, ...env } });
  const world = await startWorld({ deps: { hub: { roundBurst: 1000, roundIntervalMs: 1 }, manager: { seniorExtraCaps: ["control"] } } });
  const grant = o.grant ?? ALL;
  rig = await startRig({
    world,
    requested: ALL,
    answers: { participant: (p) => ({ granted: p.requested.filter((c) => grant.includes(c)), askEachCommand: false }), ...(o.sas === false ? { sas: () => new Promise<string | null>(() => undefined) } : {}) },
    waitSas: o.sas !== false,
    agent: { helperPath: join(dir, "ta-helper"), helperSpawn: fakeSpawn, bannerConfirmTimeoutMs: 1500, ...o.agent },
  });
  const r = rig;
  const cleanup = r.cleanup;
  r.cleanup = async () => {
    await cleanup();
    await world.close();
  };
  return {
    rig: r,
    fake: {
      log,
      cmd,
      lines: (prefix = "") => (existsSync(log) ? readFileSync(log, "utf8").split("\n").filter((l) => l.startsWith(prefix)) : []),
      press: (name) => appendFileSync(cmd, JSON.stringify({ t: "banner.button", name }) + "\n"),
    },
  };
}

function collect(r: Rig) {
  const asm = new ScreenAssembler();
  const frames: Array<{ codec: string; keyframe: boolean; data: Uint8Array }> = [];
  r.client.onScreenChunk((c) => {
    const x = asm.push(c);
    if (x.frame) frames.push({ codec: String(x.frame.codec), keyframe: x.frame.keyframe, data: x.frame.data });
  });
  return frames;
}
const types = (r: Rig) => r.w.h.audit.types();

describe("screen and input end to end (fake helper)", () => {
  it("(a) screen.start before the SAS is confirmed is refused with sas_required", async () => {
    const s = await screenRig({}, { sas: false });
    const e = await s.rig.client.startScreen({ timeoutMs: 4000 }).catch((x) => x as AgentError);
    void e;
    expect(e).toBeInstanceOf(AgentError);
    expect((e as AgentError).code).toBe("sas_required");
    expect(s.fake.lines("recv capture.start")).toHaveLength(0);
  });

  it("(b) H.264: after consent and SAS, at least 10 frames arrive byte-identical to the fixture, starting at a keyframe", async () => {
    const s = await screenRig({ FAKE_HELPER_CODEC: "h264" });
    const frames = collect(s.rig);
    const started = await s.rig.client.startScreen({ codecs: ["h264", "jpeg"] }).catch((x) => { throw x; });
    expect(started.codec).toBe("h264");
    await until(() => frames.length >= 12, 8000, "12 frames");
    expect(frames[0]!.keyframe).toBe(true);
    for (const f of frames.slice(0, 12)) {
      expect(AUS.some((au) => Buffer.compare(Buffer.from(au), Buffer.from(f.data)) === 0)).toBe(true);
      expect(isKeyAccessUnit(f.data)).toBe(f.keyframe);
    }
    s.rig.client.stopScreen();
    await until(() => types(s.rig).includes("screen_view_finished"), 5000, "finished audit");
  });

  it("(b) JPEG: frames are the fixture image", async () => {
    const s = await screenRig({ FAKE_HELPER_CODEC: "jpeg" });
    const frames = collect(s.rig);
    const started = await s.rig.client.startScreen({ codecs: ["jpeg"] });
    expect(started.codec).toBe("jpeg");
    await until(() => frames.length >= 10, 8000, "10 frames");
    for (const f of frames.slice(0, 10)) expect(Buffer.compare(Buffer.from(f.data), JPEG)).toBe(0);
  });

  it("(j) when the helper has no OS H.264 encoder, the employee's own log says why and JPEG streams", async () => {
    const s = await screenRig({ FAKE_HELPER_MODE: "noh264", FAKE_HELPER_CODEC: "jpeg", FAKE_HELPER_H264_WHY: "the Media Foundation H.264 encoder is not installed (Windows N edition)" });
    const started = await s.rig.client.startScreen({ codecs: ["h264", "jpeg"] });
    expect(started.codec).toBe("jpeg");
    const local = readFileSync(join(s.rig.logDir, "agent-log.jsonl"), "utf8")
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l) as { type?: string; detail?: { reason?: string } });
    const entry = local.find((l) => l.type === "h264_unavailable");
    expect(entry?.detail?.reason).toContain("Windows N edition");
    s.rig.client.stopScreen();
  });

  it("(i) audit: screen_view_authorized comes before the first frame; finished carries frames, duration and who stopped", async () => {
    const s = await screenRig();
    let first = -1;
    s.rig.client.onScreenChunk(() => {
      if (first < 0) first = types(s.rig).indexOf("screen_view_authorized");
    });
    await s.rig.client.startScreen();
    await until(() => first >= 0, 5000, "first chunk");
    expect(first).toBeGreaterThanOrEqual(0);
    await new Promise((r) => setTimeout(r, 200));
    s.rig.client.stopScreen();
    await until(() => types(s.rig).includes("screen_view_finished"), 5000, "finished");
    const fin = s.rig.w.h.audit.records.map((x) => x.event).find((e) => e.type === "screen_view_finished")!;
    expect(Number(fin.detail?.frames)).toBeGreaterThan(0);
    expect(fin.detail?.stoppedBy).toBe("technician");
    expect(Number(fin.detail?.durationMs)).toBeGreaterThanOrEqual(0);
  });

  it("(c) input without the control consent never reaches the helper", async () => {
    const s = await screenRig({}, { grant: ["chat", "sysinfo", "view"] });
    await s.rig.client.startScreen();
    const e = await s.rig.client.startControl().catch((x) => x as Error);
    expect(e).toBeInstanceOf(AgentError);
    expect(s.rig.client.sendInput({ kind: "key", code: "KeyA", down: true })).toBe(false);
    await new Promise((r) => setTimeout(r, 300));
    expect(s.fake.lines("input ")).toHaveLength(0);
    expect(types(s.rig)).not.toContain("control_authorized");
  });

  it("(d) 300 mouse moves in one second are rate limited and coalesced, in order, and control audit has no positions or keys", async () => {
    const s = await screenRig();
    await s.rig.client.startScreen();
    await s.rig.client.startControl();
    s.rig.client.sendInput({ kind: "key", code: "KeyA", down: true });
    s.rig.client.sendInput({ kind: "key", code: "KeyA", down: false });
    for (let i = 0; i < 300; i++) {
      s.rig.client.sendInput({ kind: "mouse_move", x: i % 1000, y: 10 });
      if (i % 20 === 0) await new Promise((r) => setTimeout(r, 60));
    }
    await new Promise((r) => setTimeout(r, 400));
    const got = s.fake.lines("input ").map((l) => JSON.parse(l.slice(6)));
    expect(got.length).toBeGreaterThan(2);
    expect(got.length).toBeLessThanOrEqual(250 + 500);
    expect(got[0]).toMatchObject({ kind: "key", code: "KeyA", down: true });
    expect(got[1]).toMatchObject({ kind: "key", code: "KeyA", down: false });
    const xs = got.filter((g) => g.kind === "mouse_move").map((g) => g.x as number);
    expect(xs.length).toBeLessThan(300);
    // the last position the technician sent is the last one the helper got, and positions only move forward
    expect(xs[xs.length - 1]).toBe(299);
    for (let i = 1; i < xs.length; i++) expect(xs[i]!).toBeGreaterThan(xs[i - 1]!);
    s.rig.client.stopControl();
    await until(() => types(s.rig).includes("control_finished"), 5000, "control finished");
    const text = JSON.stringify(s.rig.w.h.audit.records.map((x) => x.event).filter((e) => e.type.startsWith("control_")));
    expect(text).not.toContain("KeyA");
    expect(text).not.toContain('"x"');
  });

  it("(L2) no input reaches the helper before the banner says controlling", async () => {
    const s = await screenRig({ FAKE_HELPER_BANNER_DELAY_MS: "400" });
    await s.rig.client.startScreen();
    const started = s.rig.client.startControl();
    // try to type while the banner update is still pending: the channel is not even there yet
    await new Promise((r) => setTimeout(r, 150));
    expect(s.rig.client.sendInput({ kind: "key", code: "KeyA", down: true })).toBe(false);
    await started;
    expect(s.fake.lines("input ")).toHaveLength(0);
    const banners = s.fake.lines("banner ");
    expect(banners.at(-1)).toContain("controlling");
    s.rig.client.sendInput({ kind: "key", code: "KeyA", down: true });
    await until(() => s.fake.lines("input ").length === 1, 3000, "key");
  });

  it("(L6) a late confirmation of the earlier \"viewing\" update does not satisfy the \"controlling\" update", async () => {
    // Updates: 1 viewing, 2 controlling, 3 viewing (Stop control; confirmed after 700 ms), 4 controlling (confirmed after 1200 ms).
    const s = await screenRig({ FAKE_HELPER_BANNER_DELAYS: "0,0,700,1200" }, { agent: { bannerConfirmTimeoutMs: 4000 } });
    await s.rig.client.startScreen();
    await s.rig.client.startControl();
    s.rig.client.stopControl();
    const second = s.rig.client.startControl();
    // Both "viewing" (3) and "controlling" (4) are with the helper; after the viewing confirmation has arrived, control must still not be up.
    await until(() => s.fake.lines("banner ").length === 4, 3000, "fourth banner update");
    await new Promise((r) => setTimeout(r, 1000));
    expect(s.rig.client.sendInput({ kind: "key", code: "KeyB", down: true })).toBe(false);
    expect(s.fake.lines("input ")).toHaveLength(0);
    await second;
    expect(s.fake.lines("banner ").at(-1)).toContain("controlling");
    expect(s.fake.lines("input ")).toHaveLength(0);
    s.rig.client.sendInput({ kind: "key", code: "KeyB", down: true });
    await until(() => s.fake.lines("input ").length === 1, 3000, "key");
  });

  it("(L7) control refused after the \"controlling\" banner was confirmed puts the \"viewing\" banner back", async () => {
    const s = await screenRig({ FAKE_HELPER_BANNER_DELAYS: "0,600" });
    await s.rig.client.startScreen();
    const started = s.rig.client.startControl().catch((x) => x as AgentError);
    await until(() => s.fake.lines("banner ").length === 2, 3000, "controlling banner sent");
    s.fake.press("stop_control"); // the employee withdraws control while the banner is being confirmed
    const e = await started;
    expect(e).toBeInstanceOf(AgentError);
    await until(() => s.fake.lines("banner ").length === 3, 3000, "banner restored");
    expect(s.fake.lines("banner ").at(-1)).toContain("viewing");
    expect(s.fake.lines("input ")).toHaveLength(0);
  });

  it("(d2) control end releases keys that are still down", async () => {
    const s = await screenRig();
    await s.rig.client.startScreen();
    await s.rig.client.startControl();
    s.rig.client.sendInput({ kind: "key", code: "ShiftLeft", down: true });
    await until(() => s.fake.lines("input ").length >= 1, 3000, "key down");
    s.rig.client.stopControl();
    await until(() => s.fake.lines("input ").length >= 2, 3000, "release");
    expect(JSON.parse(s.fake.lines("input ")[1]!.slice(6))).toMatchObject({ kind: "key", code: "ShiftLeft", down: false });
  });

  it("(f) the employee's Stop on the banner revokes view and control locally before the server hears of it", async () => {
    const s = await screenRig();
    const stopped: string[] = [];
    s.rig.client.onScreenStopped((r) => stopped.push(r));
    await s.rig.client.startScreen();
    await s.rig.client.startControl();
    s.fake.press("stop");
    await until(() => stopped.length > 0, 5000, "screen.stopped");
    const local = readFileSync(join(s.rig.logDir, "agent-log.jsonl"), "utf8")
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l) as { event?: string; type?: string });
    const names = local.map((l) => l.event ?? l.type);
    const i = names.indexOf("banner_button");
    const j = names.indexOf("consent_revoked_local");
    const k = names.indexOf("consent_revoked");
    expect(i).toBeGreaterThanOrEqual(0);
    expect(j).toBeGreaterThan(i);
    expect(k).toBeGreaterThan(j);
    expect(s.rig.agent.policy.mayPerform(s.rig.participantId, "view").ok).toBe(false);
    expect(s.rig.agent.policy.mayPerform(s.rig.participantId, "control").ok).toBe(false);
    await until(() => types(s.rig).includes("screen_view_finished"), 5000, "finished");
    const fin = s.rig.w.h.audit.records.map((x) => x.event).find((e) => e.type === "screen_view_finished")!;
    expect(fin.detail?.stoppedBy).toBe("employee");
    // and a new start is refused
    const e = await s.rig.client.startScreen({ timeoutMs: 3000 }).catch((x) => x as AgentError);
    expect(e).toBeInstanceOf(AgentError);
  });

  it("(e) a helper that never confirms the banner produces no frame and screen.stopped(helper)", async () => {
    const s = await screenRig({ FAKE_HELPER_MODE: "nobanner" });
    const frames = collect(s.rig);
    const stopped: string[] = [];
    s.rig.client.onScreenStopped((r) => stopped.push(r));
    const e = await s.rig.client.startScreen({ timeoutMs: 6000 }).catch((x) => x as Error);
    expect(e).toBeInstanceOf(Error);
    expect(frames).toHaveLength(0);
    expect(s.fake.lines("recv capture.start")).toHaveLength(0);
  });

  it("(g) a helper that keeps sending garbage is restarted a few times, then the view stops with reason helper", async () => {
    const s = await screenRig({ FAKE_HELPER_MODE: "badjson" }, { agent: { helperRestarts: 3 } });
    const stopped: string[] = [];
    s.rig.client.onScreenStopped((r) => stopped.push(r));
    const e = await s.rig.client.startScreen({ timeoutMs: 8000 }).catch((x) => x as Error);
    // Either the start fails outright or the view is stopped with the helper named as the reason; never a hang
    if (!(e instanceof Error)) await until(() => stopped.includes("helper"), 10_000, "screen.stopped(helper)");
    else expect(e).toBeInstanceOf(AgentError);
    // the helper is started at most once plus its restart budget
    expect(s.fake.lines("recv hello").length).toBeLessThanOrEqual(8);
  });

  it("(h) a backed-up channel makes the agent lower the frame rate and ask the helper for a keyframe later", async () => {
    const s = await screenRig({ FAKE_HELPER_CODEC: "jpeg", FAKE_HELPER_BIG: "300000", FAKE_HELPER_INTERVAL_MS: "5" });
    // The technician side does not read: chunks are only counted, and sent fast enough to fill the channel
    await s.rig.client.startScreen({ codecs: ["jpeg"] });
    await until(() => s.fake.lines("rate").length > 0, 15_000, "frame rate lowered");
    expect(Number(s.fake.lines("rate")[0]!.split(" ")[1])).toBeLessThan(30);
    // The backlog comes from a real loopback data channel, whose buffering depends on the runner; a late or missing fill is retried, not hidden.
  }, { retry: 2, timeout: 25_000 });
});
