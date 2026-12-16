import { spawn as nodeSpawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import { isAbsolute, win32 } from "node:path";
import { LIMITS, sanitizeForLog } from "@t-assistance/protocol";
import { childEnv } from "./ops/shell.js";

/**
 * The agent's side of the `ta-helper` stdio protocol (design D1 and 3.6).
 *
 * Frames are `u32 length (big-endian) | u8 kind | payload`, where `length` counts the kind byte plus the payload.
 * Kind 1 is a JSON control message (UTF-8, at most 64 KiB); kind 2 is a video frame: a 16-byte header followed by
 * the encoded bytes, at most `LIMITS.screenMaxFrameBytes`.
 *
 * The helper is untrusted output: every message is parsed against a strict schema, every length is checked before
 * any allocation, and a malformed message kills the helper (restarted at most `helperRestartsPerSession` times).
 */

export const HELPER_PROTOCOL_VERSION = 1;
export const KIND_JSON = 1;
export const KIND_VIDEO = 2;
export const MAX_JSON_BYTES = 64 * 1024;
export const VIDEO_HEADER_BYTES = 16;
export const MAX_VIDEO_PAYLOAD_BYTES = VIDEO_HEADER_BYTES + LIMITS.screenMaxFrameBytes;

export class HelperProtocolError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "HelperProtocolError";
  }
}

// ------------------------------------------------------------------ framing

export function encodeFrame(kind: number, payload: Uint8Array): Buffer {
  checkPayload(kind, payload.length);
  const out = Buffer.allocUnsafe(5 + payload.length);
  out.writeUInt32BE(payload.length + 1, 0);
  out[4] = kind;
  out.set(payload, 5);
  return out;
}

export function encodeJson(message: unknown): Buffer {
  return encodeFrame(KIND_JSON, Buffer.from(JSON.stringify(message), "utf8"));
}

function checkPayload(kind: number, len: number): void {
  if (kind === KIND_JSON) {
    if (len > MAX_JSON_BYTES) throw new HelperProtocolError(`JSON message of ${len} bytes is too large`);
  } else if (kind === KIND_VIDEO) {
    if (len < VIDEO_HEADER_BYTES) throw new HelperProtocolError("video frame without a header");
    if (len > MAX_VIDEO_PAYLOAD_BYTES) throw new HelperProtocolError(`video frame of ${len} bytes is too large`);
  } else {
    throw new HelperProtocolError(`unknown frame kind ${kind}`);
  }
}

export interface RawFrame {
  kind: number;
  payload: Buffer;
}

/** Incremental decoder: feed it chunks, get whole frames. Throws HelperProtocolError on anything malformed. */
export class FrameDecoder {
  private chunks: Buffer[] = [];
  private size = 0;

  push(chunk: Buffer): RawFrame[] {
    this.chunks.push(chunk);
    this.size += chunk.length;
    const out: RawFrame[] = [];
    for (;;) {
      if (this.size < 5) break;
      const head = this.peek(5);
      const length = head.readUInt32BE(0);
      // Bound the declared length before waiting for (or buffering) that many bytes.
      if (length < 1 || length > 1 + MAX_VIDEO_PAYLOAD_BYTES) throw new HelperProtocolError(`bad frame length ${length}`);
      const kind = head[4] as number;
      checkPayload(kind, length - 1);
      if (this.size < 4 + length) break;
      const all = this.take(4 + length);
      out.push({ kind, payload: all.subarray(5) });
    }
    return out;
  }

  /** Bytes buffered but not yet a whole frame (a stream that ends with this non-zero was cut). */
  get pending(): number {
    return this.size;
  }

  private peek(n: number): Buffer {
    if (this.chunks[0] && this.chunks[0].length >= n) return this.chunks[0];
    const joined = Buffer.concat(this.chunks, this.size);
    this.chunks = [joined];
    return joined;
  }

  private take(n: number): Buffer {
    const joined = this.peek(n);
    const frame = Buffer.from(joined.subarray(0, n));
    const rest = joined.subarray(n);
    this.chunks = rest.length ? [rest] : [];
    this.size = rest.length;
    return frame;
  }
}

// ----------------------------------------------------------------- messages

export interface VideoHeader {
  codec: number;
  flags: number;
  display: number;
  width: number;
  height: number;
  seq: number;
  ts: number;
}

export interface VideoFrame {
  header: VideoHeader;
  data: Buffer;
}

export const VIDEO_CODEC_H264 = 1;
export const VIDEO_CODEC_JPEG = 2;
export const VIDEO_FLAG_KEYFRAME = 1;

export function encodeVideoHeader(h: VideoHeader): Buffer {
  const b = Buffer.alloc(VIDEO_HEADER_BYTES);
  b[0] = h.codec;
  b[1] = h.flags;
  b.writeUInt16BE(h.display, 2);
  b.writeUInt16BE(h.width, 4);
  b.writeUInt16BE(h.height, 6);
  b.writeUInt32BE(h.seq, 8);
  b.writeUInt32BE(h.ts, 12);
  return b;
}

/** Parses and bounds-checks a video frame payload. */
export function parseVideoFrame(payload: Buffer): VideoFrame {
  if (payload.length < VIDEO_HEADER_BYTES) throw new HelperProtocolError("video frame without a header");
  const header: VideoHeader = {
    codec: payload[0] as number,
    flags: payload[1] as number,
    display: payload.readUInt16BE(2),
    width: payload.readUInt16BE(4),
    height: payload.readUInt16BE(6),
    seq: payload.readUInt32BE(8),
    ts: payload.readUInt32BE(12),
  };
  if (header.codec !== VIDEO_CODEC_H264 && header.codec !== VIDEO_CODEC_JPEG) throw new HelperProtocolError(`unknown codec ${header.codec}`);
  if ((header.flags & ~VIDEO_FLAG_KEYFRAME) !== 0) throw new HelperProtocolError("unknown video flags");
  if (header.display > 63) throw new HelperProtocolError("display out of range");
  if (header.width < 1 || header.height < 1 || header.width > 8192 || header.height > 8192) {
    throw new HelperProtocolError("video dimensions out of range");
  }
  const data = payload.subarray(VIDEO_HEADER_BYTES);
  if (data.length > LIMITS.screenMaxFrameBytes) throw new HelperProtocolError("video frame too large");
  return { header, data };
}

export interface HelperDisplay {
  id: number;
  name: string;
  width: number;
  height: number;
  primary: boolean;
}

export interface HelperHello {
  version: number;
  platform: "windows" | "macos" | "linux";
  encoders: string[];
  features: string[];
  /** Why the OS H.264 encoder is not used (Windows N edition, no encoder on this Mac, ...). Absent when H.264 works. */
  h264Unavailable?: string;
}

export type HelperMessage =
  | ({ t: "hello" } & HelperHello)
  | { t: "displays"; list: HelperDisplay[] }
  | { t: "capture.started"; display: number; width: number; height: number; fps: number; codec: "jpeg" | "h264" }
  | { t: "capture.stopped"; reason: string }
  | { t: "banner.shown"; seq?: number }
  | { t: "banner.closed" }
  | { t: "banner.button"; name: "stop" | "stop_control" | "end" | "chat" }
  | { t: "consent.result"; granted: string[] | null }
  | { t: "file.result"; id: string; allowed: boolean }
  | { t: "sas.typed"; digits: string }
  | { t: "permission"; kind: "screen_recording" | "accessibility"; state: "granted" | "denied" | "asking" }
  | { t: "presence"; present: boolean; locked: boolean; idleS: number; user: string }
  | { t: "secure_desktop"; active: boolean }
  | { t: "help.request"; problem: string }
  | { t: "error"; code: string; message: string };

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
const isStr = (v: unknown, max: number): v is string => typeof v === "string" && v.length <= max;
const isStrList = (v: unknown, maxItems: number, maxLen: number): v is string[] => Array.isArray(v) && v.length <= maxItems && v.every((x) => isStr(x, maxLen));
const isNat = (v: unknown, max: number): v is number => typeof v === "number" && Number.isInteger(v) && v >= 0 && v <= max;

/** Validates one decoded JSON value from the helper. Throws HelperProtocolError (the helper is then killed). */
export function parseHelperMessage(v: unknown): HelperMessage {
  const bad = (why: string): never => {
    throw new HelperProtocolError(why);
  };
  if (!isObj(v) || typeof v.t !== "string") return bad("a message needs a string field t");
  switch (v.t) {
    case "hello":
      if (!isNat(v.version, 1_000_000) || !(v.platform === "windows" || v.platform === "macos" || v.platform === "linux")) return bad("bad hello");
      if (!isStrList(v.encoders, 16, 32) || !isStrList(v.features, 64, 64)) return bad("bad hello lists");
      if (v.h264Unavailable !== undefined && !isStr(v.h264Unavailable, 200)) return bad("bad hello h264Unavailable");
      return { t: "hello", version: v.version, platform: v.platform, encoders: v.encoders, features: v.features, ...(v.h264Unavailable !== undefined ? { h264Unavailable: v.h264Unavailable } : {}) };
    case "displays":
      if (!Array.isArray(v.list) || v.list.length > 16) return bad("bad displays");
      // Only the known fields are copied, each checked against the protocol limits (M2 review L4).
      return {
        t: "displays",
        list: v.list.map((d): HelperDisplay => {
          if (!isObj(d) || !isNat(d.id, 63) || !isStr(d.name, LIMITS.shortTextChars) || !isNat(d.width, 8192) || !isNat(d.height, 8192) || d.width < 1 || d.height < 1 || typeof d.primary !== "boolean") {
            return bad("bad display entry");
          }
          return { id: d.id, name: d.name, width: d.width, height: d.height, primary: d.primary };
        }),
      };
    case "capture.started": {
      if (!isNat(v.display, 63) || !isNat(v.width, 8192) || !isNat(v.height, 8192) || v.width < 1 || v.height < 1) return bad("bad capture.started");
      if (!isNat(v.fps, LIMITS.screenMaxFps) || v.fps < 1 || (v.codec !== "jpeg" && v.codec !== "h264")) return bad("bad capture.started");
      return { t: "capture.started", display: v.display, width: v.width, height: v.height, fps: v.fps, codec: v.codec };
    }
    case "capture.stopped":
      if (!isStr(v.reason, 64)) return bad("bad reason");
      return { t: "capture.stopped", reason: v.reason };
    case "banner.shown":
      // The helper echoes the number of the `banner.show` that is now on screen (review L6).
      return typeof v.seq === "number" && Number.isInteger(v.seq) && v.seq >= 0 && v.seq <= 0xffffffff ? { t: "banner.shown", seq: v.seq } : { t: "banner.shown" };
    case "banner.closed":
      return { t: v.t };
    case "banner.button":
      if (v.name !== "stop" && v.name !== "stop_control" && v.name !== "end" && v.name !== "chat") return bad("bad banner button");
      return { t: "banner.button", name: v.name };
    case "file.result":
      if (typeof v.allowed !== "boolean" || typeof v.id !== "string" || !/^[A-Za-z0-9_-]{1,64}$/.test(v.id)) return bad("bad file result");
      return { t: "file.result", id: v.id, allowed: v.allowed };
    case "consent.result":
      if (v.granted !== null && !isStrList(v.granted, 32, 32)) return bad("bad consent result");
      return { t: "consent.result", granted: v.granted as string[] | null };
    case "sas.typed":
      if (typeof v.digits !== "string" || !/^\d{1,12}$/.test(v.digits)) return bad("bad sas digits");
      return { t: "sas.typed", digits: v.digits };
    case "permission":
      if ((v.kind !== "screen_recording" && v.kind !== "accessibility") || (v.state !== "granted" && v.state !== "denied" && v.state !== "asking")) return bad("bad permission");
      return { t: "permission", kind: v.kind, state: v.state };
    case "presence":
      if (typeof v.present !== "boolean" || typeof v.locked !== "boolean" || !isNat(v.idleS, 31_536_000) || !isStr(v.user, 256)) return bad("bad presence");
      return { t: "presence", present: v.present, locked: v.locked, idleS: v.idleS, user: v.user };
    case "secure_desktop":
      if (typeof v.active !== "boolean") return bad("bad secure_desktop");
      return { t: "secure_desktop", active: v.active };
    case "help.request":
      if (!isStr(v.problem, 2000)) return bad("bad help.request");
      return { t: "help.request", problem: v.problem };
    case "error":
      if (!isStr(v.code, 64) || !isStr(v.message, 1000)) return bad("bad error");
      return { t: "error", code: v.code, message: v.message };
    default:
      return bad(`unknown message type`);
  }
}

// -------------------------------------------------------- the helper process

export type SpawnFn = (file: string, args: readonly string[], options: SpawnOptions) => ChildProcess;

export interface HelperHandlers {
  onMessage?(m: HelperMessage): void;
  onVideo?(f: VideoFrame): void;
  /** The helper was killed and a new one is running (after a crash or a malformed message). */
  onRestart?(n: number, reason: string): void;
  /** Restarts are used up: view and control must stop with reason `helper`. */
  onGiveUp?(reason: string): void;
}

export interface HelperClientOptions extends HelperHandlers {
  /** Absolute path of `ta-helper`. Never looked up through PATH. */
  helperPath: string;
  spawn?: SpawnFn;
  env?: NodeJS.ProcessEnv;
  startTimeoutMs?: number;
  maxRestarts?: number;
  /** After stdin closes, how long to wait for the helper to exit before killing it. */
  stopGraceMs?: number;
  /**
   * Service mode: how to start `desk` inside the signed-in person's session (`ta-helper runas-user -- ta-helper desk`, or `launchctl asuser <uid> ta-helper desk`).
   * Asked at every start; null = nobody to start it for. `file` must be absolute.
   */
  command?: () => { file: string; args: string[] } | null;
}

export type HelperState = "idle" | "starting" | "ready" | "failed" | "stopped";

export class HelperStartError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "HelperStartError";
  }
}

export function assertAbsoluteHelperPath(p: string): void {
  if (typeof p !== "string" || p.length === 0 || !(isAbsolute(p) || win32.isAbsolute(p)) || p.includes("\0")) throw new HelperStartError("the helper path must be absolute");
}

interface Run {
  child: ChildProcess;
  decoder: FrameDecoder;
  dead: boolean;
}

/** Spawns and supervises `ta-helper desk`. One per agent session. */
export class HelperClient {
  private readonly spawnFn: SpawnFn;
  private readonly startTimeoutMs: number;
  private readonly maxRestarts: number;
  private readonly stopGraceMs: number;
  private run?: Run;
  private _state: HelperState = "idle";
  private _hello?: HelperHello;
  private restarts = 0;
  private stopping = false;

  constructor(private readonly o: HelperClientOptions) {
    assertAbsoluteHelperPath(o.helperPath);
    this.spawnFn = o.spawn ?? (nodeSpawn as SpawnFn);
    this.startTimeoutMs = o.startTimeoutMs ?? LIMITS.helperStartTimeoutMs;
    this.maxRestarts = o.maxRestarts ?? LIMITS.helperRestartsPerSession;
    this.stopGraceMs = o.stopGraceMs ?? 1000;
  }

  get state(): HelperState {
    return this._state;
  }
  get hello(): HelperHello | undefined {
    return this._hello;
  }
  get restartCount(): number {
    return this.restarts;
  }

  /** Starts the helper and completes the handshake. Rejects with HelperStartError (nothing is left running). */
  async start(): Promise<HelperHello> {
    if (this._state !== "idle" && this._state !== "stopped") throw new HelperStartError(`the helper is already ${this._state}`);
    this.stopping = false;
    this._state = "starting";
    const restartsBefore = this.restarts;
    let hello: HelperHello;
    try {
      hello = await this.launch();
    } catch (err) {
      this._state = "failed";
      throw err instanceof HelperStartError ? err : new HelperStartError(String(err));
    }
    this._hello = hello;
    // A helper that misbehaved right after its hello has already been handed to restart(), which owns the state.
    if (this.restarts === restartsBefore && this._state === "starting" && this.run && !this.run.dead) this._state = "ready";
    return hello;
  }

  /** Sends one control message. False when the helper is not running or the message is not allowed. */
  send(message: { t: string; [k: string]: unknown }): boolean {
    const run = this.run;
    if (!run || run.dead || this._state !== "ready" || !run.child.stdin?.writable) return false;
    let frame: Buffer;
    try {
      frame = encodeJson(message);
    } catch {
      return false;
    }
    run.child.stdin.write(frame);
    return true;
  }

  /** Closes stdin (the helper exits when it closes), then kills it if it lingers. */
  async stop(): Promise<void> {
    this.stopping = true;
    this._state = "stopped";
    const run = this.run;
    this.run = undefined;
    if (!run || run.dead) return;
    run.dead = true;
    const exited = new Promise<void>((resolve) => {
      if (run.child.exitCode !== null || run.child.signalCode !== null) return resolve();
      run.child.once("exit", () => resolve());
    });
    try {
      run.child.stdin?.end();
    } catch {
      /* already closed */
    }
    const timer = setTimeout(() => this.kill(run.child), this.stopGraceMs);
    timer.unref();
    await exited;
    clearTimeout(timer);
  }

  // ------------------------------------------------------------- internals

  private kill(child: ChildProcess): void {
    try {
      child.stdin?.destroy();
    } catch {
      /* ignore */
    }
    try {
      child.kill("SIGKILL");
    } catch {
      /* already gone */
    }
  }

  /** Spawn, send hello, wait for the helper's hello. */
  private launch(): Promise<HelperHello> {
    return new Promise<HelperHello>((resolve, reject) => {
      let settled = false;
      let child: ChildProcess;
      try {
        const cmd = this.o.command ? this.o.command() : { file: this.o.helperPath, args: ["desk"] };
        if (!cmd) throw new Error("nobody is signed in to start it for");
        assertAbsoluteHelperPath(cmd.file);
        child = this.spawnFn(cmd.file, cmd.args, {
          stdio: ["pipe", "pipe", "ignore"],
          env: childEnv(this.o.env ?? process.env),
          windowsHide: true,
          shell: false,
        });
      } catch (err) {
        reject(new HelperStartError(`could not start the helper: ${String(err)}`));
        return;
      }
      const run: Run = { child, decoder: new FrameDecoder(), dead: false };
      this.run = run;
      const fail = (why: string) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        run.dead = true;
        this.kill(child);
        if (this.run === run) this.run = undefined;
        reject(new HelperStartError(why));
      };
      const timer = setTimeout(() => fail("the helper did not answer in time"), this.startTimeoutMs);
      timer.unref();

      let greeted = false;
      const broken = (why: string) => {
        if (run.dead) return;
        if (!greeted) fail(why);
        else this.onBroken(run, why);
      };
      child.stdout?.on("data", (chunk: Buffer) => {
        if (run.dead) return;
        try {
          for (const f of run.decoder.push(chunk)) {
            if (run.dead) return;
            if (!greeted) {
              if (f.kind !== KIND_JSON) throw new HelperProtocolError("the helper did not start with hello");
              const m = parseHelperMessage(parseJson(f.payload));
              if (m.t === "error") return fail(`the helper refused to start: ${m.code}: ${sanitizeForLog(m.message, 200)}`);
              if (m.t !== "hello") throw new HelperProtocolError("the helper did not start with hello");
              if (m.version !== HELPER_PROTOCOL_VERSION) return fail(`the helper speaks protocol ${m.version}, not ${HELPER_PROTOCOL_VERSION}`);
              greeted = true;
              settled = true;
              clearTimeout(timer);
              resolve({ version: m.version, platform: m.platform, encoders: m.encoders, features: m.features, ...(m.h264Unavailable !== undefined ? { h264Unavailable: m.h264Unavailable } : {}) });
            } else if (f.kind === KIND_VIDEO) {
              this.o.onVideo?.(parseVideoFrame(f.payload));
            } else {
              this.o.onMessage?.(parseHelperMessage(parseJson(f.payload)));
            }
          }
        } catch (err) {
          broken(err instanceof Error ? err.message : String(err));
        }
      });
      child.stdout?.on("error", () => undefined);
      child.stdin?.on("error", () => undefined);
      child.on("error", (err) => broken(`helper error: ${err.message}`));
      child.on("exit", (code, signal) => broken(`the helper exited (${signal ?? code})`));
      try {
        child.stdin?.write(encodeJson({ t: "hello", version: HELPER_PROTOCOL_VERSION }));
      } catch (err) {
        fail(`could not talk to the helper: ${String(err)}`);
      }
    });
  }

  /** The running helper misbehaved or died: kill it and restart within the limit, or give up. */
  private onBroken(run: Run, reason: string): void {
    run.dead = true;
    this.kill(run.child);
    if (this.run === run) this.run = undefined;
    if (this.stopping) return;
    void this.restart(reason);
  }

  private async restart(reason: string): Promise<void> {
    while (!this.stopping) {
      if (this.restarts >= this.maxRestarts) {
        this._state = "failed";
        this.o.onGiveUp?.("helper");
        return;
      }
      const n = ++this.restarts;
      this._state = "starting";
      try {
        const hello = await this.launch();
        if (this.stopping) return void (await this.stop());
        // It already misbehaved after its hello: the restart that this triggered owns the state.
        if (!this.run || this.run.dead) return;
        this._hello = hello;
        this._state = "ready";
        this.o.onRestart?.(n, reason);
        return;
      } catch {
        // A restart that cannot even greet uses up one of the same restarts.
      }
    }
  }
}

function parseJson(payload: Buffer): unknown {
  try {
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(payload));
  } catch {
    throw new HelperProtocolError("the message is not valid UTF-8 JSON");
  }
}

// ----------------------------------------------------------------- self check

export interface SelfCheckOptions {
  spawn?: SpawnFn;
  timeoutMs?: number;
  env?: NodeJS.ProcessEnv;
}

export type SelfCheckResult = { ok: true } | { ok: false; reason: string };

/**
 * `ta-helper job --selftest` must print `ok job` and exit 0 (it creates and closes a Job Object). Anything else, or
 * a missing helper, is a failure, and the agent then refuses the shell capability (design D3, fail closed).
 */
export function selfCheckJob(helperPath: string, opts: SelfCheckOptions = {}): Promise<SelfCheckResult> {
  return new Promise((resolve) => {
    const done = (r: SelfCheckResult) => resolve(r);
    try {
      assertAbsoluteHelperPath(helperPath);
    } catch (err) {
      return done({ ok: false, reason: (err as Error).message });
    }
    const spawnFn = opts.spawn ?? (nodeSpawn as SpawnFn);
    let child: ChildProcess;
    try {
      child = spawnFn(helperPath, ["job", "--selftest"], { stdio: ["ignore", "pipe", "ignore"], env: childEnv(opts.env ?? process.env), windowsHide: true, shell: false });
    } catch (err) {
      return done({ ok: false, reason: `could not start the helper: ${String(err)}` });
    }
    let out = "";
    let finished = false;
    const finish = (r: SelfCheckResult) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      done(r);
    };
    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        /* gone */
      }
      finish({ ok: false, reason: "the helper self-check timed out" });
    }, opts.timeoutMs ?? LIMITS.helperStartTimeoutMs);
    timer.unref();
    child.stdout?.on("data", (d: Buffer) => {
      if (out.length < 256) out += d.toString("utf8");
    });
    child.on("error", (err) => finish({ ok: false, reason: `could not run the helper: ${err.message}` }));
    child.on("close", (code) => {
      if (code === 0 && out.trim() === "ok job") finish({ ok: true });
      else finish({ ok: false, reason: `the helper self-check failed (exit ${code})` });
    });
  });
}
