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
import { appendFileSync } from "node:fs";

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
      out(json({ t: "hello", version: mode === "badversion" ? 99 : 1, platform: "linux", encoders: ["jpeg"], features: [] }));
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
    if (msg.t === "displays") out(json({ t: "displays", list: [{ id: 0, width: 800, height: 600 }] }));
    else if (msg.t === "capture.start") {
      out(json({ t: "capture.started", display: 0, width: 4, height: 2, fps: 1, codec: "jpeg" }));
      const header = Buffer.alloc(16);
      header[0] = 2; // jpeg
      header[1] = 1; // keyframe
      header.writeUInt16BE(0, 2);
      header.writeUInt16BE(4, 4);
      header.writeUInt16BE(2, 6);
      header.writeUInt32BE(7, 8);
      header.writeUInt32BE(123, 12);
      out(frame(2, Buffer.concat([header, Buffer.from([0xff, 0xd8, 0xff, 0xd9])])));
    } else out(json({ t: "presence", present: true, locked: false, idleS: 1, user: "tester" }));
  }
} else process.exit(2);
