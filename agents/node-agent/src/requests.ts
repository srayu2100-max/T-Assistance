import { randomUUID } from "node:crypto";
import {
  LIMITS,
  parseCtlRequest,
  parseJsonText,
  redactCommand,
  sanitizeForDisplay,
  sha256Hex,
  type Capability,
  type CtlEvent,
  type CtlRequest,
  type ErrorCode,
  type OpAuthorize,
  type OpResult,
  type ShellKind,
  type SystemInfo,
} from "@t-assistance/protocol";
import type { AgentConfig } from "./config.js";
import type { LocalLog } from "./locallog.js";
import { FileError, TransferLimiter, validateFileName, vetRequestedPath, type PullPrepared } from "./ops/files.js";
import { LocalFileIo, type FileIo, type PullSource, type PushSink } from "./ops/fileio.js";
import type { ScreenService } from "./ops/screen.js";
import type { ExecContext, ShellRunner } from "./ops/shell.js";
import type { Peer } from "./peer.js";
import type { AgentPolicy } from "./policy.js";
import type { RunAs } from "./service/runas.js";
import type { EmployeeUi } from "./ui/types.js";

type AgentCap = Capability;

export interface RequestHost {
  config: AgentConfig;
  home: string;
  log: LocalLog;
  ui: EmployeeUi;
  policy: AgentPolicy;
  shell: ShellRunner;
  screen: ScreenService;
  forbiddenDirs: string[];
  platform: NodeJS.Platform;
  transferIdleMs: number;
  collect(): Promise<SystemInfo>;
  /** Ask the server; resolves within opAuthorizeTimeoutMs. */
  opAuthorize(msg: Omit<OpAuthorize, "type">): Promise<{ ok: true } | { ok: false; code: ErrorCode }>;
  opResult(opId: string, outcome: OpResult["outcome"], detail?: OpResult["detail"]): void;
  nameOf(participantId: string): string;
  peerOf(participantId: string): Peer | undefined;
  /** Service mode only: who an operation runs as (the signed-in person, or SYSTEM/root for `elevated`) and whose home folder files may touch. */
  runas?: RunAs;
  /** Service mode only: file bytes are read and written by a child that runs as the signed-in person, never by the service itself (review H1). */
  userFileIo?: (exec: ExecContext) => FileIo;
  /** Service mode only: the console sent `device_verified` (design 4.5 step 3). */
  onDeviceVerified?(participantId: string): void;
}

interface PushState {
  kind: "push";
  pid: string;
  reqId: string;
  transferId: string;
  opId: string;
  writer: PushSink;
  release: () => void;
  channel?: RTCDataChannel;
  queue: Promise<void>;
  timer?: NodeJS.Timeout;
  done: boolean;
  fileName: string;
}
interface PullState {
  kind: "pull";
  pid: string;
  transferId: string;
  opId: string;
  release: () => void;
  channel?: RTCDataChannel;
  cancelled?: ErrorCode | "cancel";
  done: boolean;
}

function errMessage(code: ErrorCode): string {
  switch (code) {
    case "not_granted":
      return "The employee has not allowed this";
    case "sas_required":
      return "The security code has not been confirmed yet";
    case "not_authorized_by_server":
      return "Your role does not allow this";
    case "busy":
      return "Too many operations are running; try again shortly";
    case "rate_limited":
      return "Too many requests; slow down";
    case "too_large":
      return "Too large";
    case "unsafe_path":
      return "That name or location is not allowed";
    case "hash_mismatch":
      return "The file did not match its checksum";
    case "declined_by_employee":
      return "The employee declined";
    case "not_found":
      return "Not found";
    case "timeout":
      return "The operation timed out";
    default:
      return "The operation failed";
  }
}

const OUTPUT_PIECE_CHARS = 8000;

/** Handles the ctl protocol for all participants. Every operation passes the same gate (design 6.4 item 22). */
export class RequestHandler {
  private readonly limiter = new TransferLimiter();
  private readonly pushes = new Map<string, PushState>();
  private readonly pulls = new Map<string, PullState>();

  constructor(private readonly h: RequestHost) {}

  /**
   * Attended: this process is the person, so it does the I/O itself. Service mode: a child running as whoever is signed in does it (never SYSTEM or root,
   * and file operations have no `elevated` flag), confined to that person's home. Nobody signed in, or no way to run as them: undefined (refused).
   */
  private async fileIo(): Promise<FileIo | undefined> {
    if (!this.h.runas) return new LocalFileIo(this.h.home, this.h.platform);
    const r = await this.h.runas.resolve(false);
    if (!r.ok || !r.exec.home || !this.h.userFileIo) return undefined;
    return this.h.userFileIo(r.exec);
  }

  // ---------------------------------------------------------------- plumbing
  private send(pid: string, ev: CtlEvent): boolean {
    return this.h.peerOf(pid)?.sendCtl(JSON.stringify(ev)) ?? false;
  }
  private error(pid: string, code: ErrorCode, ctx: { id?: string; transferId?: string } = {}, message?: string): void {
    this.send(pid, { t: "error", ...ctx, code, message: message ?? errMessage(code) });
  }
  private note(text: string): void {
    this.h.ui.notify({ kind: "op", text: sanitizeForDisplay(text, 500) });
  }
  private gate(pid: string, cap: AgentCap) {
    return this.h.policy.mayPerform(pid, cap);
  }
  private denied(pid: string, cap: AgentCap, code: ErrorCode, ctx: { id?: string; transferId?: string }, detail: Record<string, string | number | boolean | null> = {}): void {
    this.h.log.append({ type: "op_refused", participantId: pid, outcome: "denied", detail: { capability: cap, code, ...detail } });
    this.error(pid, code, ctx);
  }

  // -------------------------------------------------------------- entry point
  /** `data` is whatever arrived on the participant's ctl channel. */
  handle(pid: string, data: unknown): void {
    if (typeof data !== "string") {
      this.error(pid, "bad_request", {}, "Control messages must be text");
      return;
    }
    const json = parseJsonText(data, LIMITS.ctlMessageBytes);
    const parsed = json.ok ? parseCtlRequest(json.value) : json;
    if (!parsed.ok) {
      this.error(pid, "bad_request", {}, "Unknown or invalid message");
      return;
    }
    void this.dispatch(pid, parsed.value).catch((err) => {
      this.h.log.append({ type: "internal_error", participantId: pid, outcome: "failure", detail: { error: String(err) } });
      this.error(pid, "internal", {});
    });
  }

  private async dispatch(pid: string, req: CtlRequest): Promise<void> {
    switch (req.t) {
      case "sysinfo.get":
        return this.sysinfo(pid, req.id);
      case "shell.exec":
        return this.shellExec(pid, req.id, req.shell, req.command, req.timeoutMs, req.elevated === true);
      case "device_verified":
        if (this.h.onDeviceVerified) this.h.onDeviceVerified(pid);
        else this.error(pid, "bad_request", {}, "This computer does not use a device key check");
        return;
      case "shell.cancel":
        this.h.shell.cancel(pid, req.id);
        return;
      case "file.push.offer":
        return this.pushOffer(pid, req);
      case "file.pull.request":
        return this.pullRequest(pid, req.id, req.path);
      case "file.cancel":
        this.cancelTransfer(pid, req.transferId);
        return;
      case "chat":
        return this.chatIn(pid, req.id, req.text);
      case "screen.displays":
        return this.h.screen.displays(pid, req.id);
      case "screen.start":
        return this.h.screen.start(pid, req);
      case "screen.stop":
        return this.h.screen.stop(pid, req.id);
      case "screen.keyframe":
        return this.h.screen.keyframe(pid);
      case "screen.quality":
        return this.h.screen.quality(pid, req);
      case "control.start":
        return this.h.screen.controlStart(pid, req.id);
      case "control.stop":
        return this.h.screen.controlStop(pid, req.id);
      default:
        // The other protocol 3 operations arrive with their own milestones.
        return this.error(pid, "not_implemented", { id: "id" in req ? (req as { id?: string }).id : undefined });
    }
  }

  // ------------------------------------------------------------------ sysinfo
  private async sysinfo(pid: string, id: string): Promise<void> {
    const g = this.gate(pid, "sysinfo");
    if (!g.ok) return this.denied(pid, "sysinfo", g.code, { id });
    const opId = randomUUID();
    const auth = await this.h.opAuthorize({ opId, participantId: pid, capability: "sysinfo", op: "sysinfo.get", summary: { op: "sysinfo.get" } });
    if (!auth.ok) return this.denied(pid, "sysinfo", auth.code, { id });
    const g2 = this.gate(pid, "sysinfo");
    if (!g2.ok) {
      this.h.opResult(opId, "failed", { errorCode: g2.code });
      return this.denied(pid, "sysinfo", g2.code, { id });
    }
    this.note(`${this.h.nameOf(pid)} reads this computer's system information`);
    try {
      const info = await this.h.collect();
      this.send(pid, { t: "sysinfo.result", id, info });
      this.h.opResult(opId, "completed", {});
      this.h.log.append({ type: "sysinfo_read", participantId: pid, outcome: "success" });
    } catch {
      this.h.opResult(opId, "failed", { errorCode: "internal" });
      this.error(pid, "internal", { id });
    }
  }

  // -------------------------------------------------------------------- shell
  private async shellExec(pid: string, id: string, shell: ShellKind, command: string, timeoutMs?: number, elevated = false): Promise<void> {
    const g = this.gate(pid, "shell");
    if (!g.ok) return this.denied(pid, "shell", g.code, { id });
    // Running as administrator is a capability of its own, never implied by `shell` (design D4); attended agents never have it.
    if (elevated) {
      const ge = this.gate(pid, "elevated");
      if (!ge.ok) return this.denied(pid, "shell", ge.code, { id }, { elevated: true });
    }
    const bytes = Buffer.byteLength(command, "utf8");
    if (bytes > LIMITS.commandBytes) return this.denied(pid, "shell", "too_large", { id });
    const redacted = redactCommand(command);
    const summary = { op: "shell.exec" as const, shell, commandRedacted: redacted, commandSha256: await sha256Hex(command), commandLength: bytes };
    const opId = randomUUID();
    const name = this.h.nameOf(pid);

    if (this.h.policy.askEach(pid)) {
      const ok = await this.h.ui.approveCommand({ participantName: name, shell, command: sanitizeForDisplay(command, LIMITS.commandBytes) });
      if (!ok) {
        // Recorded like a declined file pull: authorise, then report the employee's refusal.
        const a = await this.h.opAuthorize({ opId, participantId: pid, capability: "shell", op: "shell.exec", summary });
        if (a.ok) this.h.opResult(opId, "declined_by_employee", {});
        this.h.log.append({ type: "shell_declined", participantId: pid, outcome: "denied", detail: { commandRedacted: redacted, commandSha256: summary.commandSha256 } });
        return this.error(pid, "declined_by_employee", { id });
      }
      const g1 = this.gate(pid, "shell");
      if (!g1.ok) return this.denied(pid, "shell", g1.code, { id });
    }

    const auth = await this.h.opAuthorize({ opId, participantId: pid, capability: "shell", op: "shell.exec", summary, ...(elevated ? { elevated: true } : {}) });
    if (!auth.ok) return this.denied(pid, "shell", auth.code, { id }, { commandSha256: summary.commandSha256 });
    const g2 = this.gate(pid, "shell");
    const g2e = elevated ? this.gate(pid, "elevated") : g2;
    if (!g2.ok || !g2e.ok) {
      const bad = !g2.ok ? g2 : g2e;
      this.h.opResult(opId, "failed", { errorCode: bad.ok ? "internal" : bad.code });
      return this.denied(pid, "shell", bad.ok ? "internal" : bad.code, { id });
    }
    // Service mode: the command runs as the signed-in person unless `elevated` was asked for AND is effective (checked above, twice).
    let exec: ExecContext | undefined;
    if (this.h.runas) {
      const r = await this.h.runas.resolve(elevated);
      if (!r.ok) {
        this.h.opResult(opId, "failed", { errorCode: r.code });
        return this.error(pid, r.code, { id }, r.code === "nobody_present" ? "Nobody is signed in on this computer, so a command can only run as administrator" : undefined);
      }
      exec = r.exec;
    }

    this.note(`${name} runs a command (${shell}): ${command}`);
    const started = this.h.shell.start(
      { participantId: pid, id, shell, command, timeoutMs, ...(exec ? { exec } : {}) },
      {
        onStarted: () => {
          this.send(pid, { t: "shell.started", id });
        },
        onOutput: (stream, data, seq) => {
          // Pieces stay far below the 64 KiB ctl limit even when JSON-escaped.
          for (let i = 0, n = 0; i < data.length; n++) {
            let end = Math.min(i + OUTPUT_PIECE_CHARS, data.length);
            const last = data.charCodeAt(end - 1);
            if (end < data.length && last >= 0xd800 && last <= 0xdbff) end--;
            this.send(pid, { t: "shell.output", id, stream, data: data.slice(i, end), seq: seq * 1000 + n });
            i = end;
          }
        },
        onExit: (x) => {
          this.send(pid, { t: "shell.exit", id, exitCode: x.exitCode, signal: x.signal, timedOut: x.timedOut, truncated: x.truncated, durationMs: x.durationMs });
          const outcome = x.timedOut ? "timed_out" : x.cancelled ? "cancelled" : x.helperFailed ? "failed" : "completed";
          this.h.opResult(opId, outcome, {
            ...(x.helperFailed ? { errorCode: "helper_unavailable" } : {}),
            exitCode: x.exitCode,
            signal: x.signal,
            durationMs: x.durationMs,
            stdoutBytes: x.stdoutBytes,
            stderrBytes: x.stderrBytes,
            truncated: x.truncated,
          });
          this.h.log.append({
            type: "shell_finished",
            participantId: pid,
            outcome: outcome === "completed" ? "success" : "failure",
            detail: { outcome, ...(x.helperFailed ? { errorCode: "helper_unavailable" } : {}), exitCode: x.exitCode, durationMs: x.durationMs, stdoutBytes: x.stdoutBytes, stderrBytes: x.stderrBytes, truncated: x.truncated },
          });
        },
      },
    );
    if (!started.ok) {
      this.h.opResult(opId, "failed", { errorCode: started.code });
      this.error(pid, started.code, { id }, started.message);
      return;
    }
    this.h.log.append({ type: "shell_started", participantId: pid, outcome: "success", detail: { shell, commandRedacted: redacted, commandSha256: summary.commandSha256, commandLength: bytes } });
  }

  // --------------------------------------------------------------------- chat
  /** Chat that arrived before the security code was typed (review N2): kept out of sight, not shown or audited yet. */
  private readonly heldChat = new Map<string, Array<{ id: string; text: string }>>();

  /** The code was confirmed: show what was held. */
  async releaseChat(pid: string): Promise<void> {
    const held = this.heldChat.get(pid) ?? [];
    this.heldChat.delete(pid);
    for (const m of held) await this.chatIn(pid, m.id, m.text);
  }

  private async chatIn(pid: string, id: string, text: string): Promise<void> {
    const g = this.gate(pid, "chat");
    if (!g.ok) return this.denied(pid, "chat", g.code, { id });
    if (this.h.policy.sasRequired && !this.h.policy.sasOf(pid)) {
      // Whoever sits in the middle of an unconfirmed connection knows the code the employee is about to type,
      // and could use chat to ask for it. Hold the text until the code has been confirmed.
      const held = this.heldChat.get(pid) ?? [];
      if (held.length === 0) this.note(`${this.h.nameOf(pid)} sent a chat message. It stays hidden until you have typed the security code correctly.`);
      if (held.length < 20) held.push({ id, text });
      this.heldChat.set(pid, held);
      return;
    }
    const opId = randomUUID();
    const auth = await this.h.opAuthorize({ opId, participantId: pid, capability: "chat", op: "chat", summary: { op: "chat", direction: "to_endpoint", length: text.length } });
    if (!auth.ok) return this.denied(pid, "chat", auth.code, { id });
    this.h.ui.notify({ kind: "chat", from: this.h.nameOf(pid), text: sanitizeForDisplay(text, LIMITS.chatChars) });
    this.h.opResult(opId, "completed", {});
    this.h.log.append({ type: "chat_received", participantId: pid, outcome: "success", detail: { length: text.length } });
  }

  /** The employee typed `say ...`: send to every participant with chat, each message authorised and audited. */
  async say(text: string): Promise<number> {
    const clean = sanitizeForDisplay(text, LIMITS.chatChars);
    if (!clean.trim()) return 0;
    let sent = 0;
    for (const pid of this.h.policy.participants()) {
      if (!this.gate(pid, "chat").ok || !this.h.peerOf(pid)?.ctlOpen) continue;
      const opId = randomUUID();
      const auth = await this.h.opAuthorize({ opId, participantId: pid, capability: "chat", op: "chat", summary: { op: "chat", direction: "to_technician", length: clean.length } });
      if (!auth.ok) continue;
      if (this.send(pid, { t: "chat", id: randomUUID(), text: clean })) sent++;
      this.h.opResult(opId, "completed", {});
      this.h.log.append({ type: "chat_sent", participantId: pid, outcome: "success", detail: { length: clean.length } });
    }
    return sent;
  }

  // --------------------------------------------------------------- file push
  private async pushOffer(pid: string, req: Extract<CtlRequest, { t: "file.push.offer" }>): Promise<void> {
    const ctx = { id: req.id, transferId: req.transferId };
    const g = this.gate(pid, "files_push");
    if (!g.ok) return this.denied(pid, "files_push", g.code, ctx);
    if (req.size > this.h.config.maxFileBytes) return this.denied(pid, "files_push", "too_large", ctx, { size: req.size });
    if (this.pushes.has(req.transferId) || this.pulls.has(req.transferId)) return this.denied(pid, "files_push", "exists", ctx);
    const release = this.limiter.acquire(pid, "push");
    if (typeof release === "string") return this.denied(pid, "files_push", release, ctx);
    const opId = randomUUID();
    let authorised = false;
    const fail = (code: ErrorCode) => {
      release();
      if (authorised) this.h.opResult(opId, "failed", { errorCode: code });
      this.denied(pid, "files_push", code, ctx, { name: req.name });
    };
    try {
      const nameCheck = validateFileName(req.name);
      if (!nameCheck.ok) return fail("unsafe_path");
      const io = await this.fileIo();
      if (!io) return fail("nobody_present");
      const auth = await this.h.opAuthorize({ opId, participantId: pid, capability: "files_push", op: "file.push", summary: { op: "file.push", name: nameCheck.name, size: req.size, sha256: req.sha256 } });
      if (!auth.ok) return fail(auth.code);
      authorised = true;
      const g2 = this.gate(pid, "files_push");
      if (!g2.ok) return fail(g2.code);
      const writer = await io.openPush(this.h.config.downloadDir, { transferId: req.transferId, name: nameCheck.name, size: req.size, sha256: req.sha256 }, this.h.config.maxFileBytes);
      const st: PushState = { kind: "push", pid, reqId: req.id, transferId: req.transferId, opId, writer, release, queue: Promise.resolve(), done: false, fileName: nameCheck.name };
      this.pushes.set(req.transferId, st);
      this.armTimer(st);
      this.note(`${this.h.nameOf(pid)} is sending the file "${nameCheck.name}" (${req.size} bytes). It will be saved in Downloads/T-Assistance and never opened or run.`);
      this.send(pid, { t: "file.push.ready", id: req.id, transferId: req.transferId, chunkBytes: LIMITS.fileChunkBytes });
    } catch (err) {
      fail(err instanceof FileError ? err.code : "internal");
    }
  }

  private armTimer(st: PushState): void {
    if (st.timer) clearTimeout(st.timer);
    st.timer = setTimeout(() => void this.failPush(st, "timeout"), this.h.transferIdleMs);
    st.timer.unref();
  }

  /** A channel `file:<id>` arrived on this participant's connection. */
  onFileChannel(pid: string, channel: RTCDataChannel): void {
    const tid = channel.label.slice("file:".length);
    const st = this.pushes.get(tid);
    if (!st || st.pid !== pid || st.channel || st.done) {
      channel.close();
      return;
    }
    st.channel = channel;
    channel.onmessage = (e) => {
      const d = e.data as unknown;
      let chunk: Uint8Array | undefined;
      // Copy on arrival: the channel may reuse the delivered buffer while the chunk waits in a queue (review L3).
      if (d instanceof ArrayBuffer) chunk = new Uint8Array(d.slice(0));
      else if (ArrayBuffer.isView(d)) chunk = new Uint8Array(d.buffer, d.byteOffset, d.byteLength).slice();
      if (!chunk || chunk.length > LIMITS.fileChunkBytes * 4) {
        void this.failPush(st, "bad_request");
        return;
      }
      this.armTimer(st);
      st.queue = st.queue.then(() => this.pushChunk(st, chunk));
    };
    channel.onclose = () => {
      // closed early: the queue drains first so a complete file still finishes
      st.queue = st.queue.then(async () => {
        if (!st.done) await this.failPush(st, "session_ended");
      });
    };
    if (st.writer.offer.size === 0) st.queue = st.queue.then(() => this.pushChunk(st, new Uint8Array(0)));
  }

  private async pushChunk(st: PushState, chunk: Uint8Array): Promise<void> {
    if (st.done) return;
    // Revocation can arrive between chunks.
    const g = this.gate(st.pid, "files_push");
    if (!g.ok) return this.failPush(st, g.code);
    try {
      if (chunk.length > 0) await st.writer.write(chunk);
    } catch (err) {
      return this.failPush(st, err instanceof FileError ? err.code : "internal", true);
    }
    if (st.writer.bytesReceived !== st.writer.offer.size) return;
    try {
      const r = await st.writer.finish();
      st.done = true;
      this.cleanupPush(st);
      this.send(st.pid, { t: "file.push.done", transferId: st.transferId, savedAs: r.savedAs, sha256: r.sha256 });
      this.h.opResult(st.opId, "completed", { savedAs: r.savedAs, sha256: r.sha256, bytes: r.bytes });
      this.h.log.append({ type: "file_received", participantId: st.pid, outcome: "success", detail: { name: st.fileName, savedAs: r.savedAs, sha256: r.sha256, bytes: r.bytes } });
      this.note(`Received "${st.fileName}" from ${this.h.nameOf(st.pid)}; saved as "${r.savedAs}" in Downloads/T-Assistance (checksum verified).`);
    } catch (err) {
      await this.failPush(st, err instanceof FileError ? err.code : "internal", true);
    }
  }

  private cleanupPush(st: PushState): void {
    if (st.timer) clearTimeout(st.timer);
    st.release();
    this.pushes.delete(st.transferId);
    try {
      st.channel?.close();
    } catch {
      /* ignore */
    }
  }

  private async failPush(st: PushState, code: ErrorCode, alreadyAborted = false): Promise<void> {
    if (st.done) return;
    st.done = true;
    if (!alreadyAborted) await st.writer.abort();
    this.cleanupPush(st);
    this.h.opResult(st.opId, code === "session_ended" ? "cancelled" : "failed", { errorCode: code });
    this.h.log.append({ type: "file_receive_failed", participantId: st.pid, outcome: "failure", detail: { name: st.fileName, code } });
    this.error(st.pid, code, { id: st.reqId, transferId: st.transferId });
  }

  // --------------------------------------------------------------- file pull
  private async pullRequest(pid: string, id: string, path: string): Promise<void> {
    const g = this.gate(pid, "files_pull");
    if (!g.ok) return this.denied(pid, "files_pull", g.code, { id });
    const release = this.limiter.acquire(pid, "pull");
    if (typeof release === "string") return this.denied(pid, "files_pull", release, { id });
    const transferId = randomUUID();
    const opId = randomUUID();
    // One generic answer for every refusal before the employee has approved the exact file, so a technician
    // learns nothing about what exists, what is readable or how large it is without the employee saying yes.
    const generic = (why: string) => {
      release();
      // The real reason stays in the employee's local log; the technician gets the same words every time.
      this.h.log.append({ type: "op_refused", participantId: pid, outcome: "denied", detail: { capability: "files_pull", code: "unsafe_path", reason: why } });
      this.error(pid, "unsafe_path", { id }, "That file cannot be sent");
    };
    // 1. Text-only checks: no filesystem access at all (UNC, device and drive-relative paths stop here).
    let candidate: string;
    try {
      candidate = vetRequestedPath(path, this.h.platform);
    } catch {
      return generic("path_form");
    }
    // 2. The employee is asked about the path as requested, before anything is looked up.
    const askedFirst = await this.h.ui.approveFile({ participantName: this.h.nameOf(pid), path: sanitizeForDisplay(candidate, 1000) });
    const g1 = this.gate(pid, "files_pull");
    if (!g1.ok) {
      release();
      return this.denied(pid, "files_pull", g1.code, { id });
    }
    if (!askedFirst) {
      release();
      this.h.log.append({ type: "file_pull_declined", participantId: pid, outcome: "denied", detail: { stage: "request" } });
      return this.error(pid, "declined_by_employee", { id });
    }
    // 3. Only now resolve, vet and hash the file.
    let prepared: PullPrepared;
    let source: PullSource | undefined;
    try {
      const io = await this.fileIo();
      if (!io) return generic("nobody_signed_in");
      source = await io.openPull(candidate, { maxBytes: this.h.config.maxFileBytes, forbiddenDirs: this.h.forbiddenDirs });
      prepared = source.prepared;
    } catch (err) {
      return generic(err instanceof FileError ? err.code : "internal");
    }
    // 4. The employee sees the real path and size before anything is sent.
    const approved = await this.h.ui.approveFile({ participantName: this.h.nameOf(pid), path: sanitizeForDisplay(prepared.resolvedPath, 1000), size: prepared.size });
    const summary = { op: "file.pull" as const, path: prepared.resolvedPath, size: prepared.size, sha256: prepared.sha256 };
    const g2 = this.gate(pid, "files_pull");
    if (!g2.ok) {
      release();
      void source!.close();
      return this.denied(pid, "files_pull", g2.code, { id });
    }
    const auth = await this.h.opAuthorize({ opId, participantId: pid, capability: "files_pull", op: "file.pull", summary });
    if (!approved) {
      release();
      void source!.close();
      if (auth.ok) this.h.opResult(opId, "declined_by_employee", { bytes: 0 });
      this.h.log.append({ type: "file_pull_declined", participantId: pid, outcome: "denied", detail: { path: prepared.resolvedPath, size: prepared.size } });
      return this.error(pid, "declined_by_employee", { id });
    }
    if (!auth.ok) {
      release();
      void source!.close();
      return this.denied(pid, "files_pull", auth.code, { id });
    }
    const g3 = this.gate(pid, "files_pull");
    if (!g3.ok) {
      release();
      void source!.close();
      this.h.opResult(opId, "failed", { errorCode: g3.code });
      return this.denied(pid, "files_pull", g3.code, { id });
    }
    const st: PullState = { kind: "pull", pid, transferId, opId, release, done: false };
    this.pulls.set(transferId, st);
    const finish = (outcome: OpResult["outcome"], detail: OpResult["detail"], code?: ErrorCode) => {
      if (st.done) return;
      st.done = true;
      this.pulls.delete(transferId);
      release();
      void source!.close();
      this.h.opResult(opId, outcome, detail);
      this.h.log.append({ type: "file_sent", participantId: pid, outcome: outcome === "completed" ? "success" : "failure", detail: { path: prepared.resolvedPath, size: prepared.size, outcome } });
      if (code) this.error(pid, code, { id, transferId });
      const channel = st.channel;
      const close = () => {
        try {
          channel?.close();
        } catch {
          /* ignore */
        }
      };
      if (outcome === "completed" && channel) {
        // Closing right after the last send can discard data the browser has not read yet (found with a real
        // Chrome). The receiver closes the channel as soon as the file is complete; this is only the backstop.
        const t = setTimeout(close, 10_000);
        t.unref();
        channel.addEventListener("close", () => clearTimeout(t), { once: true });
      } else close();
    };
    try {
      this.note(`${this.h.nameOf(pid)} is receiving "${prepared.name}" (${prepared.size} bytes) from this computer`);
      this.send(pid, { t: "file.pull.offer", id, transferId, name: prepared.name, size: prepared.size, sha256: prepared.sha256 });
      const peer = this.h.peerOf(pid);
      const ch = peer?.createFileChannel(transferId);
      if (!ch) return finish("failed", { errorCode: "session_ended" });
      st.channel = ch;
      await this.waitOpen(ch, st);
      let sent = 0;
      for await (const chunk of source!.chunks()) {
        if (st.cancelled) break;
        const g4 = this.gate(pid, "files_pull");
        if (!g4.ok) {
          st.cancelled = g4.code;
          break;
        }
        await this.backpressure(ch, st);
        if (st.cancelled || ch.readyState !== "open") break;
        ch.send(Uint8Array.from(chunk));
        sent += chunk.length;
      }
      if (st.cancelled) {
        const c = st.cancelled;
        return finish("cancelled", { bytes: sent, errorCode: c === "cancel" ? undefined : c }, c === "cancel" ? undefined : c);
      }
      await this.backpressure(ch, st, 0);
      this.send(pid, { t: "file.pull.done", transferId });
      finish("completed", { bytes: sent, sha256: prepared.sha256 });
    } catch (err) {
      finish("failed", { errorCode: err instanceof FileError ? err.code : "internal" }, err instanceof FileError ? err.code : "internal");
    }
  }

  private waitOpen(ch: RTCDataChannel, st: PullState): Promise<void> {
    if (ch.readyState === "open") return Promise.resolve();
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new FileError("timeout", "channel did not open")), 15_000);
      t.unref();
      ch.onopen = () => (clearTimeout(t), resolve());
      ch.onclose = () => (clearTimeout(t), st.cancelled ? resolve() : reject(new FileError("session_ended", "channel closed")));
    });
  }

  private async backpressure(ch: RTCDataChannel, st: PullState, level = LIMITS.fileBufferHighWater): Promise<void> {
    const end = Date.now() + 60_000;
    while (ch.bufferedAmount > level && ch.readyState === "open" && !st.cancelled) {
      if (Date.now() > end) throw new FileError("timeout", "peer is not reading");
      await new Promise<void>((res) => {
        const t = setTimeout(res, 25);
        ch.addEventListener("bufferedamountlow", () => (clearTimeout(t), res()), { once: true });
      });
    }
  }

  // ---------------------------------------------------------- cancel / abort
  private cancelTransfer(pid: string, transferId: string): void {
    const p = this.pushes.get(transferId);
    if (p && p.pid === pid) {
      void this.failPush(p, "session_ended");
      return;
    }
    const q = this.pulls.get(transferId);
    if (q && q.pid === pid) q.cancelled = "cancel";
  }

  /**
   * Revocation, removal or session end: stop what the participant has running.
   * `caps` limits it to those capabilities; omitted means everything.
   */
  async abortFor(pid: string, caps?: readonly Capability[]): Promise<void> {
    const all = !caps;
    await this.h.screen.abortFor(pid, caps);
    if (all || caps.includes("chat")) this.heldChat.delete(pid);
    if (all || caps.includes("shell")) this.h.shell.killForParticipant(pid);
    for (const st of [...this.pushes.values()]) {
      if (st.pid === pid && (all || caps.includes("files_push"))) await this.failPush(st, "not_granted");
    }
    for (const st of [...this.pulls.values()]) {
      if (st.pid === pid && (all || caps.includes("files_pull"))) st.cancelled = "not_granted";
    }
  }

  async abortAll(): Promise<void> {
    await this.h.screen.abortAll();
    this.h.shell.killAll();
    for (const st of [...this.pushes.values()]) {
      st.done = true;
      await st.writer.abort();
      this.cleanupPush(st);
      this.h.opResult(st.opId, "cancelled", { errorCode: "session_ended" });
    }
    for (const st of [...this.pulls.values()]) st.cancelled = "session_ended";
  }

  get activeTransfers(): number {
    return this.pushes.size + this.pulls.size;
  }
}
