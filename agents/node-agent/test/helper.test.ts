import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { LIMITS } from "@t-assistance/protocol";
import {
  FrameDecoder,
  HELPER_PROTOCOL_VERSION,
  HelperClient,
  HelperProtocolError,
  HelperStartError,
  KIND_JSON,
  KIND_VIDEO,
  MAX_JSON_BYTES,
  VIDEO_CODEC_JPEG,
  VIDEO_FLAG_KEYFRAME,
  encodeFrame,
  encodeJson,
  encodeVideoHeader,
  parseHelperMessage,
  parseVideoFrame,
  selfCheckJob,
  type HelperMessage,
  type SpawnFn,
  type VideoFrame,
} from "../src/helper.js";

const FAKE = join(dirname(fileURLToPath(import.meta.url)), "helpers", "fake-helper.mjs");
const FAKE_HELPER_PATH = join(tmpdir(), "ta-helper"); // an absolute path; the spawn hook runs the fake instead

/** Runs the fake helper (a node script) in place of the real binary. */
const fakeSpawn: SpawnFn = (_file, args, options) => spawn(process.execPath, [FAKE, ...args], options);

let dir: string;
let logFile: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "ta-helper-"));
  logFile = join(dir, "helper.log");
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));
const lines = () => {
  try {
    return readFileSync(logFile, "utf8").split("\n").filter(Boolean);
  } catch {
    return [];
  }
};
const until = async (cond: () => boolean, ms = 5000) => {
  const t = Date.now();
  while (!cond()) {
    if (Date.now() - t > ms) throw new Error("timed out waiting for condition");
    await new Promise((r) => setTimeout(r, 10));
  }
};

describe("frame protocol", () => {
  it("encodes u32 length (kind + payload) | kind | payload", () => {
    const f = encodeJson({ t: "hello" });
    expect([...f.subarray(0, 5)]).toEqual([0, 0, 0, 1 + JSON.stringify({ t: "hello" }).length, 1]);
  });

  it("decodes frames split at every byte boundary", () => {
    const wire = Buffer.concat([encodeJson({ t: "displays", list: [] }), encodeJson({ t: "banner.shown" })]);
    for (let cut = 1; cut < wire.length; cut++) {
      const d = new FrameDecoder();
      const got = [...d.push(wire.subarray(0, cut)), ...d.push(wire.subarray(cut))];
      expect(got.map((f) => f.kind)).toEqual([KIND_JSON, KIND_JSON]);
      expect(d.pending).toBe(0);
    }
  });

  it("reports a cut stream as pending bytes", () => {
    const d = new FrameDecoder();
    expect(d.push(encodeJson({ t: "x" }).subarray(0, 6))).toEqual([]);
    expect(d.pending).toBe(6);
  });

  it("rejects bad lengths and kinds before buffering", () => {
    expect(() => new FrameDecoder().push(Buffer.from([0, 0, 0, 0, 1]))).toThrow(HelperProtocolError);
    expect(() => new FrameDecoder().push(Buffer.from([0xff, 0xff, 0xff, 0xff, 1]))).toThrow(/bad frame length/);
    expect(() => new FrameDecoder().push(Buffer.from([0, 0, 0, 2, 9, 0]))).toThrow(/unknown frame kind/);
    // 64 KiB + 1 of JSON is refused as soon as the header arrives
    const head = Buffer.alloc(5);
    head.writeUInt32BE(MAX_JSON_BYTES + 2, 0);
    head[4] = KIND_JSON;
    expect(() => new FrameDecoder().push(head)).toThrow(/too large/);
    // a video frame needs its 16-byte header and a size bound
    expect(() => new FrameDecoder().push(Buffer.from([0, 0, 0, 6, 2, 1, 2, 3, 4, 5]))).toThrow(/without a header/);
    const big = Buffer.alloc(5);
    big.writeUInt32BE(1 + 16 + LIMITS.screenMaxFrameBytes + 1, 0);
    big[4] = KIND_VIDEO;
    expect(() => new FrameDecoder().push(big)).toThrow(/bad frame length/);
  });

  it("refuses to encode what the helper would refuse", () => {
    expect(() => encodeFrame(KIND_JSON, Buffer.alloc(MAX_JSON_BYTES + 1))).toThrow(HelperProtocolError);
    expect(() => encodeFrame(KIND_VIDEO, Buffer.alloc(15))).toThrow(HelperProtocolError);
    expect(() => encodeFrame(7, Buffer.alloc(1))).toThrow(HelperProtocolError);
    expect(encodeFrame(KIND_JSON, Buffer.alloc(MAX_JSON_BYTES)).length).toBe(5 + MAX_JSON_BYTES);
  });

  it("round-trips the 16-byte video header and bounds-checks it", () => {
    const h = { codec: VIDEO_CODEC_JPEG, flags: VIDEO_FLAG_KEYFRAME, display: 2, width: 1920, height: 1080, seq: 0xdeadbeef, ts: 99 };
    const payload = Buffer.concat([encodeVideoHeader(h), Buffer.from("data")]);
    expect(encodeVideoHeader(h).length).toBe(16);
    const v = parseVideoFrame(payload);
    expect(v.header).toEqual(h);
    expect(v.data.toString()).toBe("data");
    const bad = (patch: Partial<typeof h>) => parseVideoFrame(Buffer.concat([encodeVideoHeader({ ...h, ...patch }), Buffer.from("x")]));
    expect(() => bad({ codec: 9 })).toThrow(/codec/);
    expect(() => bad({ flags: 4 })).toThrow(/flags/);
    expect(() => bad({ display: 64 })).toThrow(/display/);
    expect(() => bad({ width: 0 })).toThrow(/dimensions/);
    expect(() => bad({ height: 65535 })).toThrow(/dimensions/);
  });
});

describe("helper messages are untrusted output", () => {
  it("accepts every message of design 3.6 in its exact shape", () => {
    const ok: unknown[] = [
      { t: "hello", version: 1, platform: "windows", encoders: ["h264", "jpeg"], features: ["banner"] },
      { t: "displays", list: [{ id: 0, name: "Main", width: 1920, height: 1080, primary: true }] },
      { t: "capture.started", display: 0, width: 10, height: 10, fps: 15, codec: "jpeg" },
      { t: "capture.stopped", reason: "error" },
      { t: "banner.shown" },
      { t: "banner.closed" },
      { t: "banner.button", name: "stop" },
      { t: "consent.result", granted: ["view"] },
      { t: "consent.result", granted: null },
      { t: "sas.typed", digits: "123456" },
      { t: "permission", kind: "screen_recording", state: "granted" },
      { t: "presence", present: true, locked: false, idleS: 4, user: "u" },
      { t: "secure_desktop", active: true },
      { t: "help.request", problem: "my printer" },
      { t: "error", code: "x", message: "y" },
    ];
    for (const m of ok) expect(parseHelperMessage(m).t).toBe((m as { t: string }).t);
  });

  it("rejects unknown types, wrong field types, and oversized strings", () => {
    const bad: unknown[] = [
      null,
      [],
      "hello",
      {},
      { t: 1 },
      { t: "nonsense" },
      { t: "hello", version: "1", platform: "windows", encoders: [], features: [] },
      { t: "hello", version: 1, platform: "plan9", encoders: [], features: [] },
      { t: "hello", version: 1, platform: "linux", encoders: [1], features: [] },
      { t: "displays", list: "x" },
      { t: "displays", list: Array.from({ length: 65 }, () => ({})) },
      { t: "banner.button", name: "explode" },
      { t: "sas.typed", digits: "12a" },
      { t: "sas.typed", digits: "1".repeat(13) },
      { t: "consent.result", granted: "view" },
      { t: "presence", present: "yes", locked: false, idleS: 1, user: "u" },
      { t: "presence", present: true, locked: false, idleS: -1, user: "u" },
      { t: "help.request", problem: "x".repeat(2001) },
      { t: "error", code: "x" },
      { t: "capture.started", display: 64 },
      // M2 review L4: every capture and display field is checked against the protocol limits.
      { t: "capture.started", display: 0, width: 0, height: 10, fps: 15, codec: "jpeg" },
      { t: "capture.started", display: 0, width: 8193, height: 10, fps: 15, codec: "jpeg" },
      { t: "capture.started", display: 0, width: 10, height: 10, fps: 31, codec: "jpeg" },
      { t: "capture.started", display: 0, width: 10, height: 10, fps: 15, codec: "vp9" },
      { t: "displays", list: [{ id: 64, name: "x", width: 1, height: 1, primary: true }] },
      { t: "displays", list: [{ id: 0, name: "x".repeat(201), width: 1, height: 1, primary: true }] },
      { t: "displays", list: [{ id: 0, name: "x", width: 0, height: 1, primary: true }] },
      { t: "displays", list: [{ id: 0, name: "x", width: 1, height: 8193, primary: true }] },
      { t: "displays", list: [{ id: 0, name: "x", width: 1, height: 1, primary: "yes" }] },
      { t: "permission", kind: "camera", state: "granted" },
      { t: "permission", kind: "accessibility", state: "maybe" },
    ];
    for (const m of bad) expect(() => parseHelperMessage(m), JSON.stringify(m)).toThrow(HelperProtocolError);
  });
});

describe("HelperClient with the fake helper", () => {
  const make = (mode: string, extra: Partial<ConstructorParameters<typeof HelperClient>[0]> = {}) => {
    const messages: HelperMessage[] = [];
    const videos: VideoFrame[] = [];
    const events = { restarts: [] as Array<[number, string]>, giveUp: [] as string[] };
    const client = new HelperClient({
      helperPath: FAKE_HELPER_PATH,
      spawn: fakeSpawn,
      env: { ...process.env, FAKE_HELPER_MODE: mode, FAKE_HELPER_LOG: logFile },
      startTimeoutMs: 1500,
      stopGraceMs: 500,
      onMessage: (m) => messages.push(m),
      onVideo: (v) => videos.push(v),
      onRestart: (n, why) => events.restarts.push([n, why]),
      onGiveUp: (why) => events.giveUp.push(why),
      ...extra,
    });
    return { client, messages, videos, events };
  };

  it("handshakes, exchanges messages, receives video, and exits when stdin closes", async () => {
    const { client, messages, videos } = make("normal");
    const hello = await client.start();
    expect(hello).toEqual({ version: HELPER_PROTOCOL_VERSION, platform: "linux", encoders: ["h264", "jpeg"], features: [] });
    expect(client.state).toBe("ready");
    expect(client.send({ t: "displays" })).toBe(true);
    await until(() => messages.length === 1);
    expect(messages[0]).toEqual({ t: "displays", list: [{ id: 0, name: "Fake display", width: 64, height: 64, primary: true }] });
    client.send({ t: "banner.show", lines: ["x"], buttons: [] });
    await until(() => messages.some((m) => m.t === "banner.shown"));
    client.send({ t: "capture.start", display: 0, fps: 5, maxWidth: 800, codecs: ["jpeg"] });
    await until(() => videos.length >= 1);
    expect(videos[0]!.header).toMatchObject({ codec: VIDEO_CODEC_JPEG, flags: VIDEO_FLAG_KEYFRAME, width: 64, height: 64, seq: 0 });
    expect([...videos[0]!.data.subarray(0, 2)]).toEqual([0xff, 0xd8]);
    await client.stop();
    expect(client.state).toBe("stopped");
    expect(client.send({ t: "displays" })).toBe(false);
    await until(() => lines().includes("stdin-closed"));
  });

  it("refuses a relative or empty helper path and never uses PATH", () => {
    expect(() => new HelperClient({ helperPath: "ta-helper" })).toThrow(HelperStartError);
    expect(() => new HelperClient({ helperPath: "" })).toThrow(HelperStartError);
    expect(() => new HelperClient({ helperPath: "./ta-helper" })).toThrow(HelperStartError);
  });

  it("fails to start when the helper is silent, speaks another version, or dies at once", async () => {
    for (const mode of ["silent", "badversion", "crashstart"]) {
      const { client } = make(mode, { startTimeoutMs: 400 });
      await expect(client.start(), mode).rejects.toThrow(HelperStartError);
      expect(client.state).toBe("failed");
    }
  });

  it("carries the reason H.264 is unavailable from hello, and none when it works", async () => {
    const a = make("noh264");
    const hello = await a.client.start();
    expect(hello.encoders).toEqual(["jpeg"]);
    expect(hello.h264Unavailable).toBe("no encoder");
    await a.client.stop();
    const b = make("normal");
    expect((await b.client.start()).h264Unavailable).toBeUndefined();
    await b.client.stop();
    expect(() => parseHelperMessage({ t: "hello", version: 1, platform: "windows", encoders: ["jpeg"], features: [], h264Unavailable: 5 })).toThrow(HelperProtocolError);
    expect(() => parseHelperMessage({ t: "hello", version: 1, platform: "windows", encoders: ["jpeg"], features: [], h264Unavailable: "x".repeat(201) })).toThrow(HelperProtocolError);
  });

  it("says why when the helper refuses to start (macOS below 13.3)", async () => {
    const { client } = make("nomac", { startTimeoutMs: 800 });
    const err = await client.start().then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(HelperStartError);
    expect((err as Error).message).toContain("os_unsupported");
    expect((err as Error).message).toContain("macOS 13.3 or newer");
  });

  it("fails to start when the binary does not exist", async () => {
    const client = new HelperClient({ helperPath: join(dir, "missing", "ta-helper") });
    await expect(client.start()).rejects.toThrow(HelperStartError);
  });

  it("a malformed message kills the helper and restarts it, at most helperRestartsPerSession times, then gives up with reason helper", async () => {
    expect(LIMITS.helperRestartsPerSession).toBe(3);
    const { client, events } = make("badschema");
    // the first helper greets, then misbehaves: the client has already counted it by the time we look
    await client.start();
    await until(() => events.giveUp.length === 1, 8000);
    expect(events.giveUp).toEqual(["helper"]);
    expect(client.state).toBe("failed");
    expect(client.restartCount).toBe(LIMITS.helperRestartsPerSession);
    expect(lines().filter((l) => l === "start")).toHaveLength(1 + LIMITS.helperRestartsPerSession);
    expect(client.send({ t: "displays" })).toBe(false);
  });

  it.each(["badlength", "badvideo", "badjson", "hugejson"])("treats %s as malformed output", async (mode) => {
    const { client, events } = make(mode, { maxRestarts: 1 });
    await client.start();
    await until(() => events.giveUp.length === 1, 8000);
    expect(client.restartCount).toBe(1);
    expect(events.restarts.length + events.giveUp.length).toBeGreaterThanOrEqual(1);
  });

  it("restarts after a crash and reports it", async () => {
    const { client, events, messages } = make("crash", { maxRestarts: 1 });
    await client.start();
    client.send({ t: "displays" }); // the fake exits on this
    await until(() => events.restarts.length === 1 || events.giveUp.length === 1, 8000);
    expect(events.restarts[0]?.[0]).toBe(1);
    expect(client.state).toBe("ready");
    expect(messages).toEqual([]);
    client.send({ t: "displays" }); // crashes again: out of restarts
    await until(() => events.giveUp.length === 1, 8000);
    expect(client.state).toBe("failed");
    await client.stop();
  });

  it("a stopped client never restarts", async () => {
    const { client, events } = make("normal");
    await client.start();
    await client.stop();
    await new Promise((r) => setTimeout(r, 100));
    expect(events.restarts).toEqual([]);
    expect(lines().filter((l) => l === "start")).toHaveLength(1);
  });
});

describe("selfCheckJob", () => {
  const run = (st: string, opts: { timeoutMs?: number } = {}) =>
    selfCheckJob(FAKE_HELPER_PATH, { spawn: fakeSpawn, env: { ...process.env, FAKE_HELPER_SELFTEST: st, FAKE_HELPER_LOG: logFile }, ...opts });

  it("passes only on `ok job` and exit 0, and asks for exactly `job --selftest`", async () => {
    expect(await run("ok")).toEqual({ ok: true });
    expect(lines()).toContain("job --selftest");
  });
  it("fails on a non-zero exit, on other output, on a hang, and on a missing or relative path", async () => {
    expect((await run("fail")).ok).toBe(false);
    expect((await run("garbage")).ok).toBe(false);
    const hang = await run("hang", { timeoutMs: 300 });
    expect(hang).toEqual({ ok: false, reason: expect.stringMatching(/timed out/) });
    expect((await selfCheckJob(join(dir, "nope"))).ok).toBe(false);
    expect((await selfCheckJob("ta-helper.exe")).ok).toBe(false);
  });
});

// The real Rust binary (Linux build), when `cargo build -p ta-helper` has been run in agents/.
const REAL = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "target", "debug", "ta-helper");
describe.skipIf(!existsSync(REAL) || process.platform === "win32")("HelperClient with the real ta-helper desk (synthetic Linux platform)", () => {
  it("handshakes, lists the synthetic display, needs the banner, then streams real JPEG frames", async () => {
    const messages: HelperMessage[] = [];
    const videos: VideoFrame[] = [];
    const client = new HelperClient({ helperPath: REAL, onMessage: (m) => messages.push(m), onVideo: (v) => videos.push(v) });
    const hello = await client.start();
    expect(hello).toMatchObject({ version: HELPER_PROTOCOL_VERSION, platform: "linux", encoders: ["jpeg"] });
    client.send({ t: "displays" });
    client.send({ t: "capture.start", display: 0, fps: 20, maxWidth: 320, codecs: ["jpeg"] });
    await until(() => messages.length === 2);
    expect(messages[0]).toEqual({ t: "displays", list: [{ id: 0, name: "Synthetic display", width: 320, height: 200, primary: true }] });
    expect(messages[1]).toMatchObject({ t: "error", code: "banner_required" });
    client.send({ t: "banner.show", lines: ["Right now: a technician is viewing your screen"], buttons: [{ name: "stop", label: "Stop" }] });
    await until(() => messages.some((m) => m.t === "banner.shown"));
    client.send({ t: "capture.start", display: 0, fps: 20, maxWidth: 320, codecs: ["jpeg"] });
    await until(() => videos.length >= 3);
    expect(messages.find((m) => m.t === "capture.started")).toEqual({ t: "capture.started", display: 0, width: 320, height: 200, fps: 20, codec: "jpeg" });
    expect(videos[0]?.header).toMatchObject({ codec: VIDEO_CODEC_JPEG, flags: VIDEO_FLAG_KEYFRAME, width: 320, height: 200, seq: 0 });
    expect([...(videos[0]?.data.subarray(0, 2) ?? [])]).toEqual([0xff, 0xd8]);
    client.send({ t: "capture.stop" });
    await until(() => messages.some((m) => m.t === "capture.stopped"));
    await client.stop();
  });
  it("the job subcommand refuses to run off Windows (selfCheck fails closed)", async () => {
    expect((await selfCheckJob(REAL)).ok).toBe(false);
  });
});
