import { describe, expect, it } from "vitest";
import {
  INPUT_KEY_CODES,
  InputEventSchema,
  LIMITS,
  SCREEN_HEADER_BYTES,
  SCREEN_MAX_CHUNKS,
  ScreenAssembler,
  decodeScreenChunk,
  encodeScreenChunk,
  inputToPixel,
  normalizeInput,
  seqNewer,
  splitScreenFrame,
  type ScreenChunkHeader,
} from "../src/index.js";

describe("input events", () => {
  const ok = (v: unknown) => normalizeInput(v).ok;

  it("accepts every event kind in range", () => {
    expect(ok({ kind: "mouse_move", x: 0, y: 65535 })).toBe(true);
    expect(ok({ kind: "mouse_button", button: 2, down: true, x: 10, y: 10 })).toBe(true);
    expect(ok({ kind: "wheel", dx: -1200, dy: 1200 })).toBe(true);
    expect(ok({ kind: "key", code: "KeyA", down: true })).toBe(true);
    expect(ok({ kind: "text", text: "hello" })).toBe(true);
    expect(ok({ kind: "special", key: "ctrl_alt_del" })).toBe(true);
  });

  it("refuses out-of-range and non-integer numbers", () => {
    expect(ok({ kind: "mouse_move", x: 65536, y: 0 })).toBe(false);
    expect(ok({ kind: "mouse_move", x: -1, y: 0 })).toBe(false);
    expect(ok({ kind: "mouse_move", x: 1.5, y: 0 })).toBe(false);
    expect(ok({ kind: "mouse_move", x: Number.NaN, y: 0 })).toBe(false);
    expect(ok({ kind: "mouse_button", button: 3, down: true, x: 0, y: 0 })).toBe(false);
    expect(ok({ kind: "wheel", dx: 1201, dy: 0 })).toBe(false);
    expect(ok({ kind: "wheel", dx: 0, dy: -1201 })).toBe(false);
  });

  it("refuses unknown kinds (touch was removed) and extra keys", () => {
    expect(ok({ kind: "touch", id: 1, phase: "start", x: 0, y: 0 })).toBe(false);
    expect(ok({ kind: "mouse_move", x: 0, y: 0, extra: 1 })).toBe(false);
    expect(ok({ kind: "special", key: "alt_f4" })).toBe(false);
    expect(ok(null)).toBe(false);
    expect(ok("nonsense")).toBe(false);
  });

  it("key codes must be in the allow-list and match the pattern", () => {
    for (const c of ["KeyZ", "Digit0", "F24", "ArrowUp", "Enter", "Numpad5", "NumpadEnter", "IntlBackslash", "ShiftLeft", "Space", "PageDown"]) {
      expect(INPUT_KEY_CODES, c).toContain(c);
      expect(ok({ kind: "key", code: c, down: false }), c).toBe(true);
    }
    // outside the pattern
    for (const c of ["", "Key A", "Key-A", "KeyA\n", "../x", "A".repeat(25)]) expect(ok({ kind: "key", code: c, down: true }), JSON.stringify(c)).toBe(false);
    // inside the pattern but not allowed
    for (const c of ["MetaLeft", "MetaRight", "OSLeft", "F25", "KeyAA", "Power", "Sleep", "AudioVolumeUp", "BrowserBack", "Lang1"]) {
      expect(ok({ kind: "key", code: c, down: true }), c).toBe(false);
    }
    expect(new Set(INPUT_KEY_CODES).size).toBe(INPUT_KEY_CODES.length);
    for (const c of INPUT_KEY_CODES) expect(c).toMatch(/^[A-Za-z0-9]{1,24}$/);
  });

  it("text: at most 64 characters, no control or bidi characters, NFC normalised", () => {
    expect(ok({ kind: "text", text: "a".repeat(64) })).toBe(true);
    expect(ok({ kind: "text", text: "a".repeat(65) })).toBe(false);
    expect(ok({ kind: "text", text: "" })).toBe(false);
    for (const bad of ["a\nb", "a\tb", "a\u0000b", "a\u001bb", "a\u007fb", "a\u0085b", "a\u009fb", "a b", "a‮b", "a​b", "a﻿b"]) {
      expect(ok({ kind: "text", text: bad }), JSON.stringify(bad)).toBe(false);
    }
    const r = normalizeInput({ kind: "text", text: "é" });
    expect(r.ok && r.value.kind === "text" && r.value.text).toBe("é");
    // Thai text and an emoji are fine
    expect(ok({ kind: "text", text: "สวัสดี 😀" })).toBe(true);
  });

  it("parses JSON text and refuses oversized or invalid JSON", () => {
    expect(ok(JSON.stringify({ kind: "key", code: "KeyA", down: true }))).toBe(true);
    expect(ok("{not json")).toBe(false);
    expect(ok(JSON.stringify({ kind: "text", text: "a" }) + " ".repeat(2000))).toBe(false);
    expect(InputEventSchema.safeParse({ kind: "wheel", dx: 0, dy: 0 }).success).toBe(true);
  });

  it("inputToPixel maps 0..65535 into 0..size-1", () => {
    expect(inputToPixel(0, 1920)).toBe(0);
    expect(inputToPixel(65535, 1920)).toBe(1919);
    expect(inputToPixel(32768, 1920)).toBe(960);
    expect(inputToPixel(65535, 1)).toBe(0);
    expect(inputToPixel(70000, 100)).toBe(99);
  });
});

const hdr = (o: Partial<ScreenChunkHeader> = {}): ScreenChunkHeader => ({
  keyframe: true, last: true, codec: "h264", display: 1, width: 1920, height: 1080, seq: 7, chunkIndex: 0, ts: 123456, ...o,
});

describe("screen chunk header", () => {
  it("is 20 bytes, big-endian, with the documented offsets", () => {
    expect(SCREEN_HEADER_BYTES).toBe(20);
    const b = encodeScreenChunk(hdr({ chunkIndex: 3, seq: 0x01020304, ts: 0x0a0b0c0d, last: false }), new Uint8Array([9, 8]));
    expect(b.length).toBe(22);
    expect([...b.subarray(0, 20)]).toEqual([
      0x54, 0x53, // magic "TS"
      1, // version
      0b01, // flags: keyframe, not last
      1, // codec h264
      1, // display
      0x07, 0x80, // width 1920
      0x04, 0x38, // height 1080
      1, 2, 3, 4, // seq
      0, 3, // chunk index
      0x0a, 0x0b, 0x0c, 0x0d, // ts
    ]);
    expect([...b.subarray(20)]).toEqual([9, 8]);
  });

  it("round-trips, including jpeg, flags and a payload that is a view into a bigger buffer", () => {
    const h = hdr({ codec: "jpeg", keyframe: false, last: true, seq: 0xffffffff, ts: 0xffffffff, display: 255 });
    const wire = encodeScreenChunk(h, new Uint8Array([1, 2, 3]));
    const padded = new Uint8Array(wire.length + 10);
    padded.set(wire, 5);
    const r = decodeScreenChunk(padded.subarray(5, 5 + wire.length));
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.chunk.header).toEqual(h);
      expect([...r.chunk.payload]).toEqual([1, 2, 3]);
    }
  });

  it("refuses a wrong magic, version, flags, codec and short messages", () => {
    const good = encodeScreenChunk(hdr(), new Uint8Array(1));
    const tweak = (i: number, v: number) => {
      const c = good.slice();
      c[i] = v;
      return decodeScreenChunk(c);
    };
    expect(tweak(0, 0x55).ok).toBe(false);
    expect(tweak(1, 0x00).ok).toBe(false);
    expect(tweak(2, 2).ok).toBe(false);
    expect(tweak(3, 0x04).ok).toBe(false);
    expect(tweak(4, 0).ok).toBe(false);
    expect(tweak(4, 3).ok).toBe(false);
    expect(decodeScreenChunk(good.subarray(0, 19)).ok).toBe(false);
    expect(decodeScreenChunk(new Uint8Array(0)).ok).toBe(false);
    expect(decodeScreenChunk(good).ok).toBe(true);
  });

  it("refuses a width or height of 0 or above 8192", () => {
    const base = encodeScreenChunk(hdr(), new Uint8Array(1));
    const set16 = (off: number, v: number) => {
      const c = base.slice();
      new DataView(c.buffer).setUint16(off, v);
      return decodeScreenChunk(c).ok;
    };
    expect(set16(6, 0)).toBe(false);
    expect(set16(8, 0)).toBe(false);
    expect(set16(6, 8193)).toBe(false);
    expect(set16(8, 65535)).toBe(false);
    expect(set16(6, 8192)).toBe(true);
    expect(() => encodeScreenChunk(hdr({ width: 0 }), new Uint8Array(1))).toThrow();
    expect(() => encodeScreenChunk(hdr({ height: 8193 }), new Uint8Array(1))).toThrow();
  });

  it("refuses a chunk index beyond ceil(screenMaxFrameBytes / screenChunkBytes)", () => {
    expect(SCREEN_MAX_CHUNKS).toBe(Math.ceil(LIMITS.screenMaxFrameBytes / LIMITS.screenChunkBytes));
    const base = encodeScreenChunk(hdr({ chunkIndex: SCREEN_MAX_CHUNKS - 1 }), new Uint8Array(1));
    expect(decodeScreenChunk(base).ok).toBe(true);
    const c = base.slice();
    new DataView(c.buffer).setUint16(14, SCREEN_MAX_CHUNKS);
    expect(decodeScreenChunk(c).ok).toBe(false);
    new DataView(c.buffer).setUint16(14, 65535);
    expect(decodeScreenChunk(c).ok).toBe(false);
    expect(() => encodeScreenChunk(hdr({ chunkIndex: SCREEN_MAX_CHUNKS }), new Uint8Array(1))).toThrow();
  });

  it("refuses a payload above screenChunkBytes", () => {
    expect(() => encodeScreenChunk(hdr(), new Uint8Array(LIMITS.screenChunkBytes + 1))).toThrow();
    const big = new Uint8Array(SCREEN_HEADER_BYTES + LIMITS.screenChunkBytes + 1);
    big.set(encodeScreenChunk(hdr(), new Uint8Array(0)));
    expect(decodeScreenChunk(big).ok).toBe(false);
    const exact = new Uint8Array(SCREEN_HEADER_BYTES + LIMITS.screenChunkBytes);
    exact.set(encodeScreenChunk(hdr(), new Uint8Array(0)));
    expect(decodeScreenChunk(exact).ok).toBe(true);
  });
});

const meta = (o: Partial<Omit<ScreenChunkHeader, "last" | "chunkIndex">> = {}) => ({
  keyframe: true, codec: "h264" as const, display: 0, width: 640, height: 480, seq: 1, ts: 0, ...o,
});
const bytesOf = (n: number, fill = 7) => new Uint8Array(n).fill(fill);

describe("splitScreenFrame", () => {
  it("splits into chunks of at most screenChunkBytes with the last flag on the final one only", () => {
    const frame = bytesOf(LIMITS.screenChunkBytes * 2 + 5);
    const chunks = splitScreenFrame(frame, meta());
    expect(chunks).toHaveLength(3);
    const dec = chunks.map((c) => decodeScreenChunk(c));
    expect(dec.every((d) => d.ok)).toBe(true);
    expect(dec.map((d) => (d.ok ? d.chunk.header.last : null))).toEqual([false, false, true]);
    expect(dec.map((d) => (d.ok ? d.chunk.header.chunkIndex : null))).toEqual([0, 1, 2]);
    expect(dec.map((d) => (d.ok ? d.chunk.payload.length : null))).toEqual([LIMITS.screenChunkBytes, LIMITS.screenChunkBytes, 5]);
  });

  it("a frame of exactly one chunk, and one of exactly screenMaxFrameBytes, both work; one byte more throws", () => {
    expect(splitScreenFrame(bytesOf(LIMITS.screenChunkBytes), meta())).toHaveLength(1);
    const max = splitScreenFrame(bytesOf(LIMITS.screenMaxFrameBytes), meta());
    expect(max).toHaveLength(SCREEN_MAX_CHUNKS);
    expect(() => splitScreenFrame(bytesOf(LIMITS.screenMaxFrameBytes + 1), meta())).toThrow();
    expect(() => splitScreenFrame(new Uint8Array(0), meta())).toThrow();
  });
});

describe("ScreenAssembler", () => {
  const data = (n: number) => Uint8Array.from({ length: n }, (_, i) => i % 251);

  it("reassembles a multi-chunk frame byte for byte", () => {
    const a = new ScreenAssembler();
    const frame = data(LIMITS.screenChunkBytes * 3 + 100);
    const chunks = splitScreenFrame(frame, meta({ seq: 5, ts: 99 }));
    let out;
    for (const c of chunks) out = a.push(c);
    expect(out?.frame).toBeDefined();
    expect(out?.frame?.data).toEqual(frame);
    expect(out?.frame).toMatchObject({ keyframe: true, codec: "h264", width: 640, height: 480, seq: 5, ts: 99, display: 0 });
    expect(out?.needKeyframe).toBe(false);
  });

  it("a newer sequence drops the unfinished frame and asks for a keyframe when a keyframe was lost", () => {
    const a = new ScreenAssembler();
    const first = splitScreenFrame(data(LIMITS.screenChunkBytes * 2), meta({ seq: 1 }));
    expect(a.push(first[0]!).frame).toBeUndefined();
    const next = splitScreenFrame(data(10), meta({ seq: 2, keyframe: false }));
    const r = a.push(next[0]!);
    expect(r.dropped).toBe("superseded");
    expect(r.needKeyframe).toBe(true);
    // the delta frame cannot be shown: wait for a keyframe
    expect(r.frame).toBeUndefined();
    const key = splitScreenFrame(data(10), meta({ seq: 3 }));
    const k = a.push(key[0]!);
    expect(k.frame?.seq).toBe(3);
    // after a keyframe, deltas flow again
    expect(a.push(splitScreenFrame(data(10), meta({ seq: 4, keyframe: false }))[0]!).frame?.seq).toBe(4);
  });

  it("a lost JPEG frame needs no keyframe", () => {
    const a = new ScreenAssembler();
    const j = (seq: number, n: number) => splitScreenFrame(data(n), meta({ codec: "jpeg", seq, keyframe: false }));
    const first = j(1, LIMITS.screenChunkBytes * 2);
    a.push(first[0]!);
    const r = a.push(j(2, 10)[0]!);
    expect(r.dropped).toBe("superseded");
    expect(r.needKeyframe).toBe(false);
    expect(r.frame?.seq).toBe(2);
  });

  it("ignores old sequences and duplicates", () => {
    const a = new ScreenAssembler();
    expect(a.push(splitScreenFrame(data(5), meta({ seq: 10 }))[0]!).frame?.seq).toBe(10);
    expect(a.push(splitScreenFrame(data(5), meta({ seq: 9 }))[0]!).dropped).toBe("stale");
    expect(a.push(splitScreenFrame(data(5), meta({ seq: 10 }))[0]!).dropped).toBe("stale");
    expect(a.push(splitScreenFrame(data(5), meta({ seq: 11 }))[0]!).frame?.seq).toBe(11);
  });

  it("handles the 32-bit sequence wrap", () => {
    expect(seqNewer(0, 0xffffffff)).toBe(true);
    expect(seqNewer(0xffffffff, 0)).toBe(false);
    expect(seqNewer(5, 5)).toBe(false);
    const a = new ScreenAssembler();
    expect(a.push(splitScreenFrame(data(5), meta({ seq: 0xffffffff }))[0]!).frame).toBeDefined();
    expect(a.push(splitScreenFrame(data(5), meta({ seq: 0 }))[0]!).frame?.seq).toBe(0);
  });

  it("a frame that starts at a later chunk (its start was lost) is dropped and a keyframe requested", () => {
    const a = new ScreenAssembler();
    const chunks = splitScreenFrame(data(LIMITS.screenChunkBytes * 2), meta({ seq: 1 }));
    const r = a.push(chunks[1]!);
    expect(r.dropped).toBe("out_of_order");
    expect(r.needKeyframe).toBe(true);
    expect(r.frame).toBeUndefined();
  });

  it("a skipped chunk drops the frame", () => {
    const a = new ScreenAssembler();
    const chunks = splitScreenFrame(data(LIMITS.screenChunkBytes * 3), meta({ seq: 1 }));
    a.push(chunks[0]!);
    const r = a.push(chunks[2]!);
    expect(r.dropped).toBe("out_of_order");
    expect(r.frame).toBeUndefined();
    // and nothing is half-assembled afterwards
    expect(a.push(splitScreenFrame(data(5), meta({ seq: 2 }))[0]!).frame?.seq).toBe(2);
  });

  it("chunks of one frame that disagree on size or codec are dropped", () => {
    const a = new ScreenAssembler();
    const one = splitScreenFrame(data(LIMITS.screenChunkBytes * 2), meta({ seq: 1 }));
    const two = splitScreenFrame(data(LIMITS.screenChunkBytes * 2), meta({ seq: 1, width: 800 }));
    a.push(one[0]!);
    const r = a.push(two[1]!);
    expect(r.dropped).toBe("inconsistent");
    expect(r.frame).toBeUndefined();
  });

  it("never lets a frame grow past screenMaxFrameBytes", () => {
    const a = new ScreenAssembler();
    // 69 chunks of full size would be 4.2 MB, above the 4 MiB cap
    let last;
    for (let i = 0; i < SCREEN_MAX_CHUNKS; i++) {
      const c = encodeScreenChunk(hdr({ seq: 1, chunkIndex: i, last: i === SCREEN_MAX_CHUNKS - 1 }), new Uint8Array(LIMITS.screenChunkBytes));
      last = a.push(c);
      if (last.dropped === "too_large") break;
    }
    expect(last?.dropped).toBe("too_large");
    expect(last?.frame).toBeUndefined();
  });

  it("malformed bytes are dropped without throwing and do not disturb a frame in progress", () => {
    const a = new ScreenAssembler();
    const chunks = splitScreenFrame(data(LIMITS.screenChunkBytes + 3), meta({ seq: 1 }));
    a.push(chunks[0]!);
    expect(a.push(new Uint8Array([1, 2, 3])).dropped).toBe("malformed");
    expect(a.push(chunks[1]!).frame).toBeDefined();
  });

  it("an H.264 delta frame before any keyframe is not shown", () => {
    const a = new ScreenAssembler();
    const r = a.push(splitScreenFrame(data(5), meta({ seq: 1, keyframe: false }))[0]!);
    expect(r.frame).toBeUndefined();
    expect(r.needKeyframe).toBe(true);
  });

  it("reset forgets everything", () => {
    const a = new ScreenAssembler();
    a.push(splitScreenFrame(data(5), meta({ seq: 50 }))[0]!);
    a.reset();
    expect(a.push(splitScreenFrame(data(5), meta({ seq: 1 }))[0]!).frame?.seq).toBe(1);
  });
});
