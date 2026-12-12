// A fake `ta-helper` for offline tests (design D1). It implements the stdio frame protocol (design 3.6) and, for
// `job --selftest`, the self-check. Behaviour is chosen with FAKE_HELPER_MODE; FAKE_HELPER_LOG, if set, is a file that
// receives one line per run and per message received.
//
//   normal         answers hello, displays, capture.start (+ one video frame), echoes everything else as presence
//   silent         never answers
//   badversion     answers hello with another protocol version
//   crash          answers hello, then exits with code 3 after the next message
//   crashstart     exits before answering
//   badschema      answers hello, then sends a message that fails the schema
//   badlength      answers hello, then sends a frame with an impossible length
//   badvideo       answers hello, then sends a video frame with an unknown codec
//   badjson        answers hello, then sends kind 1 with bytes that are not JSON
//   hugejson       answers hello, then declares a 70 KiB JSON frame
//   nomac          answers hello with the os_unsupported error (macOS below 13.3), then exits
//   noh264         like normal, but hello carries h264Unavailable (FAKE_HELPER_H264_WHY) and encoders are only jpeg
//   nobanner       like normal, but never confirms the banner (banner.shown)
//
// Screen (normal mode): banner.show -> banner.shown; capture.start needs the banner, answers capture.started (64x64,
// codec h264 when asked and FAKE_HELPER_CODEC is not "jpeg") and then loops the fixture frames (test/fixtures)
// every FAKE_HELPER_INTERVAL_MS (default 20) until capture.stop. Every input event is logged as "input <json>".
// FAKE_HELPER_CMD, if set, is a file; every line appended to it is sent to the agent verbatim (JSON frames), so a test
// can make the fake press a banner button or close the banner at a chosen moment. FAKE_HELPER_BIG makes each frame
// that many bytes, to fill the data channel.
import { appendFileSync, existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { isKeyAccessUnit, splitAccessUnits } from "./annexb.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const H264 = splitAccessUnits(readFileSync(join(here, "..", "fixtures", "pattern.h264")));
const JPEG = readFileSync(join(here, "..", "fixtures", "pattern.jpg"));

const mode = process.env.FAKE_HELPER_MODE ?? "normal";
const log = (line) => {
  if (process.env.FAKE_HELPER_LOG) appendFileSync(process.env.FAKE_HELPER_LOG, line + "\n");
};

function frame(kind, payload) {
  const head = Buffer.alloc(5);
  head.writeUInt32BE(payload.length + 1, 0);
  head[4] = kind;
  return Buffer.concat([head, payload]);
}
const json = (v) => frame(1, Buffer.from(JSON.stringify(v)));
const out = (buf) => process.stdout.write(buf);

if (process.argv[2] === "job") {
  const sub = process.argv[3];
  log(`job ${process.argv.slice(3).join(" ")}`);
  const st = process.env.FAKE_HELPER_SELFTEST ?? "ok";
  if (sub === "--selftest" && st === "ok") {
    process.stdout.write("ok job\n");
    process.exit(0);
  }
  if (sub === "--selftest" && st === "garbage") {
    process.stdout.write("something else\n");
    process.exit(0);
  }
  if (sub === "--selftest" && st === "hang") setInterval(() => {}, 1000);
  else process.exit(1);
} else if (process.argv[2] === "desk") {
  log("start");
  if (mode === "crashstart") process.exit(4);
  let buf = Buffer.alloc(0);
  let hellos = 0;
  let bannerUpdates = 0;
  process.stdin.on("end", () => {
    log("stdin-closed");
    process.exit(0);
  });
  process.stdin.on("data", (chunk) => {
    buf = Buffer.concat([buf, chunk]);
    while (buf.length >= 5) {
      const len = buf.readUInt32BE(0);
      if (buf.length < 4 + len) break;
      const kind = buf[4];
      const payload = buf.subarray(5, 4 + len);
      buf = buf.subarray(4 + len);
      if (kind !== 1) continue;
      const msg = JSON.parse(payload.toString("utf8"));
      log(`recv ${msg.t}`);
      handle(msg);
    }
  });
  function handle(msg) {
    if (mode === "silent") return;
    if (msg.t === "hello") {
      hellos++;
      if (mode === "nomac") {
        out(json({ t: "error", code: "os_unsupported", message: "T-Assistance needs macOS 13.3 or newer for screen sharing; this Mac has macOS 12.7.6. Update macOS to use it." }));
        setTimeout(() => process.exit(0), 20);
        return;
      }
      const noH264 = mode === "noh264";
      out(json({ t: "hello", version: mode === "badversion" ? 99 : 1, platform: "linux", encoders: noH264 ? ["jpeg"] : (process.env.FAKE_HELPER_ENCODERS ?? "h264,jpeg").split(","), features: [], ...(noH264 ? { h264Unavailable: process.env.FAKE_HELPER_H264_WHY ?? "no encoder" } : {}) }));
      // The bad output comes a moment after the hello, in its own chunk, so the handshake itself succeeds.
      setTimeout(() => {
        if (mode === "badschema") out(json({ t: "banner.button", name: "explode" }));
        if (mode === "badlength") out(Buffer.from([0xff, 0xff, 0xff, 0xff, 1]));
        if (mode === "badvideo") out(frame(2, Buffer.concat([Buffer.from([9, 0, 0, 0, 0, 1, 0, 1, 0, 0, 0, 1, 0, 0, 0, 1]), Buffer.from("x")])));
        if (mode === "badjson") out(frame(1, Buffer.from("not json")));
        if (mode === "hugejson") out(Buffer.from([0, 1, 0x10, 0x01, 1]));
      }, 40);
      return;
    }
    if (mode === "crash") process.exit(3);
    if (msg.t === "displays") out(json({ t: "displays", list: [{ id: 0, name: "Fake display", width: 64, height: 64, primary: true }] }));
    else if (msg.t === "banner.show") {
      // FAKE_HELPER_BANNER_DELAY_MS delays the confirmation of every banner update after the first one.
      // FAKE_HELPER_BANNER_DELAYS ("0,0,600,1000") gives the delay of the Nth update (1-based; missing = the rule above).
      const perUpdate = (process.env.FAKE_HELPER_BANNER_DELAYS ?? "").split(",").filter(Boolean);
      bannerUpdates++;
      const delay = perUpdate.length >= bannerUpdates ? Number(perUpdate[bannerUpdates - 1]) : bannerUp ? Number(process.env.FAKE_HELPER_BANNER_DELAY_MS ?? 0) : 0;
      bannerUp = true;
      log(`banner ${JSON.stringify(msg.lines)}`);
      if (mode !== "nobanner") setTimeout(() => out(json({ t: "banner.shown", ...(typeof msg.seq === "number" ? { seq: msg.seq } : {}) })), delay);
    } else if (msg.t === "banner.hide") {
      bannerUp = false;
      stopCapture("requested");
    } else if (msg.t === "capture.start") {
      if (!bannerUp || mode === "nobanner") return out(json({ t: "error", code: "banner_required", message: "no banner" }));
      const h264 = Array.isArray(msg.codecs) && msg.codecs.includes("h264") && process.env.FAKE_HELPER_CODEC !== "jpeg";
      out(json({ t: "capture.started", display: msg.display, width: 64, height: 64, fps: msg.fps, codec: h264 ? "h264" : "jpeg" }));
      startCapture(h264);
    } else if (msg.t === "capture.stop") stopCapture("requested");
    else if (msg.t === "capture.keyframe") wantKey = true;
    else if (msg.t === "capture.rate") log(`rate ${msg.fps}`);
    else if (msg.t === "input") log(`input ${JSON.stringify(msg.event)}`);
    else if (msg.t === "permission.check") {
      const st = process.env.FAKE_HELPER_PERM ?? "granted";
      out(json({ t: "permission", kind: "screen_recording", state: st }));
      out(json({ t: "permission", kind: "accessibility", state: st }));
    } else if (msg.t === "permission.request") out(json({ t: "permission", kind: msg.kind, state: "asking" }));
    else out(json({ t: "presence", present: true, locked: false, idleS: 1, user: "tester" }));
  }
  let bannerUp = false;
  let wantKey = false;
  let timer;
  function stopCapture(reason) {
    if (!timer) return;
    clearInterval(timer);
    timer = undefined;
    out(json({ t: "capture.stopped", reason }));
  }
  function startCapture(h264) {
    let n = 0;
    const big = Number(process.env.FAKE_HELPER_BIG ?? 0);
    timer = setInterval(() => {
      const aus = h264 ? H264 : [JPEG];
      let data = aus[n % aus.length];
      let key = h264 ? isKeyAccessUnit(data) : true;
      if (wantKey && h264) {
        // A requested keyframe: jump to the next IDR of the clip.
        while (!isKeyAccessUnit(aus[n % aus.length])) n++;
        data = aus[n % aus.length];
        key = true;
      }
      wantKey = false;
      if (big) data = Buffer.concat([data, Buffer.alloc(big)]);
      const header = Buffer.alloc(16);
      header[0] = h264 ? 1 : 2;
      header[1] = key ? 1 : 0;
      header.writeUInt16BE(Number(process.env.FAKE_HELPER_FRAME_DISPLAY ?? 0), 2);
      header.writeUInt16BE(64, 4);
      header.writeUInt16BE(64, 6);
      header.writeUInt32BE(n, 8);
      header.writeUInt32BE(n * 20, 12);
      out(frame(2, Buffer.concat([header, data])));
      n++;
    }, Number(process.env.FAKE_HELPER_INTERVAL_MS ?? 20));
  }
  // Test hook: lines appended to FAKE_HELPER_CMD are forwarded to the agent.
  if (process.env.FAKE_HELPER_CMD) {
    let seen = 0;
    setInterval(() => {
      const f = process.env.FAKE_HELPER_CMD;
      if (!existsSync(f) || statSync(f).size <= seen) return;
      const text = readFileSync(f, "utf8");
      const fresh = text.slice(seen);
      seen = text.length;
      for (const line of fresh.split("\n")) if (line.trim()) out(json(JSON.parse(line)));
    }, 10).unref();
  }
} else process.exit(2);
