import { execFile, spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { join, win32 } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { LIMITS, type ErrorCode, type ShellKind } from "@t-assistance/protocol";
import { selfCheckJob, type SelfCheckResult, type SpawnFn } from "../helper.js";

export interface ShellExit {
  exitCode: number | null;
  signal: string | null;
  timedOut: boolean;
  cancelled: boolean;
  truncated: boolean;
  /** Windows: ta-helper itself failed (it exited with HELPER_FAILURE_EXIT), the command did not run to its own end. */
  helperFailed?: boolean;
  durationMs: number;
  stdoutBytes: number;
  stderrBytes: number;
}

/** Exit code `ta-helper job` uses when the helper (not the command) failed; see agents/helper/src/job_win.rs. */
export const HELPER_FAILURE_EXIT = 0x7a55;

export interface ShellHandlers {
  onStarted?(): void;
  onOutput(stream: "stdout" | "stderr", data: string, seq: number): void;
  onExit(exit: ShellExit): void;
}

/**
 * Who a command runs as in service mode (design D4). Attended agents never set it (the agent itself is the signed-in user).
 * `user`: the signed-in person. Windows: `ta-helper runas-user` (their token, in a job); macOS: `uid`/`gid` of the console user.
 * `system`: SYSTEM or root, only when the `elevated` capability is effective.
 */
export interface ExecContext {
  runsAs: "user" | "system";
  uid?: number;
  gid?: number;
  home?: string;
  user?: string;
}

export interface ShellRequest {
  participantId: string;
  id: string;
  shell: ShellKind;
  command: string;
  timeoutMs?: number;
  exec?: ExecContext;
}

export interface ShellRunnerOptions {
  home: string;
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  systemRoot?: string;
  now?: () => number;
  killGraceMs?: number;
  /** After the shell exits, how long to wait for stdio to close before giving up on stragglers. */
  stdioDrainMs?: number;
  /**
   * Windows only: absolute path of `ta-helper.exe`. Every shell command then runs as `ta-helper job -- <shell> <args>`
   * (design D3). Without it, or when the self-check fails, no shell is available on Windows (fail closed).
   */
  helperPath?: string;
  /** Test hooks. */
  spawn?: SpawnFn;
  execFile?: typeof execFile;
}

/** The command line pieces for a Windows child, quoted the way the CRT parses them (for the helper's raw tail). */
export function quoteWindowsArg(arg: string): string {
  if (arg !== "" && !/[\s"]/.test(arg)) return arg;
  let out = '"';
  let backslashes = 0;
  for (const ch of arg) {
    if (ch === "\\") {
      backslashes++;
    } else if (ch === '"') {
      out += "\\".repeat(backslashes * 2 + 1) + '"';
      backslashes = 0;
    } else {
      out += "\\".repeat(backslashes) + ch;
      backslashes = 0;
    }
  }
  return out + "\\".repeat(backslashes * 2) + '"';
}

export type StartResult =
  | { ok: true; cancel(): void }
  | { ok: false; code: ErrorCode; message: string };

interface Running {
  participantId: string;
  id: string;
  kill(reason: "cancel" | "revoke"): void;
}

/** Environment for child processes: the agent's own, minus TASSIST_* and NODE_OPTIONS. */
export function childEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(env)) {
    if (k.startsWith("TASSIST_") || k === "NODE_OPTIONS") continue;
    out[k] = v;
  }
  return out;
}

/**
 * Runs commands in a fixed, absolute shell binary with an argument array
 * (never `shell: true`, never a PATH lookup). Commands are data: the only
 * place they appear is the single argument handed to the shell (design 6.5).
 */
export class ShellRunner {
  private readonly platform: NodeJS.Platform;
  private readonly systemRoot: string;
  private readonly now: () => number;
  private readonly grace: number;
  private readonly drainMs: number;
  private readonly running = new Set<Running>();
  private readonly starts = new Map<string, number[]>();
  private jobCheck: "unchecked" | "ok" | "failed" = "unchecked";
  private jobCheckReason = "";

  constructor(private readonly opts: ShellRunnerOptions) {
    this.platform = opts.platform ?? process.platform;
    this.systemRoot = opts.systemRoot ?? process.env.SystemRoot ?? "C:\\Windows";
    this.now = opts.now ?? Date.now;
    this.grace = opts.killGraceMs ?? LIMITS.shellKillGraceMs;
    this.drainMs = opts.stdioDrainMs ?? 2000;
  }

  /**
   * Windows: run `ta-helper job --selftest` once (at start). On any other OS there is nothing to check.
   * A failure removes the shell capability; there is no fallback to unjobbed execution (design D3).
   */
  async selfCheck(): Promise<SelfCheckResult> {
    if (this.platform !== "win32") return { ok: true };
    const r: SelfCheckResult = this.opts.helperPath
      ? await selfCheckJob(this.opts.helperPath, { spawn: this.opts.spawn, env: this.opts.env })
      : { ok: false, reason: "ta-helper is not configured" };
    this.jobCheck = r.ok ? "ok" : "failed";
    this.jobCheckReason = r.ok ? "" : r.reason;
    return r;
  }

  /** False on Windows until the job self-check has passed. */
  get shellUsable(): boolean {
    return this.platform !== "win32" || this.jobCheck === "ok";
  }
  get unusableReason(): string {
    return this.shellUsable ? "" : this.jobCheck === "unchecked" ? "the helper self-check has not run" : this.jobCheckReason;
  }

  /** Absolute path of a shell, or undefined if it is not available on this OS. */
  shellPath(kind: ShellKind): string | undefined {
    if (this.platform === "win32") {
      if (kind === "cmd") return win32.join(this.systemRoot, "System32", "cmd.exe");
      if (kind === "powershell") return win32.join(this.systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
      return undefined;
    }
    const p = kind === "sh" ? "/bin/sh" : kind === "bash" ? "/bin/bash" : kind === "zsh" ? "/bin/zsh" : undefined;
    return p && existsSync(p) ? p : undefined;
  }

  availableShells(): ShellKind[] {
    if (!this.shellUsable) return [];
    const all: ShellKind[] = this.platform === "win32" ? ["cmd", "powershell"] : ["sh", "bash", "zsh"];
    return all.filter((k) => this.shellPath(k) !== undefined);
  }

  defaultShell(): ShellKind {
    const avail = this.availableShells();
    if (this.platform === "win32") return avail.includes("cmd") ? "cmd" : (avail[0] ?? "cmd");
    return avail.includes("bash") ? "bash" : (avail[0] ?? "sh");
  }

  get runningCount(): number {
    return this.running.size;
  }

  private args(kind: ShellKind, command: string): { args: string[]; verbatim: boolean } {
    switch (kind) {
      case "cmd":
        // /s strips the outer quotes; chcp makes the output UTF-8.
        return { args: ["/d", "/s", "/c", `"chcp 65001>nul & ${command}"`], verbatim: true };
      case "powershell":
        return {
          args: ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", `[Console]::OutputEncoding=[Text.Encoding]::UTF8;${command}`],
          verbatim: false,
        };
      default:
        return { args: ["-c", command], verbatim: false };
    }
  }

  start(req: ShellRequest, h: ShellHandlers): StartResult {
    if (!req.command) return { ok: false, code: "bad_request", message: "Empty command" };
    if (Buffer.byteLength(req.command, "utf8") > LIMITS.commandBytes) {
      return { ok: false, code: "too_large", message: `Command is longer than ${LIMITS.commandBytes} bytes` };
    }
    if (!this.shellUsable) return { ok: false, code: "helper_unavailable", message: `Commands are unavailable on this computer: ${this.unusableReason}` };
    const shellFile = this.shellPath(req.shell);
    if (!shellFile) return { ok: false, code: "bad_request", message: `Shell ${req.shell} is not available on this computer` };
    const timeoutMs = Math.min(req.timeoutMs ?? LIMITS.shellDefaultTimeoutMs, LIMITS.shellMaxTimeoutMs);
    if (timeoutMs < 1) return { ok: false, code: "bad_request", message: "Invalid timeout" };

    let mine = 0;
    for (const r of this.running) if (r.participantId === req.participantId) mine++;
    if (mine >= LIMITS.shellPerParticipant || this.running.size >= LIMITS.shellPerAgent) {
      return { ok: false, code: "busy", message: "Too many commands are already running" };
    }
    const t = this.now();
    const recent = (this.starts.get(req.participantId) ?? []).filter((x) => t - x < 60_000);
    if (recent.length >= LIMITS.shellPerMinutePerParticipant) {
      this.starts.set(req.participantId, recent);
      return { ok: false, code: "rate_limited", message: "Too many commands in the last minute" };
    }
    recent.push(t);
    this.starts.set(req.participantId, recent);

    const shellArgs = this.args(req.shell, req.command);
    const posix = this.platform !== "win32";
    // Windows: `ta-helper job -- <shell> <args>`. The helper copies everything after the shell verbatim, so each
    // argument is quoted here (cmd's own /s quoting is already in the argument) and node must not quote again.
    let file = shellFile;
    let args = shellArgs.args;
    let verbatim = shellArgs.verbatim;
    const asUser = req.exec?.runsAs === "user";
    if (!posix) {
      file = this.opts.helperPath as string;
      args = [asUser ? "runas-user" : "job", "--", quoteWindowsArg(shellFile), ...(shellArgs.verbatim ? shellArgs.args : shellArgs.args.map(quoteWindowsArg))];
      verbatim = true;
    }
    const userEnv: NodeJS.ProcessEnv = {};
    if (posix && asUser && req.exec?.user) Object.assign(userEnv, { USER: req.exec.user, LOGNAME: req.exec.user, ...(req.exec.home ? { HOME: req.exec.home } : {}) });
    const spawnFn = this.opts.spawn ?? spawn;
    let child: ChildProcess;
    try {
      child = spawnFn(file, args, {
        cwd: asUser && req.exec?.home ? req.exec.home : this.opts.home,
        env: { ...childEnv(this.opts.env ?? process.env), ...userEnv },
        ...(posix && asUser && req.exec?.uid !== undefined ? { uid: req.exec.uid, ...(req.exec.gid !== undefined ? { gid: req.exec.gid } : {}) } : {}),
        stdio: ["ignore", "pipe", "pipe"],
        detached: posix,
        windowsHide: true,
        windowsVerbatimArguments: verbatim,
        // In verbatim mode libuv copies argv[0] unquoted too, so a helper under "C:\\Program Files\\..." must be quoted here.
        ...(posix ? {} : { argv0: quoteWindowsArg(file) }),
        shell: false,
      });
    } catch (err) {
      return { ok: false, code: "internal", message: `Could not start the shell: ${String(err)}` };
    }

    const started = this.now();
    let seq = 0;
    let emitted = 0;
    let truncated = false;
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let timedOut = false;
    let cancelled = false;
    let finished = false;
    let exitInfo: { code: number | null; signal: NodeJS.Signals | null } | undefined;
    let killTimer: NodeJS.Timeout | undefined;
    let drainTimer: NodeJS.Timeout | undefined;
    const decoders = { stdout: new StringDecoder("utf8"), stderr: new StringDecoder("utf8") };

    const emitText = (stream: "stdout" | "stderr", text: string) => {
      if (text) h.onOutput(stream, text, seq++);
    };
    const onData = (stream: "stdout" | "stderr") => (chunk: Buffer) => {
      const room = LIMITS.shellOutputCapBytes - emitted;
      if (room <= 0) {
        truncated = true; // keep draining so the child never blocks, but drop the bytes
        return;
      }
      let slice = chunk;
      if (chunk.length > room) {
        slice = chunk.subarray(0, room);
        truncated = true;
      }
      emitted += slice.length;
      if (stream === "stdout") stdoutBytes += slice.length;
      else stderrBytes += slice.length;
      for (let i = 0; i < slice.length; i += LIMITS.shellOutputMessageBytes) {
        emitText(stream, decoders[stream].write(slice.subarray(i, i + LIMITS.shellOutputMessageBytes)));
      }
    };
    child.stdout?.on("data", onData("stdout"));
    child.stderr?.on("data", onData("stderr"));

    const killTree = (sig: NodeJS.Signals) => {
      const pid = child.pid;
      if (pid === undefined) return;
      if (posix) {
        try {
          process.kill(-pid, sig);
        } catch {
          try {
            child.kill(sig);
          } catch {
            /* already gone */
          }
        }
      } else {
        // The helper owns the job: ending it closes the job and Windows kills the whole tree (design D3).
        // taskkill /T stays as a second step.
        try {
          child.kill(sig);
        } catch {
          /* already gone */
        }
        (this.opts.execFile ?? execFile)(win32.join(this.systemRoot, "System32", "taskkill.exe"), ["/PID", String(pid), "/T", "/F"], { windowsHide: true }, () => undefined);
      }
    };

    const terminate = () => {
      killTree("SIGTERM");
      if (!killTimer) {
        killTimer = setTimeout(() => killTree("SIGKILL"), this.grace);
        killTimer.unref();
      }
    };

    // The shell is gone, but background jobs it started (`sleep 300 &`) are still in its process group.
    // Kill the whole tree once, as soon as the shell has exited, so nothing outlives the command
    // (not after finish, not after revoke, not after the session ends). `setsid`-style escapes remain possible.
    let treeKilled = false;
    const reapTree = () => {
      if (treeKilled) return;
      treeKilled = true;
      killTree("SIGKILL");
    };

    const finish = () => {
      if (finished) return;
      finished = true;
      reapTree();
      clearTimeout(timeout);
      if (killTimer) clearTimeout(killTimer);
      if (drainTimer) clearTimeout(drainTimer);
      emitText("stdout", decoders.stdout.end());
      emitText("stderr", decoders.stderr.end());
      const helperFailed = !posix && exitInfo?.code === HELPER_FAILURE_EXIT;
      if (helperFailed) emitText("stderr", "The T-Assistance helper could not run this command.\n");
      this.running.delete(entry);
      h.onExit({
        exitCode: exitInfo?.code ?? null,
        signal: exitInfo?.signal ?? null,
        timedOut,
        cancelled,
        truncated,
        ...(helperFailed ? { helperFailed: true } : {}),
        durationMs: Math.max(0, this.now() - started),
        stdoutBytes,
        stderrBytes,
      });
    };

    const timeout = setTimeout(() => {
      timedOut = true;
      terminate();
    }, timeoutMs);
    timeout.unref();

    const entry: Running = {
      participantId: req.participantId,
      id: req.id,
      kill: (reason) => {
        if (finished) return;
        cancelled = true;
        void reason;
        terminate();
      },
    };
    this.running.add(entry);

    child.on("error", (err) => {
      emitText("stderr", `Could not run the command: ${err.message}\n`);
      finish();
    });
    child.on("exit", (code, signal) => {
      exitInfo = { code, signal };
      reapTree();
      // A background child can hold stdio open after the shell exits: do not wait forever.
      drainTimer = setTimeout(() => {
        child.stdout?.destroy();
        child.stderr?.destroy();
        finish();
      }, this.drainMs);
      drainTimer.unref();
    });
    child.on("close", (code, signal) => {
      exitInfo ??= { code, signal };
      finish();
    });

    h.onStarted?.();
    return { ok: true, cancel: () => entry.kill("cancel") };
  }

  /** Revocation or session end: kill that participant's commands (and their process trees). */
  killForParticipant(participantId: string): number {
    let n = 0;
    for (const r of [...this.running]) {
      if (r.participantId === participantId) {
        r.kill("revoke");
        n++;
      }
    }
    return n;
  }

  killAll(): number {
    let n = 0;
    for (const r of [...this.running]) {
      r.kill("revoke");
      n++;
    }
    return n;
  }

  cancel(participantId: string, id: string): boolean {
    for (const r of this.running) {
      if (r.participantId === participantId && r.id === id) {
        r.kill("cancel");
        return true;
      }
    }
    return false;
  }
}
