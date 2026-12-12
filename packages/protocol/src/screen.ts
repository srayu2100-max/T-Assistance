import { z } from "zod";
import type { InputEvent } from "./index.js";
import { LIMITS } from "./limits.js";

/**
 * Protocol 3, screen and input (docs/design/v2-complete.md sections 3.1, 3.2 and 3.4). Pure code: no I/O, no clock.
 * Part 1: the "input" channel (schema, key allow-list, normalizeInput).
 * Part 2: the binary "screen" channel (header encode and decode, splitting a frame, reassembly).
 */

// ---------------------------------------------------------------------------------------------------------------
// input channel
// ---------------------------------------------------------------------------------------------------------------

function buildKeyCodes(): readonly string[] {
  const codes: string[] = [];
  for (let c = 65; c <= 90; c++) codes.push("Key" + String.fromCharCode(c));
  for (let d = 0; d <= 9; d++) codes.push("Digit" + d, "Numpad" + d);
  for (let f = 1; f <= 24; f++) codes.push("F" + f);
  codes.push(
    // punctuation (US layout)
    "Backquote", "Minus", "Equal", "BracketLeft", "BracketRight", "Backslash", "Semicolon", "Quote", "Comma", "Period", "Slash",
    // editing and navigation
    "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "Home", "End", "PageUp", "PageDown", "Insert", "Delete",
    "Escape", "Tab", "Enter", "Backspace", "Space", "ContextMenu", "PrintScreen", "Pause",
    // modifiers and locks (no Meta: the Windows and Command keys are out of scope in v2, design D10)
    "ShiftLeft", "ShiftRight", "ControlLeft", "ControlRight", "AltLeft", "AltRight", "CapsLock", "NumLock", "ScrollLock",
    // numpad
    "NumpadAdd", "NumpadSubtract", "NumpadMultiply", "NumpadDivide", "NumpadDecimal", "NumpadEnter", "NumpadEqual",
    // international
    "IntlBackslash", "IntlRo", "IntlYen",
  );
  return Object.freeze(codes);
}

/** The allow-list of `KeyboardEvent.code` values the agent will inject (design 3.2). */
export const INPUT_KEY_CODES: readonly string[] = buildKeyCodes();
const KEY_CODE_SET: ReadonlySet<string> = new Set(INPUT_KEY_CODES);

// C0, DEL and C1 control characters. Line breaks count: "text" is for short typed text, Enter is a key.
// eslint-disable-next-line no-control-regex
const CONTROL_CHARS = /[\x00-\x1f\x7f-\x9f\u2028\u2029]/;
// Bidi and invisible formatting characters that could disguise typed text in the audit.
const BIDI_CHARS = /[\u061c\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/;

const coord = () => z.number().int().min(0).max(65535);

export const InputEventSchema: z.ZodType<InputEvent> = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("mouse_move"), x: coord(), y: coord() }),
  z.strictObject({
    kind: z.literal("mouse_button"),
    button: z.union([z.literal(0), z.literal(1), z.literal(2)]),
    down: z.boolean(),
    x: coord(),
    y: coord(),
  }),
  z.strictObject({
    kind: z.literal("wheel"),
    dx: z.number().int().min(-1200).max(1200),
    dy: z.number().int().min(-1200).max(1200),
  }),
  z.strictObject({
    kind: z.literal("key"),
    code: z
      .string()
      .regex(/^[A-Za-z0-9]{1,24}$/)
      .refine((c) => KEY_CODE_SET.has(c), { message: "key code not allowed" }),
    down: z.boolean(),
  }),
  z.strictObject({
    kind: z.literal("text"),
    text: z
      .string()
      .min(1)
      .max(LIMITS.inputTextChars)
      .refine((t) => !CONTROL_CHARS.test(t) && !BIDI_CHARS.test(t), { message: "control characters not allowed" }),
  }),
  z.strictObject({ kind: z.literal("special"), key: z.literal("ctrl_alt_del") }),
]) as unknown as z.ZodType<InputEvent>;

export type NormalizeResult = { ok: true; value: InputEvent } | { ok: false; error: string };

/** The largest input message in bytes: a 64-character text of 4-byte characters plus the JSON around it. */
const INPUT_MESSAGE_MAX_BYTES = 1024;

/**
 * Validates one message from the `input` channel. Accepts JSON text or an already parsed value. Text is put in
 * Unicode NFC first, and is refused when it is still too long afterwards. Never throws.
 */
export function normalizeInput(raw: unknown): NormalizeResult {
  let value: unknown = raw;
  if (typeof raw === "string") {
    if (raw.length > INPUT_MESSAGE_MAX_BYTES || new TextEncoder().encode(raw).length > INPUT_MESSAGE_MAX_BYTES) {
      return { ok: false, error: "message too large" };
    }
    try {
      value = JSON.parse(raw) as unknown;
    } catch {
      return { ok: false, error: "invalid JSON" };
    }
  }
  if (value && typeof value === "object" && (value as { kind?: unknown }).kind === "text") {
    const t = (value as { text?: unknown }).text;
    if (typeof t === "string") value = { ...(value as object), text: t.normalize("NFC") };
  }
  const r = InputEventSchema.safeParse(value);
  if (!r.success) {
    const issue = r.error.issues[0];
    const where = issue?.path.length ? issue.path.join(".") : "(root)";
    return { ok: false, error: `${where}: ${issue?.message ?? "invalid"}` };
  }
  return { ok: true, value: r.data };
}

/**
 * Maps a normalized coordinate (0..65535) to a pixel of a display `size` pixels wide or high: x * size / 65536.
 * Always inside 0..size-1.
 */
export function inputToPixel(v: number, size: number): number {
  const px = Math.floor((v * size) / 65536);
  return Math.min(Math.max(px, 0), Math.max(size - 1, 0));
}

// ---------------------------------------------------------------------------------------------------------------
// screen channel framing
// ---------------------------------------------------------------------------------------------------------------

export const SCREEN_MAGIC = 0x5453; // "TS"
export const SCREEN_VERSION = 1;
export const SCREEN_HEADER_BYTES = 20;
export const SCREEN_FLAG_KEYFRAME = 0x01;
export const SCREEN_FLAG_LAST = 0x02;
export const SCREEN_CODEC_H264 = 1;
export const SCREEN_CODEC_JPEG = 2;
/** The most chunks one frame can have: ceil(screenMaxFrameBytes / screenChunkBytes). */
export const SCREEN_MAX_CHUNKS = Math.ceil(LIMITS.screenMaxFrameBytes / LIMITS.screenChunkBytes);
const SCREEN_MAX_DIMENSION = 8192;
const U32 = 0x1_0000_0000;

export interface ScreenChunkHeader {
  keyframe: boolean;
  last: boolean;
  codec: "h264" | "jpeg";
  display: number;
  width: number;
  height: number;
  /** Frame sequence, unsigned 32 bit (wraps). */
  seq: number;
  chunkIndex: number;
  /** Capture timestamp in ms modulo 2^32. */
  ts: number;
}
export interface ScreenChunk {
  header: ScreenChunkHeader;
  payload: Uint8Array;
}
export type ScreenDecodeResult = { ok: true; chunk: ScreenChunk } | { ok: false; error: string };

function codecByte(c: "h264" | "jpeg"): number {
  return c === "h264" ? SCREEN_CODEC_H264 : SCREEN_CODEC_JPEG;
}

function checkDims(width: number, height: number): string | null {
  if (!Number.isInteger(width) || !Number.isInteger(height)) return "bad size";
  if (width < 1 || height < 1 || width > SCREEN_MAX_DIMENSION || height > SCREEN_MAX_DIMENSION) return "bad size";
  return null;
}

/** Builds one binary message: the 20-byte header (big-endian) and the payload. Throws on values the format cannot hold. */
export function encodeScreenChunk(header: ScreenChunkHeader, payload: Uint8Array): Uint8Array {
  const dimErr = checkDims(header.width, header.height);
  if (dimErr) throw new RangeError(dimErr);
  if (payload.length > LIMITS.screenChunkBytes) throw new RangeError("chunk too large");
  if (!Number.isInteger(header.chunkIndex) || header.chunkIndex < 0 || header.chunkIndex >= SCREEN_MAX_CHUNKS) {
    throw new RangeError("bad chunk index");
  }
  if (!Number.isInteger(header.display) || header.display < 0 || header.display > 63) throw new RangeError("bad display");
  if (!Number.isInteger(header.seq) || header.seq < 0 || header.seq >= U32) throw new RangeError("bad sequence");
  if (!Number.isInteger(header.ts) || header.ts < 0 || header.ts >= U32) throw new RangeError("bad timestamp");
  const out = new Uint8Array(SCREEN_HEADER_BYTES + payload.length);
  const v = new DataView(out.buffer);
  v.setUint16(0, SCREEN_MAGIC);
  v.setUint8(2, SCREEN_VERSION);
  v.setUint8(3, (header.keyframe ? SCREEN_FLAG_KEYFRAME : 0) | (header.last ? SCREEN_FLAG_LAST : 0));
  v.setUint8(4, codecByte(header.codec));
  v.setUint8(5, header.display);
  v.setUint16(6, header.width);
  v.setUint16(8, header.height);
  v.setUint32(10, header.seq);
  v.setUint16(14, header.chunkIndex);
  v.setUint32(16, header.ts);
  out.set(payload, SCREEN_HEADER_BYTES);
  return out;
}

/** Parses one binary message. Refuses anything the format does not allow (design 3.4). Never throws. */
export function decodeScreenChunk(bytes: Uint8Array): ScreenDecodeResult {
  if (bytes.length < SCREEN_HEADER_BYTES) return { ok: false, error: "short message" };
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (v.getUint16(0) !== SCREEN_MAGIC) return { ok: false, error: "bad magic" };
  if (v.getUint8(2) !== SCREEN_VERSION) return { ok: false, error: "bad version" };
  const flags = v.getUint8(3);
  if ((flags & ~(SCREEN_FLAG_KEYFRAME | SCREEN_FLAG_LAST)) !== 0) return { ok: false, error: "bad flags" };
  if (v.getUint8(5) > 63) return { ok: false, error: "bad display" };
  const codecN = v.getUint8(4);
  if (codecN !== SCREEN_CODEC_H264 && codecN !== SCREEN_CODEC_JPEG) return { ok: false, error: "bad codec" };
  const width = v.getUint16(6);
  const height = v.getUint16(8);
  const dimErr = checkDims(width, height);
  if (dimErr) return { ok: false, error: dimErr };
  const chunkIndex = v.getUint16(14);
  if (chunkIndex >= SCREEN_MAX_CHUNKS) return { ok: false, error: "bad chunk index" };
  const payload = bytes.subarray(SCREEN_HEADER_BYTES);
  if (payload.length > LIMITS.screenChunkBytes) return { ok: false, error: "chunk too large" };
  return {
    ok: true,
    chunk: {
      header: {
        keyframe: (flags & SCREEN_FLAG_KEYFRAME) !== 0,
        last: (flags & SCREEN_FLAG_LAST) !== 0,
        codec: codecN === SCREEN_CODEC_H264 ? "h264" : "jpeg",
        display: v.getUint8(5),
        width,
        height,
        seq: v.getUint32(10),
        chunkIndex,
        ts: v.getUint32(16),
      },
      payload,
    },
  };
}

/** Splits one encoded frame into binary messages of at most screenChunkBytes of payload each. Throws when the frame is empty or too large. */
export function splitScreenFrame(
  frame: Uint8Array,
  meta: Omit<ScreenChunkHeader, "last" | "chunkIndex">,
): Uint8Array[] {
  if (frame.length === 0) throw new RangeError("empty frame");
  if (frame.length > LIMITS.screenMaxFrameBytes) throw new RangeError("frame too large");
  const out: Uint8Array[] = [];
  const n = Math.ceil(frame.length / LIMITS.screenChunkBytes);
  for (let i = 0; i < n; i++) {
    const part = frame.subarray(i * LIMITS.screenChunkBytes, (i + 1) * LIMITS.screenChunkBytes);
    out.push(encodeScreenChunk({ ...meta, last: i === n - 1, chunkIndex: i }, part));
  }
  return out;
}

export interface ScreenFrame {
  keyframe: boolean;
  codec: "h264" | "jpeg";
  display: number;
  width: number;
  height: number;
  seq: number;
  ts: number;
  data: Uint8Array;
}
export interface ScreenPushResult {
  /** A completed frame, when this chunk was the last one of it. */
  frame?: ScreenFrame;
  /** The console should send `screen.keyframe`: a keyframe was lost or the stream is out of step. */
  needKeyframe: boolean;
  /** Why a chunk or an incomplete frame was dropped (for counters and tests); absent when nothing was dropped. */
  dropped?: "malformed" | "superseded" | "out_of_order" | "too_large" | "inconsistent" | "stale";
}

/** True when sequence a is newer than b, with 32-bit wrap-around. */
export function seqNewer(a: number, b: number): boolean {
  const d = (a - b + U32) % U32;
  return d !== 0 && d < U32 / 2;
}

/**
 * Reassembles frames from chunks on the reliable, ordered `screen` channel. It keeps one frame in progress:
 * - when a newer sequence starts, the unfinished frame is dropped, and a keyframe request follows if it was a keyframe;
 * - chunks must arrive as 0, 1, 2, ... of the same frame; anything else drops the frame;
 * - the total size can never exceed screenMaxFrameBytes (checked before copying);
 * - delta frames that follow a lost frame still decode in H.264 only from a keyframe, so after any drop of an H.264
 *   frame `needKeyframe` stays true until the next keyframe completes.
 */
export class ScreenAssembler {
  private cur: { header: ScreenChunkHeader; parts: Uint8Array[]; bytes: number; next: number } | null = null;
  private lastSeq: number | null = null;
  /** True until a keyframe (H.264) or any frame (JPEG) completes. */
  private waitingForKeyframe = true;

  /** True once `needKeyframe` was reported and until the keyframe arrives: the request is made once, not per frame. */
  private keyframeRequested = false;

  /**
   * Feeds one chunk. `needKeyframe` is true only on the transition into "waiting for a keyframe", so a console that
   * forwards every `true` sends one `screen.keyframe` per loss and not one per delta frame (30 a second). A console
   * that wants a retry should re-request on its own timer (at most once per 500 ms).
   */
  push(bytes: Uint8Array): ScreenPushResult {
    const r = this.pushInner(bytes);
    if (r.needKeyframe) {
      if (this.keyframeRequested) return { ...r, needKeyframe: false };
      this.keyframeRequested = true;
    }
    if (r.frame && !this.waitingForKeyframe) this.keyframeRequested = false;
    return r;
  }

  private pushInner(bytes: Uint8Array): ScreenPushResult {
    const d = decodeScreenChunk(bytes);
    if (!d.ok) return { needKeyframe: false, dropped: "malformed" };
    const { header, payload } = d.chunk;
    let dropped: ScreenPushResult["dropped"];
    let need = false;

    if (this.cur && header.seq !== this.cur.header.seq) {
      if (!seqNewer(header.seq, this.cur.header.seq)) return { needKeyframe: false, dropped: "stale" };
      // A newer frame began before the old one finished.
      if (this.cur.header.keyframe || this.cur.header.codec === "h264") {
        need = true;
        this.waitingForKeyframe = true;
      }
      this.cur = null;
      dropped = "superseded";
    } else if (!this.cur && this.lastSeq !== null && !seqNewer(header.seq, this.lastSeq)) {
      return { needKeyframe: false, dropped: "stale" };
    }

    if (!this.cur) {
      if (header.chunkIndex !== 0) {
        // The start of this frame never arrived.
        if (header.codec === "h264") this.waitingForKeyframe = true;
        return { needKeyframe: header.codec === "h264", dropped: "out_of_order" };
      }
      this.cur = { header, parts: [], bytes: 0, next: 0 };
    } else {
      const h0 = this.cur.header;
      if (
        header.chunkIndex !== this.cur.next ||
        header.codec !== h0.codec ||
        header.display !== h0.display ||
        header.width !== h0.width ||
        header.height !== h0.height ||
        header.keyframe !== h0.keyframe
      ) {
        const wasH264 = h0.codec === "h264";
        const expected = this.cur.next;
        this.cur = null;
        if (wasH264) this.waitingForKeyframe = true;
        return { needKeyframe: wasH264, dropped: header.chunkIndex !== expected ? "out_of_order" : "inconsistent" };
      }
    }

    const cur = this.cur;
    if (cur.bytes + payload.length > LIMITS.screenMaxFrameBytes) {
      const wasH264 = cur.header.codec === "h264";
      this.cur = null;
      if (wasH264) this.waitingForKeyframe = true;
      return { needKeyframe: wasH264, dropped: "too_large" };
    }
    cur.parts.push(payload);
    cur.bytes += payload.length;
    cur.next += 1;

    if (!header.last) return { needKeyframe: need, ...(dropped ? { dropped } : {}) };

    const data = new Uint8Array(cur.bytes);
    let off = 0;
    for (const p of cur.parts) {
      data.set(p, off);
      off += p.length;
    }
    this.cur = null;
    this.lastSeq = header.seq;
    const h = cur.header;
    // A delta frame cannot be shown after a loss; wait for a keyframe.
    if (this.waitingForKeyframe && h.codec === "h264" && !h.keyframe) {
      return { needKeyframe: true, dropped: dropped ?? "superseded" };
    }
    if (h.keyframe || h.codec === "jpeg") this.waitingForKeyframe = false;
    return {
      frame: {
        keyframe: h.keyframe,
        codec: h.codec,
        display: h.display,
        width: h.width,
        height: h.height,
        seq: h.seq,
        ts: h.ts,
        data,
      },
      needKeyframe: need,
      ...(dropped ? { dropped } : {}),
    };
  }

  /** Forget everything (for example after `screen.stop`). */
  reset(): void {
    this.cur = null;
    this.lastSeq = null;
    this.waitingForKeyframe = true;
    this.keyframeRequested = false;
  }
}
