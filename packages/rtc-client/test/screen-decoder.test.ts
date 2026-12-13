import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { splitScreenFrame } from "@t-assistance/protocol";
import { ScreenDecoder, h264CodecString, type DecodedImage, type FrameInfo, type VideoDecoderLike } from "../src/screen-decoder.js";

const FIX = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "agents", "node-agent", "test", "fixtures");
const H264 = readFileSync(join(FIX, "pattern.h264"));
const JPEG = readFileSync(join(FIX, "pattern.jpg"));

/** Access units at the delimiters (NAL type 9), like the fake helper cuts them. */
function accessUnits(buf: Uint8Array): Uint8Array[] {
  const starts: number[] = [];
  for (let i = 0; i + 4 < buf.length; i++) if (buf[i] === 0 && buf[i + 1] === 0 && buf[i + 2] === 0 && buf[i + 3] === 1 && ((buf[i + 4] as number) & 0x1f) === 9) starts.push(i);
  return starts.map((s, k) => buf.subarray(s, starts[k + 1] ?? buf.length));
}
const isKey = (au: Uint8Array) => {
  for (let i = 0; i + 4 < au.length; i++) if (au[i] === 0 && au[i + 1] === 0 && au[i + 2] === 1 && (((au[i + 3] as number) & 0x1f) === 5)) return true;
  for (let i = 0; i + 5 < au.length; i++) if (au[i] === 0 && au[i + 1] === 0 && au[i + 2] === 0 && au[i + 3] === 1 && (((au[i + 4] as number) & 0x1f) === 5)) return true;
  return false;
};
const AUS = accessUnits(H264);

/** Stands in for WebCodecs: checks what it is given and "decodes" it into a frame carrying the timestamp. */
class FakeVideoDecoder implements VideoDecoderLike {
  static instances: FakeVideoDecoder[] = [];
  state = "unconfigured";
  decodeQueueSize = 0;
  config?: Record<string, unknown>;
  chunks: Array<{ type: string; timestamp: number; data: Uint8Array }> = [];
  closedFrames = 0;
  constructor(private readonly init: { output(f: DecodedImage): void; error(e: unknown): void }) {
    FakeVideoDecoder.instances.push(this);
  }
  configure(config: Record<string, unknown>): void {
    this.config = config;
    this.state = "configured";
  }
  decode(chunk: unknown): void {
    const c = chunk as { type: string; timestamp: number; data: Uint8Array };
    this.chunks.push(c);
    const w = this.config?.codedWidth as number;
    const h = this.config?.codedHeight as number;
    this.init.output({ timestamp: c.timestamp, displayWidth: w, displayHeight: h, close: () => void this.closedFrames++ });
  }
  close(): void {
    this.state = "closed";
  }
  fail(e: unknown): void {
    this.init.error(e);
  }
}
class FakeChunk {
  constructor(init: { type: "key" | "delta"; timestamp: number; data: Uint8Array }) {
    Object.assign(this, init);
  }
}

function rig(extra: Partial<ConstructorParameters<typeof ScreenDecoder>[0]> = {}) {
  FakeVideoDecoder.instances = [];
  const frames: Array<{ img: DecodedImage; info: FrameInfo }> = [];
  const state = { keyframeRequests: 0 };
  const dec = new ScreenDecoder({
    onFrame: (img, info) => frames.push({ img, info }),
    requestKeyframe: () => void state.keyframeRequests++,
    deps: { VideoDecoder: FakeVideoDecoder as never, EncodedVideoChunk: FakeChunk as never },
    ...extra,
  });
  return { dec, frames, state };
}

function send(dec: ScreenDecoder, i: number, au: Uint8Array, opts: { skipChunk?: number } = {}): void {
  const chunks = splitScreenFrame(au, { keyframe: isKey(au), codec: "h264", display: 0, width: 64, height: 64, seq: i, ts: i * 50 });
  chunks.forEach((c, k) => {
    if (k !== opts.skipChunk) dec.push(c);
  });
}

describe("h264CodecString", () => {
  it("reads profile, constraints and level from the SPS of the fixture", () => {
    const s = h264CodecString(AUS[0] as Uint8Array);
    expect(s).toMatch(/^avc1\.42[0-9A-F]{2}1E$/);
    expect(h264CodecString(AUS[1] as Uint8Array)).toBeNull(); // a delta frame has no SPS
    expect(h264CodecString(new Uint8Array([1, 2, 3]))).toBeNull();
  });
});

describe("ScreenDecoder codecs", () => {
  it("lists what the browser can show, and probes H.264 support", async () => {
    expect(ScreenDecoder.supportedCodecs({})).toEqual([]);
    expect(ScreenDecoder.supportedCodecs({ createImageBitmap: async () => ({}), Blob })).toEqual(["jpeg"]);
    const deps = { VideoDecoder: FakeVideoDecoder as never, EncodedVideoChunk: FakeChunk as never, createImageBitmap: async () => ({}), Blob };
    expect(ScreenDecoder.supportedCodecs(deps)).toEqual(["h264", "jpeg"]);
    const no = Object.assign(class extends FakeVideoDecoder {}, { isConfigSupported: async () => ({ supported: false }) });
    expect(await ScreenDecoder.probeCodecs({ ...deps, VideoDecoder: no as never })).toEqual(["jpeg"]);
    const yes = Object.assign(class extends FakeVideoDecoder {}, { isConfigSupported: async () => ({ supported: true }) });
    expect(await ScreenDecoder.probeCodecs({ ...deps, VideoDecoder: yes as never })).toEqual(["h264", "jpeg"]);
  });
});

describe("ScreenDecoder H.264", () => {
  it("decodes the whole clip: bytes reach the decoder unchanged, keyframes are marked, pictures carry their metadata", () => {
    const { dec, frames, state } = rig();
    AUS.forEach((au, i) => send(dec, i, au));
    const d = FakeVideoDecoder.instances[0] as FakeVideoDecoder;
    expect(d.config).toMatchObject({ codedWidth: 64, codedHeight: 64, avc: { format: "annexb" }, optimizeForLatency: true });
    expect(String(d.config?.codec)).toMatch(/^avc1\./);
    expect(d.chunks.map((c) => c.type)).toEqual(AUS.map((au) => (isKey(au) ? "key" : "delta")));
    d.chunks.forEach((c, i) => expect(Buffer.from(c.data).equals(Buffer.from(AUS[i] as Uint8Array))).toBe(true));
    expect(frames).toHaveLength(AUS.length);
    expect(frames[3]?.info).toMatchObject({ seq: 3, ts: 150, width: 64, height: 64, codec: "h264", keyframe: false });
    expect(frames[0]?.info.keyframe).toBe(true);
    expect(frames[0]?.img.displayWidth).toBe(64);
    expect(state.keyframeRequests).toBe(0);
    expect(FakeVideoDecoder.instances).toHaveLength(1); // one decoder for the whole clip, not one per keyframe
  });

  it("a delta frame before any keyframe is dropped and a keyframe is requested", () => {
    const { dec, frames, state } = rig();
    send(dec, 1, AUS[1] as Uint8Array);
    expect(frames).toHaveLength(0);
    expect(state.keyframeRequests).toBeGreaterThanOrEqual(1);
    expect(FakeVideoDecoder.instances).toHaveLength(0);
  });

  it("a lost keyframe chunk requests one keyframe, drops deltas until the next keyframe, then recovers", () => {
    const big = Buffer.concat([AUS[0] as Uint8Array, Buffer.alloc(150_000)]); // 3 chunks; the first frame never completes
    const { dec, frames, state } = rig();
    send(dec, 0, big, { skipChunk: 1 });
    send(dec, 1, AUS[1] as Uint8Array); // supersedes the broken keyframe
    send(dec, 2, AUS[2] as Uint8Array);
    send(dec, 3, AUS[3] as Uint8Array);
    expect(frames).toHaveLength(0);
    expect(state.keyframeRequests).toBe(1);
    send(dec, 4, AUS[6] as Uint8Array); // the second keyframe of the clip
    send(dec, 5, AUS[7] as Uint8Array);
    expect(frames.map((f) => f.info.seq)).toEqual([4, 5]);
    expect(state.keyframeRequests).toBe(1);
  });

  it("a backed-up decoder drops delta frames and asks for a keyframe", () => {
    const { dec, frames, state } = rig();
    send(dec, 0, AUS[0] as Uint8Array);
    (FakeVideoDecoder.instances[0] as FakeVideoDecoder).decodeQueueSize = 50;
    send(dec, 1, AUS[1] as Uint8Array);
    expect(frames).toHaveLength(1);
    expect(state.keyframeRequests).toBe(1);
    expect(dec.stats.dropped).toBeGreaterThan(0);
  });

  it("a decoder error resets it, reports the error and asks for a keyframe", () => {
    const errors: unknown[] = [];
    const { dec, frames, state } = rig({ onError: (e) => errors.push(e) });
    send(dec, 0, AUS[0] as Uint8Array);
    (FakeVideoDecoder.instances[0] as FakeVideoDecoder).fail(new Error("boom"));
    expect(errors).toHaveLength(1);
    expect(state.keyframeRequests).toBe(1);
    send(dec, 1, AUS[1] as Uint8Array); // no keyframe yet: dropped
    send(dec, 2, AUS[6] as Uint8Array);
    expect(frames.map((f) => f.info.seq)).toEqual([0, 2]);
    expect(FakeVideoDecoder.instances).toHaveLength(2);
  });

  it("garbage and malformed chunks never throw and never produce a picture", () => {
    const { dec, frames } = rig();
    dec.push(new Uint8Array(0));
    dec.push(new Uint8Array(100).fill(7));
    dec.push(new Uint8Array(20));
    expect(frames).toHaveLength(0);
    expect(dec.stats.chunks).toBe(3);
  });

  it("close() stops output and closes the decoder", () => {
    const { dec, frames } = rig();
    send(dec, 0, AUS[0] as Uint8Array);
    dec.close();
    expect((FakeVideoDecoder.instances[0] as FakeVideoDecoder).state).toBe("closed");
    send(dec, 1, AUS[1] as Uint8Array);
    expect(frames).toHaveLength(1);
  });

  it("reconfigures when the picture size changes", () => {
    const { dec, frames } = rig();
    send(dec, 0, AUS[0] as Uint8Array);
    const chunks = splitScreenFrame(AUS[6] as Uint8Array, { keyframe: true, codec: "h264", display: 0, width: 128, height: 64, seq: 1, ts: 0 });
    for (const c of chunks) dec.push(c);
    expect(FakeVideoDecoder.instances).toHaveLength(2);
    expect(FakeVideoDecoder.instances[1]?.config).toMatchObject({ codedWidth: 128, codedHeight: 64 });
    expect(frames).toHaveLength(2);
  });
});

describe("ScreenDecoder JPEG", () => {
  const jpegChunks = (seq: number) => splitScreenFrame(JPEG, { keyframe: true, codec: "jpeg", display: 0, width: 64, height: 64, seq, ts: seq });

  it("hands each JPEG to createImageBitmap as image/jpeg and delivers the picture", async () => {
    const seen: Array<{ type: string; size: number }> = [];
    const frames: Array<{ img: DecodedImage; info: FrameInfo }> = [];
    const dec = new ScreenDecoder({
      onFrame: (img, info) => frames.push({ img, info }),
      requestKeyframe: () => undefined,
      deps: {
        Blob,
        createImageBitmap: async (b: Blob) => {
          seen.push({ type: b.type, size: b.size });
          return { width: 64, height: 64, close: () => undefined };
        },
      },
    });
    for (const c of jpegChunks(0)) dec.push(c);
    await new Promise((r) => setTimeout(r, 10));
    expect(seen).toEqual([{ type: "image/jpeg", size: JPEG.length }]);
    expect(frames).toHaveLength(1);
    expect(frames[0]?.img.width).toBe(64);
    expect(frames[0]?.info).toMatchObject({ codec: "jpeg", width: 64, height: 64, keyframe: true });
  });

  it("keeps only the newest frame while a decode is running", async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((r) => (release = r));
    const order: number[] = [];
    let n = 0;
    const dec = new ScreenDecoder({
      onFrame: (_i, info) => order.push(info.seq),
      requestKeyframe: () => undefined,
      deps: {
        Blob,
        createImageBitmap: async () => {
          if (n++ === 0) await gate;
          return { width: 64, height: 64, close: () => undefined };
        },
      },
    });
    for (let s = 0; s < 5; s++) for (const c of jpegChunks(s)) dec.push(c);
    release();
    await new Promise((r) => setTimeout(r, 20));
    expect(order).toEqual([0, 4]);
    expect(dec.stats.dropped).toBe(3);
  });

  it("a JPEG that cannot be decoded is dropped and reported, and the next one still shows", async () => {
    const errors: unknown[] = [];
    let n = 0;
    const frames: number[] = [];
    const dec = new ScreenDecoder({
      onFrame: (_i, info) => frames.push(info.seq),
      onError: (e) => errors.push(e),
      requestKeyframe: () => undefined,
      deps: {
        Blob,
        createImageBitmap: async () => {
          if (n++ === 0) throw new Error("bad jpeg");
          return { width: 64, height: 64 };
        },
      },
    });
    for (const c of jpegChunks(0)) dec.push(c);
    await new Promise((r) => setTimeout(r, 10));
    for (const c of jpegChunks(1)) dec.push(c);
    await new Promise((r) => setTimeout(r, 10));
    expect(errors).toHaveLength(1);
    expect(frames).toEqual([1]);
  });
});
