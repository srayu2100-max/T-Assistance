import { ScreenAssembler, type ScreenFrame } from "@t-assistance/protocol";

/**
 * Turns the bytes of the `screen` channel into pictures (design D2): reassembly (`ScreenAssembler`), then WebCodecs
 * `VideoDecoder` for H.264 access units (Annex B) or `createImageBitmap` for JPEG. The browser objects are passed in
 * (`deps`), so the same code runs in a page, in the technician app, and in tests with stand-ins.
 */

/** What the decoder hands to the canvas: a `VideoFrame` or an `ImageBitmap` (both have `close`). */
export interface DecodedImage {
  readonly width?: number;
  readonly height?: number;
  readonly displayWidth?: number;
  readonly displayHeight?: number;
  readonly timestamp?: number;
  close?(): void;
}

export interface FrameInfo {
  display: number;
  width: number;
  height: number;
  seq: number;
  ts: number;
  codec: "h264" | "jpeg";
  keyframe: boolean;
}

export interface VideoDecoderLike {
  readonly decodeQueueSize: number;
  readonly state: string;
  configure(config: Record<string, unknown>): void;
  decode(chunk: unknown): void;
  close(): void;
}
export interface VideoDecoderCtorLike {
  new (init: { output(frame: DecodedImage): void; error(e: unknown): void }): VideoDecoderLike;
  isConfigSupported?(config: Record<string, unknown>): Promise<{ supported?: boolean }>;
}

export interface ScreenDecoderDeps {
  VideoDecoder?: VideoDecoderCtorLike;
  EncodedVideoChunk?: new (init: { type: "key" | "delta"; timestamp: number; data: Uint8Array }) => unknown;
  createImageBitmap?: (blob: Blob) => Promise<DecodedImage>;
  Blob?: typeof Blob;
}

export interface ScreenDecoderOptions {
  /** Called for every picture to show. The receiver owns it and must call `close()` on it after drawing. */
  onFrame(image: DecodedImage, info: FrameInfo): void;
  /** Ask the agent for a keyframe (AgentClient.requestKeyframe debounces to one per 500 ms). */
  requestKeyframe(): void;
  deps?: ScreenDecoderDeps;
  onError?(e: unknown): void;
}

export interface DecoderStats {
  chunks: number;
  frames: number;
  decoded: number;
  dropped: number;
  keyframeRequests: number;
  resets: number;
}

/** Decoder queue length above which delta frames are dropped and a keyframe is requested. */
const MAX_DECODE_QUEUE = 8;

function globalDeps(): ScreenDecoderDeps {
  const g = globalThis as unknown as Record<string, unknown>;
  return {
    VideoDecoder: g.VideoDecoder as VideoDecoderCtorLike | undefined,
    EncodedVideoChunk: g.EncodedVideoChunk as ScreenDecoderDeps["EncodedVideoChunk"],
    createImageBitmap: g.createImageBitmap as ScreenDecoderDeps["createImageBitmap"],
    Blob: g.Blob as typeof Blob | undefined,
  };
}

/** The WebCodecs codec string ("avc1.42E01E") from the first SPS of an Annex B access unit, or null. */
export function h264CodecString(annexB: Uint8Array): string | null {
  for (let i = 0; i + 4 < annexB.length; i++) {
    if (annexB[i] === 0 && annexB[i + 1] === 0 && (annexB[i + 2] === 1 || (annexB[i + 2] === 0 && annexB[i + 3] === 1))) {
      const h = i + (annexB[i + 2] === 1 ? 3 : 4);
      if (((annexB[h] ?? 0) & 0x1f) === 7 && h + 3 < annexB.length) {
        const hex = (n: number) => n.toString(16).toUpperCase().padStart(2, "0");
        return `avc1.${hex(annexB[h + 1] as number)}${hex(annexB[h + 2] as number)}${hex(annexB[h + 3] as number)}`;
      }
    }
  }
  return null;
}

export class ScreenDecoder {
  private readonly deps: ScreenDecoderDeps;
  private readonly asm = new ScreenAssembler();
  private decoder?: VideoDecoderLike;
  private configured: { codec: string; width: number; height: number } | null = null;
  private readonly metas = new Map<number, FrameInfo>();
  private jpegBusy = false;
  private jpegLatest?: ScreenFrame;
  private closed = false;
  readonly stats: DecoderStats = { chunks: 0, frames: 0, decoded: 0, dropped: 0, keyframeRequests: 0, resets: 0 };

  constructor(private readonly o: ScreenDecoderOptions) {
    this.deps = o.deps ?? globalDeps();
  }

  /** The codecs this browser can show, best first: what to put in `screen.start`. */
  static supportedCodecs(deps: ScreenDecoderDeps = globalDeps()): Array<"h264" | "jpeg"> {
    const out: Array<"h264" | "jpeg"> = [];
    if (deps.VideoDecoder && deps.EncodedVideoChunk) out.push("h264");
    if (deps.createImageBitmap && deps.Blob) out.push("jpeg");
    return out;
  }

  /** Like supportedCodecs, but asks the browser whether it really decodes Constrained Baseline H.264. */
  static async probeCodecs(deps: ScreenDecoderDeps = globalDeps()): Promise<Array<"h264" | "jpeg">> {
    const list = ScreenDecoder.supportedCodecs(deps);
    if (list.includes("h264") && deps.VideoDecoder?.isConfigSupported) {
      try {
        const r = await deps.VideoDecoder.isConfigSupported({ codec: "avc1.42E01E", avc: { format: "annexb" } });
        if (!r.supported) return list.filter((c) => c !== "h264");
      } catch {
        return list.filter((c) => c !== "h264");
      }
    }
    return list;
  }

  /** One binary message from the channel. Never throws. */
  push(bytes: Uint8Array): void {
    if (this.closed) return;
    this.stats.chunks++;
    let r;
    try {
      r = this.asm.push(bytes);
    } catch {
      this.stats.dropped++;
      return;
    }
    if (r.dropped) this.stats.dropped++;
    if (r.needKeyframe) this.askKeyframe();
    if (r.frame) {
      this.stats.frames++;
      this.show(r.frame);
    }
  }

  private askKeyframe(): void {
    this.stats.keyframeRequests++;
    try {
      this.o.requestKeyframe();
    } catch {
      /* the channel is gone; the session end handles it */
    }
  }

  private info(f: ScreenFrame): FrameInfo {
    return { display: f.display, width: f.width, height: f.height, seq: f.seq, ts: f.ts, codec: f.codec, keyframe: f.keyframe };
  }

  private show(f: ScreenFrame): void {
    if (f.codec === "jpeg") this.showJpeg(f);
    else this.showH264(f);
  }

  // ----------------------------------------------------------------- jpeg
  private showJpeg(f: ScreenFrame): void {
    const { createImageBitmap, Blob: B } = this.deps;
    if (!createImageBitmap || !B) {
      this.o.onError?.(new Error("this browser cannot show JPEG frames"));
      return;
    }
    // One decode at a time; while it runs only the newest waiting frame is kept.
    if (this.jpegBusy) {
      if (this.jpegLatest) this.stats.dropped++;
      this.jpegLatest = f;
      return;
    }
    this.jpegBusy = true;
    void (async () => {
      let next: ScreenFrame | undefined = f;
      while (next && !this.closed) {
        const cur: ScreenFrame = next;
        this.jpegLatest = undefined;
        try {
          const img = await createImageBitmap(new B([cur.data as BlobPart], { type: "image/jpeg" }));
          if (this.closed) img.close?.();
          else {
            this.stats.decoded++;
            this.o.onFrame(img, this.info(cur));
          }
        } catch (e) {
          this.stats.dropped++;
          this.o.onError?.(e);
        }
        next = this.jpegLatest;
      }
      this.jpegBusy = false;
    })();
  }

  // ----------------------------------------------------------------- h264
  private showH264(f: ScreenFrame): void {
    const { VideoDecoder: VD, EncodedVideoChunk: EVC } = this.deps;
    if (!VD || !EVC) {
      this.o.onError?.(new Error("this browser cannot decode H.264 (WebCodecs)"));
      return;
    }
    if (f.keyframe) {
      const codec = h264CodecString(f.data);
      if (!codec) {
        this.stats.dropped++;
        this.askKeyframe();
        return;
      }
      const c = this.configured;
      if (!this.decoder || this.decoder.state === "closed" || !c || c.codec !== codec || c.width !== f.width || c.height !== f.height) {
        // Replacing the decoder keeps the assembler: this keyframe has just completed and its deltas follow.
        this.dropDecoder();
        try {
          this.decoder = new VD({
            output: (img) => this.onDecoded(img),
            error: (e) => {
              this.o.onError?.(e);
              this.reset(true);
            },
          });
          this.decoder.configure({ codec, codedWidth: f.width, codedHeight: f.height, optimizeForLatency: true, avc: { format: "annexb" } });
          this.configured = { codec, width: f.width, height: f.height };
        } catch (e) {
          this.o.onError?.(e);
          this.reset(true);
          return;
        }
      }
    } else if (!this.decoder || !this.configured) {
      // A delta frame with no keyframe before it cannot be shown.
      this.stats.dropped++;
      this.askKeyframe();
      return;
    }
    const dec = this.decoder as VideoDecoderLike;
    if (!f.keyframe && dec.decodeQueueSize > MAX_DECODE_QUEUE) {
      this.stats.dropped++;
      this.askKeyframe();
      return;
    }
    const meta = this.info(f);
    this.metas.set(f.seq, meta);
    if (this.metas.size > 64) this.metas.delete(this.metas.keys().next().value as number);
    try {
      dec.decode(new EVC({ type: f.keyframe ? "key" : "delta", timestamp: f.seq, data: f.data }));
    } catch (e) {
      this.o.onError?.(e);
      this.reset(true);
    }
  }

  private onDecoded(img: DecodedImage): void {
    if (this.closed) return void img.close?.();
    const seq = img.timestamp ?? -1;
    const meta = this.metas.get(seq);
    this.metas.delete(seq);
    this.stats.decoded++;
    this.o.onFrame(img, meta ?? { display: 0, width: img.displayWidth ?? img.width ?? 0, height: img.displayHeight ?? img.height ?? 0, seq, ts: 0, codec: "h264", keyframe: false });
  }

  private dropDecoder(): void {
    try {
      if (this.decoder && this.decoder.state !== "closed") this.decoder.close();
    } catch {
      /* already closed */
    }
    this.decoder = undefined;
    this.configured = null;
    this.metas.clear();
  }

  private reset(ask: boolean): void {
    this.stats.resets++;
    this.dropDecoder();
    this.asm.reset();
    if (ask) this.askKeyframe();
  }

  /** Stops decoding and frees the decoder (after `screen.stopped` or when the tab closes). */
  close(): void {
    this.closed = true;
    this.reset(false);
  }
}
