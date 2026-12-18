// File I/O for service mode, done as the signed-in person (review H1). The service itself is SYSTEM or root; it never opens a file for a technician.
// For every transfer it starts `agent file-worker` under the person's identity (Windows: ta-helper runas-user; macOS: launchctl asuser + sudo -u).
// The two sides talk in JSON lines over stdio. The worker applies the same checks as an attended agent (realpath, forbidden folders, regular
// files only, no overwrite) and, in addition, confines everything to the person's home folder.
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createInterface } from "node:readline";
import type { Readable, Writable } from "node:stream";
import type { ErrorCode } from "@t-assistance/protocol";
import { FileError, type PullPrepared, type PushOffer, type PushResult } from "../ops/files.js";
import { LocalFileIo, type FileIo, type PullRequestOptions, type PullSource, type PushSink } from "../ops/fileio.js";
import type { ExecContext } from "../ops/shell.js";
import type { SpawnFn } from "../helper.js";
import { asUserCommand } from "./runas.js";

// ---------------------------------------------------------------- worker side
type Req = { id: number; op: string; [k: string]: unknown };

export async function runFileWorker(input: Readable, output: Writable, platform: NodeJS.Platform = process.platform): Promise<void> {
  let io: LocalFileIo | undefined;
  let push: PushSink | undefined;
  let pull: PullSource | undefined;
  let iter: AsyncIterator<Buffer> | undefined;
  const reply = (o: object): void => void output.write(JSON.stringify(o) + "\n");
  const rl = createInterface({ input });
  let chain: Promise<void> = Promise.resolve();
  const handle = async (r: Req): Promise<void> => {
    try {
      switch (r.op) {
        case "init":
          io = new LocalFileIo(String(r.home), platform, true);
          return reply({ id: r.id, ok: true });
        case "push.open":
          push = await io!.openPush((r.downloadDir as string | null) ?? null, r.offer as PushOffer, Number(r.maxBytes));
          return reply({ id: r.id, ok: true });
        case "push.write":
          await push!.write(Buffer.from(String(r.data), "base64"));
          return reply({ id: r.id, ok: true });
        case "push.finish":
          return reply({ id: r.id, ok: true, result: await push!.finish() });
        case "push.abort":
          await push?.abort();
          return reply({ id: r.id, ok: true });
        case "pull.open": {
          pull = await io!.openPull(String(r.requested), r.opts as PullRequestOptions);
          iter = pull.chunks()[Symbol.asyncIterator]();
          return reply({ id: r.id, ok: true, prepared: pull.prepared });
        }
        case "pull.next": {
          const n = await iter!.next();
          return reply(n.done ? { id: r.id, ok: true, done: true } : { id: r.id, ok: true, data: n.value.toString("base64") });
        }
        case "pull.close":
          await iter?.return?.(undefined);
          await pull?.close();
          return reply({ id: r.id, ok: true });
        default:
          return reply({ id: r.id, ok: false, code: "bad_request" });
      }
    } catch (e) {
      reply({ id: r.id, ok: false, code: e instanceof FileError ? e.code : "internal" });
    }
  };
  rl.on("line", (line) => {
    let r: Req;
    try {
      r = JSON.parse(line) as Req;
    } catch {
      return;
    }
    chain = chain.then(() => handle(r));
  });
  await new Promise<void>((res) => rl.once("close", res));
  await chain;
  await push?.abort();
  await iter?.return?.(undefined);
}

// ---------------------------------------------------------------- service side
export interface WorkerCommand {
  file: string;
  args: string[];
  env?: NodeJS.ProcessEnv;
  uid?: number;
  gid?: number;
}

export interface WorkerFileIoOptions {
  exec: ExecContext;
  /** How to start the worker as the person. Default: `asUserCommand` around `node main file-worker`. */
  command: (exec: ExecContext) => WorkerCommand | null;
  spawn?: SpawnFn;
  /** A worker that does not answer in this long is killed (default 60 s). */
  replyTimeoutMs?: number;
}

/** One chunk is 16 KiB (22 KiB as base64); the longest reply is a few KiB more. */
export const MAX_REPLY_LINE = 256 * 1024;

class Channel {
  private next = 1;
  private readonly waiting = new Map<number, { resolve: (m: Record<string, unknown>) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }>();
  private dead: Error | null = null;
  constructor(
    private readonly child: ChildProcessWithoutNullStreams,
    private readonly timeoutMs: number,
  ) {
    // The worker is the person's own process and may be hostile (injected into): no unbounded line, and no reply that was not asked for.
    let buf = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      buf += chunk;
      for (let nl = buf.indexOf("\n"); nl >= 0; nl = buf.indexOf("\n")) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        this.onLine(line);
      }
      if (buf.length > MAX_REPLY_LINE) {
        buf = "";
        child.kill("SIGKILL");
        this.failAll(new FileError("internal", "file worker sent too much"));
      }
    });
    const fail = () => this.failAll(new FileError("internal", "file worker ended"));
    child.once("exit", fail);
    child.once("error", fail);
    child.stdin.on("error", () => undefined);
    child.stderr.resume();
  }
  private onLine(line: string): void {
    if (line.length > MAX_REPLY_LINE) {
      this.child.kill("SIGKILL");
      return this.failAll(new FileError("internal", "file worker sent too much"));
    }
    let m: Record<string, unknown>;
    try {
      m = JSON.parse(line) as Record<string, unknown>;
    } catch {
      return;
    }
    const w = this.waiting.get(Number(m.id));
    if (!w) return;
    this.waiting.delete(Number(m.id));
    clearTimeout(w.timer);
    if (m.ok === true) w.resolve(m);
    else w.reject(new FileError((typeof m.code === "string" ? m.code : "internal") as ErrorCode, "file worker refused"));
  }
  private failAll(e: Error): void {
    this.dead ??= e;
    for (const [, w] of this.waiting) (clearTimeout(w.timer), w.reject(e));
    this.waiting.clear();
  }
  call(op: string, body: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
    if (this.dead) return Promise.reject(this.dead);
    const id = this.next++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.child.kill("SIGKILL");
        this.failAll(new FileError("timeout", "file worker did not answer"));
      }, this.timeoutMs);
      timer.unref();
      this.waiting.set(id, { resolve, reject, timer });
      this.child.stdin.write(JSON.stringify({ id, op, ...body }) + "\n");
    });
  }
  close(): void {
    try {
      this.child.stdin.end();
    } catch {
      /* gone */
    }
    const t = setTimeout(() => this.child.kill("SIGKILL"), 2000);
    t.unref();
    this.child.once("exit", () => clearTimeout(t));
  }
}

export class WorkerFileIo implements FileIo {
  constructor(private readonly o: WorkerFileIoOptions) {}

  private async start(): Promise<Channel> {
    const cmd = this.o.command(this.o.exec);
    if (!cmd || !this.o.exec.home) throw new FileError("nobody_present", "No one to run as");
    const child = (this.o.spawn ?? (spawn as unknown as SpawnFn))(cmd.file, cmd.args, { stdio: ["pipe", "pipe", "pipe"], windowsHide: true, ...(cmd.env ? { env: cmd.env } : {}), ...(cmd.uid !== undefined ? { uid: cmd.uid } : {}), ...(cmd.gid !== undefined ? { gid: cmd.gid } : {}) }) as ChildProcessWithoutNullStreams;
    const ch = new Channel(child, this.o.replyTimeoutMs ?? 60_000);
    try {
      await ch.call("init", { home: this.o.exec.home });
    } catch (e) {
      ch.close();
      throw e;
    }
    return ch;
  }

  async openPush(downloadDir: string | null, offer: PushOffer, maxBytes: number): Promise<PushSink> {
    const ch = await this.start();
    try {
      await ch.call("push.open", { downloadDir, offer, maxBytes });
    } catch (e) {
      ch.close();
      throw e;
    }
    let received = 0;
    let ended = false;
    const end = () => {
      if (ended) return;
      ended = true;
      ch.close();
    };
    return {
      offer: { ...offer, name: offer.name },
      get bytesReceived() {
        return received;
      },
      write: async (chunk) => {
        try {
          await ch.call("push.write", { data: Buffer.from(chunk).toString("base64") });
          received += chunk.length;
        } catch (e) {
          end();
          throw e;
        }
      },
      finish: async (): Promise<PushResult> => {
        try {
          return (await ch.call("push.finish")).result as PushResult;
        } finally {
          end();
        }
      },
      abort: async () => {
        if (ended) return;
        await ch.call("push.abort").catch(() => undefined);
        end();
      },
    };
  }

  async openPull(requested: string, opts: PullRequestOptions): Promise<PullSource> {
    const ch = await this.start();
    let r: Record<string, unknown>;
    try {
      r = await ch.call("pull.open", { requested, opts });
    } catch (e) {
      ch.close();
      throw e;
    }
    return {
      prepared: r.prepared as PullPrepared,
      chunks: () => ({
        async *[Symbol.asyncIterator]() {
          let got = 0;
          const size = (r.prepared as PullPrepared).size;
          for (;;) {
            const n = await ch.call("pull.next");
            if (n.done === true) {
              if (got !== size) throw new FileError("hash_mismatch", "The file ended before its size");
              return;
            }
            const b = Buffer.from(String(n.data), "base64");
            got += b.length;
            if (got > size) {
              ch.close();
              throw new FileError("too_large", "The worker sent more than the file's size");
            }
            yield b;
          }
        },
      }),
      close: async () => {
        await ch.call("pull.close").catch(() => undefined);
        ch.close();
      },
    };
  }
}

/** Default way to start the worker: this same program, `file-worker` mode, as the person. */
export function defaultWorkerCommand(platform: NodeJS.Platform, helperPath: string): (exec: ExecContext) => WorkerCommand | null {
  return (exec) => {
    const inner = { file: process.execPath, args: [...process.execArgv, process.argv[1] ?? "", "file-worker"] };
    const c = asUserCommand(platform, helperPath, exec, inner);
    return c ? { file: c.file, args: c.args, ...(c.uid !== undefined ? { uid: c.uid } : {}), ...(c.gid !== undefined ? { gid: c.gid } : {}), env: { PATH: process.env.PATH ?? "", ...(exec.home ? { HOME: exec.home, USERPROFILE: exec.home } : {}) } } : null;
  };
}
