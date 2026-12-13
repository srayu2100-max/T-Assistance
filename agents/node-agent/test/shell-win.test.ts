import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import type { ChildProcess, SpawnOptions } from "node:child_process";
import { describe, expect, it } from "vitest";
import { AgentPolicy } from "../src/policy.js";
import { ShellRunner, quoteWindowsArg, type ShellExit } from "../src/ops/shell.js";
import type { SpawnFn } from "../src/helper.js";

const HELPER = "C:\\Program Files\\T-Assistance\\ta-helper.exe";
const SYSROOT = "C:\\Windows";

interface FakeChild extends EventEmitter {
  pid: number;
  stdout: PassThrough;
  stderr: PassThrough;
  kills: string[];
  kill(sig?: string): boolean;
}

function fakeChild(pid = 4242): FakeChild {
  const c = new EventEmitter() as FakeChild;
  c.pid = pid;
  c.stdout = new PassThrough();
  c.stderr = new PassThrough();
  c.kills = [];
  c.kill = (sig = "SIGTERM") => {
    c.kills.push(sig);
    return true;
  };
  return c;
}

interface Call {
  file: string;
  args: readonly string[];
  options: SpawnOptions;
  child: FakeChild;
}

function rig(selfCheck: "ok" | "fail" = "ok") {
  const calls: Call[] = [];
  const taskkills: string[][] = [];
  const spawn: SpawnFn = (file, args, options) => {
    const child = fakeChild();
    calls.push({ file, args, options, child });
    // `job --selftest` is the self-check; it answers like the real helper
    if (args[0] === "job" && args[1] === "--selftest") {
      queueMicrotask(() => {
        if (selfCheck === "ok") child.stdout.write("ok job\n");
        child.emit("close", selfCheck === "ok" ? 0 : 1);
      });
    }
    return child as unknown as ChildProcess;
  };
  const execFile = ((file: string, args: string[]) => {
    taskkills.push([file, ...args]);
  }) as never;
  const runner = new ShellRunner({ home: "C:\\Users\\u", platform: "win32", systemRoot: SYSROOT, helperPath: HELPER, spawn, execFile, killGraceMs: 50, stdioDrainMs: 20 });
  const shellCalls = () => calls.filter((c) => c.args[0] === "job" && c.args[1] === "--");
  return { runner, calls, shellCalls, taskkills };
}

function start(r: ShellRunner, command: string, shell: "cmd" | "powershell" = "cmd", id = "1") {
  const exits: ShellExit[] = [];
  const res = r.start({ participantId: "p", id, shell, command }, { onOutput: () => undefined, onExit: (x) => exits.push(x) });
  return { res, exits };
}

describe("ShellRunner on Windows (fake helper spawn)", () => {
  it("spawns ta-helper job -- cmd.exe /d /s /c with the exact arguments and verbatim quoting", async () => {
    const { runner, shellCalls } = rig();
    expect((await runner.selfCheck()).ok).toBe(true);
    const { res } = start(runner, 'echo "a b" & dir');
    expect(res.ok).toBe(true);
    const [call] = shellCalls();
    expect(call!.file).toBe(HELPER);
    expect(call!.args).toEqual(["job", "--", "C:\\Windows\\System32\\cmd.exe", "/d", "/s", "/c", '"chcp 65001>nul & echo "a b" & dir"']);
    expect(call!.options.windowsVerbatimArguments).toBe(true);
    expect(call!.options.shell).toBe(false);
    expect(call!.options.windowsHide).toBe(true);
    expect(call!.options.detached).toBe(false);
    expect(call!.options.argv0).toBe('"C:\\Program Files\\T-Assistance\\ta-helper.exe"');
  });

  it("H1: the real Windows command line (libuv, verbatim) parses back to job, --, the shell and the exact tail, with a helper path with spaces", async () => {
    for (const shell of ["cmd", "powershell"] as const) {
      const { runner, shellCalls } = rig();
      await runner.selfCheck();
      start(runner, 'echo "a b" & dir', shell);
      const c = shellCalls()[0]!;
      const line = libuvCommandLine(c.options.argv0 ?? c.file, c.args, c.options.windowsVerbatimArguments === true);
      const parsed = parseJobPort(line);
      expect(parsed.program).toBe(HELPER);
      expect(parsed.exe).toBe(shell === "cmd" ? "C:\\Windows\\System32\\cmd.exe" : "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe");
      expect(parsed.tail).toBe(" " + c.args.slice(3).join(" "));
    }
    // without argv0 the line would start with an unquoted space-containing path: the bug this test guards against
    const bad = libuvCommandLine(HELPER, ["job", "--"], true);
    expect(parseJobPort(bad).program).not.toBe(HELPER);
  });

  it("quotes powershell arguments itself (the helper copies them verbatim)", async () => {
    const { runner, shellCalls } = rig();
    await runner.selfCheck();
    start(runner, 'Get-Date -Format "yyyy"', "powershell");
    const [call] = shellCalls();
    expect(call!.args.slice(0, 3)).toEqual(["job", "--", "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe"]);
    expect(call!.args.slice(3, 7)).toEqual(["-NoLogo", "-NoProfile", "-NonInteractive", "-Command"]);
    expect(call!.args[7]).toBe('"[Console]::OutputEncoding=[Text.Encoding]::UTF8;Get-Date -Format \\"yyyy\\""');
    expect(call!.options.windowsVerbatimArguments).toBe(true);
  });

  it("never uses a shell outside System32 and never uses PATH for the helper", async () => {
    const { runner, shellCalls } = rig();
    await runner.selfCheck();
    start(runner, "dir");
    expect(shellCalls()[0]!.file).toBe(HELPER);
    expect(shellCalls()[0]!.args[2]).toMatch(/^C:\\Windows\\System32\\/);
  });

  it("a failed self-check removes the shell: hello.shells is empty and start answers helper_unavailable", async () => {
    const { runner, shellCalls } = rig("fail");
    expect(runner.availableShells()).toEqual([]); // not checked yet
    const r = await runner.selfCheck();
    expect(r.ok).toBe(false);
    expect(runner.availableShells()).toEqual([]);
    const { res } = start(runner, "dir");
    expect(res).toMatchObject({ ok: false, code: "helper_unavailable" });
    expect(shellCalls()).toHaveLength(0);
  });

  it("an unchecked helper is not usable either (fail closed), and so is a missing path", async () => {
    const { runner } = rig();
    expect(runner.availableShells()).toEqual([]);
    expect(start(runner, "dir").res).toMatchObject({ ok: false, code: "helper_unavailable" });
    const noPath = new ShellRunner({ home: "C:\\h", platform: "win32", systemRoot: SYSROOT });
    expect((await noPath.selfCheck()).ok).toBe(false);
    expect(noPath.availableShells()).toEqual([]);
  });

  it("a passing self-check lists cmd and powershell", async () => {
    const { runner } = rig();
    await runner.selfCheck();
    expect(runner.availableShells()).toEqual(["cmd", "powershell"]);
    expect(runner.defaultShell()).toBe("cmd");
  });

  it("cancel, revoke and end kill the helper process, then taskkill /T as the second step", async () => {
    const { runner, shellCalls, taskkills } = rig();
    await runner.selfCheck();
    // cancel
    start(runner, "ping -t 127.0.0.1", "cmd", "a");
    expect(runner.cancel("p", "a")).toBe(true);
    const a = shellCalls()[0]!.child;
    expect(a.kills).toContain("SIGTERM");
    expect(taskkills[0]).toEqual(["C:\\Windows\\System32\\taskkill.exe", "/PID", "4242", "/T", "/F"]);
    a.emit("close", null, "SIGTERM");
    // revoke
    start(runner, "ping -t 127.0.0.1", "cmd", "b");
    expect(runner.killForParticipant("p")).toBe(1);
    const b = shellCalls()[1]!.child;
    expect(b.kills).toContain("SIGTERM");
    b.emit("close", null, "SIGTERM");
    // end of session
    start(runner, "ping -t 127.0.0.1", "cmd", "c");
    expect(runner.killAll()).toBe(1);
    const c = shellCalls()[2]!.child;
    expect(c.kills).toContain("SIGTERM");
    // the grace timer escalates to SIGKILL
    await new Promise((r) => setTimeout(r, 120));
    expect(c.kills).toContain("SIGKILL");
    expect(taskkills.length).toBeGreaterThanOrEqual(3);
    c.emit("close", null, "SIGKILL");
  });

  it("keeps the exit code the helper returns (it exits with the child's code)", async () => {
    const { runner, shellCalls } = rig();
    await runner.selfCheck();
    const { exits } = start(runner, "exit 7");
    const child = shellCalls()[0]!.child;
    child.emit("exit", 7, null);
    child.emit("close", 7, null);
    expect(exits).toHaveLength(1);
    expect(exits[0]!.exitCode).toBe(7);
    expect(exits[0]!.cancelled).toBe(false);
  });
});

describe("helper failure is not a command failure (L3)", () => {
  it("exit 0x7A55 is reported as helperFailed with a stderr note; an ordinary exit 1 is not", async () => {
    const { runner, shellCalls } = rig();
    await runner.selfCheck();
    let err = "";
    const exits: ShellExit[] = [];
    runner.start({ participantId: "p", id: "x", shell: "cmd", command: "dir" }, { onOutput: (_s, d) => (err += d), onExit: (e) => exits.push(e) });
    const c = shellCalls()[0]!.child;
    c.emit("exit", 0x7a55, null);
    c.emit("close", 0x7a55, null);
    expect(exits[0]).toMatchObject({ exitCode: 0x7a55, helperFailed: true });
    expect(err).toMatch(/helper could not run/);
    const one = start(runner, "exit 1", "cmd", "y");
    const c2 = shellCalls()[1]!.child;
    c2.emit("exit", 1, null);
    c2.emit("close", 1, null);
    expect(one.exits[0]!.helperFailed).toBeUndefined();
  });
});

describe("quoteWindowsArg", () => {
  it("follows the CRT rules", () => {
    expect(quoteWindowsArg("plain")).toBe("plain");
    expect(quoteWindowsArg("")).toBe('""');
    expect(quoteWindowsArg("a b")).toBe('"a b"');
    expect(quoteWindowsArg('say "hi"')).toBe('"say \\"hi\\""');
    expect(quoteWindowsArg("C:\\dir with space\\")).toBe('"C:\\dir with space\\\\"');
    expect(quoteWindowsArg('a\\"b c')).toBe('"a\\\\\\"b c"');
  });
});

describe("a failed self-check removes shell from the effective capabilities", () => {
  it("AgentPolicy answers helper_unavailable and drops shell from effective()", () => {
    const p = new AgentPolicy(false);
    p.signalingConnected = true;
    p.setConsent("t", ["shell", "sysinfo"]);
    p.setCeiling("t", ["shell", "sysinfo"]);
    expect(p.effective("t")).toEqual(["sysinfo", "shell"]);
    p.setUnavailable(["shell"]);
    expect(p.effective("t")).toEqual(["sysinfo"]);
    expect(p.mayPerform("t", "shell")).toMatchObject({ ok: false, code: "helper_unavailable" });
    expect(p.mayPerform("t", "sysinfo")).toEqual({ ok: true });
    p.setUnavailable([]);
    expect(p.effective("t")).toContain("shell");
  });
});

/** What libuv makes of file + args: verbatim copies every word (argv0 included); otherwise each is CRT-quoted. */
function libuvCommandLine(argv0: string, args: readonly string[], verbatim: boolean): string {
  return (verbatim ? [argv0, ...args].join(" ") : [argv0, ...args].map(quoteWindowsArg).join(" "));
}

/** A JS port of the token rules of agents/helper/src/cmdline.rs (parse_job). */
function parseJobPort(raw: string): { program: string; exe: string; tail: string } {
  const take = (s: string): [string, string] => {
    if (s.startsWith('"')) {
      const i = s.indexOf('"', 1);
      return [s.slice(1, i), s.slice(i + 1)];
    }
    const m = s.search(/[ \t]/);
    return m < 0 ? [s, ""] : [s.slice(0, m), s.slice(m)];
  };
  const ws = (s: string) => s.replace(/^[ \t]+/, "");
  const [program, r1] = take(ws(raw));
  const [sub, r2] = take(ws(r1));
  const [dd, r3] = take(ws(r2));
  if (sub !== "job" || dd !== "--") return { program, exe: `<bad:${sub}>`, tail: "" };
  const [exe, tail] = take(ws(r3));
  return { program, exe, tail };
}
