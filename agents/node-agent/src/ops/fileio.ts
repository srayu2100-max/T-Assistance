// Where file bytes are read and written. Attended: in this process (it is the person's own). Service mode: in a short-lived child that runs as the
// signed-in person (never SYSTEM/root), so every open, stat and write is made with that person's rights (review H1).
import type { PushOffer, PushResult, PullPrepared } from "./files.js";
import { PushWriter, preparePull, prepareDestination, readChunks } from "./files.js";

export interface PushSink {
  readonly offer: PushOffer & { name: string };
  readonly bytesReceived: number;
  write(chunk: Uint8Array): Promise<void>;
  finish(): Promise<PushResult>;
  abort(): Promise<void>;
}

export interface PullSource {
  prepared: PullPrepared;
  chunks(): AsyncIterable<Buffer>;
  close(): Promise<void>;
}

export interface PullRequestOptions {
  maxBytes: number;
  forbiddenDirs: string[];
}

export interface FileIo {
  /** `home` is the folder the files belong to; the destination is confined to it. */
  openPush(downloadDir: string | null, offer: PushOffer, maxBytes: number): Promise<PushSink>;
  openPull(requested: string, opts: PullRequestOptions): Promise<PullSource>;
}

export class LocalFileIo implements FileIo {
  constructor(
    private readonly home: string,
    private readonly platform: NodeJS.Platform,
    private readonly confine = false,
  ) {}

  async openPush(downloadDir: string | null, offer: PushOffer, maxBytes: number): Promise<PushSink> {
    const dest = await prepareDestination(this.home, downloadDir);
    return PushWriter.open(dest, offer, maxBytes, this.platform);
  }

  async openPull(requested: string, opts: PullRequestOptions): Promise<PullSource> {
    const prepared = await preparePull(requested, { home: this.home, maxBytes: opts.maxBytes, forbiddenDirs: opts.forbiddenDirs, ...(this.confine ? { confineTo: this.home } : {}) });
    return { prepared, chunks: () => readChunks(prepared), close: async () => undefined };
  }
}
