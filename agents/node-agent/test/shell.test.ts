import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { LIMITS } from "@t-assistance/protocol";
import { ShellRunner, childEnv, type ShellExit } from "../src/ops/shell.js";

let home: string;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "ta-shell-"));
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

function run(r: ShellRunner, pid: string, id: string, command: string, timeoutMs?: number) {
  let out = "";
  let err = "";
  const done = new Promise<ShellExit>((resolve) => {
    const s = r.start(
      { participantId: pid, id, shell: "sh", command, timeoutMs },
      {
        onOutput: (stream, data) => {
          if (stream === "stdout") out += data;
          else err += data;
        },
        onExit: resolve,
      },
    );
    if (!s.ok) throw new Error("start failed: " + s.code);
  });
  return { done, out: () => out, err: () => err };
}

// A killed process that nobody reaps (no init in some containers) stays a zombie: count it as dead.
const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    return !/^\d+ \(.*\) [ZX]/.test(stat);
  } catch {
    return true;
  }
};

describe.skipIf(process.platform === "win32")("ShellRunner", () => {
  it("runs a command and returns exit 0", async () => {
    const r = new ShellRunner({ home });
    const x = run(r, "p", "1", "echo hello");
    const exit = await x.done;
    expect(exit.exitCode).toBe(0);
    expect(x.out()).toBe("hello\n");
  });

  it("propagates non-zero exit codes and stderr", async () => {
    const r = new ShellRunner({ home });
    const x = run(r, "p", "1", "echo bad >&2; exit 3");
    const exit = await x.done;
    expect(exit.exitCode).toBe(3);
    expect(x.err()).toBe("bad\n");
  });

  it("runs in the home directory", async () => {
    const r = new ShellRunner({ home });
    const x = run(r, "p", "1", "pwd -P");
    await x.done;
    expect(x.out().trim().endsWith(home.split("/").pop()!)).toBe(true);
  });

  it("kills the whole process tree on timeout", async () => {
    const r = new ShellRunner({ home, killGraceMs: 200 });
    // Prints the grandchild pid, then waits.
    const x = run(r, "p", "1", "sleep 30 & echo $!; wait", 800);
    const exit = await x.done;
    expect(exit.timedOut).toBe(true);
    const grandchild = Number(x.out().trim());
    expect(grandchild).toBeGreaterThan(1);
    await new Promise((res) => setTimeout(res, 300));
    expect(alive(grandchild)).toBe(false);
  });

  it("kills background jobs left behind by a command that has already finished (review M1)", async () => {
    const r = new ShellRunner({ home });
    const x = run(r, "p", "1", "sleep 300 >/dev/null 2>&1 & echo $!");
    const exit = await x.done;
    expect(exit.exitCode).toBe(0);
    const bg = Number(x.out().trim());
    expect(bg).toBeGreaterThan(1);
    await new Promise((res) => setTimeout(res, 300));
    expect(alive(bg)).toBe(false);
  });

  it("kills a running command and its background job on revoke (killForParticipant) and on end (killAll)", async () => {
    const r = new ShellRunner({ home, killGraceMs: 100 });
    const a = run(r, "a", "1", "sleep 300 >/dev/null 2>&1 & echo $!; sleep 60");
    const b = run(r, "b", "1", "sleep 301 >/dev/null 2>&1 & echo $!; sleep 60");
    await new Promise((res) => setTimeout(res, 500));
    const bgA = Number(a.out().trim());
    const bgB = Number(b.out().trim());
    expect(alive(bgA) && alive(bgB)).toBe(true);
    expect(r.killForParticipant("a")).toBe(1);
    await a.done;
    await new Promise((res) => setTimeout(res, 300));
    expect(alive(bgA)).toBe(false);
    expect(alive(bgB)).toBe(true); // another participant is untouched
    expect(r.killAll()).toBe(1);
    await b.done;
    await new Promise((res) => setTimeout(res, 300));
    expect(alive(bgB)).toBe(false);
  });

  it("truncates output beyond 1 MiB", async () => {
    const r = new ShellRunner({ home });
    const x = run(r, "p", "1", "head -c 3000000 /dev/zero | tr '\\0' 'a'");
    const exit = await x.done;
    expect(exit.truncated).toBe(true);
    expect(Buffer.byteLength(x.out())).toBeLessThanOrEqual(LIMITS.shellOutputCapBytes);
    expect(exit.exitCode).toBe(0);
  });

  it("limits concurrency: one per participant, two per agent", async () => {
    const r = new ShellRunner({ home, killGraceMs: 100 });
    const a = run(r, "a", "1", "sleep 5");
    const second = r.start({ participantId: "a", id: "2", shell: "sh", command: "echo x" }, { onOutput() {}, onExit() {} });
    expect(second).toMatchObject({ ok: false, code: "busy" });
    const b = run(r, "b", "1", "sleep 5");
    const third = r.start({ participantId: "c", id: "1", shell: "sh", command: "echo x" }, { onOutput() {}, onExit() {} });
    expect(third).toMatchObject({ ok: false, code: "busy" });
    expect(r.killAll()).toBe(2);
    const [ea, eb] = await Promise.all([a.done, b.done]);
    expect(ea.cancelled).toBe(true);
    expect(eb.cancelled).toBe(true);
  });

  it("killForParticipant kills only that participant's commands", async () => {
    const r = new ShellRunner({ home, killGraceMs: 100 });
    const a = run(r, "a", "1", "sleep 20");
    const b = run(r, "b", "1", "sleep 20");
    expect(r.killForParticipant("a")).toBe(1);
    const ea = await a.done;
    expect(ea.cancelled).toBe(true);
    expect(r.runningCount).toBe(1);
    r.killAll();
    await b.done;
  });

  it("rejects oversized commands with too_large", () => {
    const r = new ShellRunner({ home });
    const res = r.start({ participantId: "p", id: "1", shell: "sh", command: "x".repeat(LIMITS.commandBytes + 1) }, { onOutput() {}, onExit() {} });
    expect(res).toMatchObject({ ok: false, code: "too_large" });
  });

  it("rate limits to 30 commands a minute per participant", async () => {
    let t = 1_000_000;
    const r = new ShellRunner({ home, now: () => t });
    for (let i = 0; i < LIMITS.shellPerMinutePerParticipant; i++) {
      const x = run(r, "p", String(i), "true");
      await x.done;
    }
    const res = r.start({ participantId: "p", id: "x", shell: "sh", command: "true" }, { onOutput() {}, onExit() {} });
    expect(res).toMatchObject({ ok: false, code: "rate_limited" });
    t += 61_000;
    const ok = run(r, "p", "later", "true");
    expect((await ok.done).exitCode).toBe(0);
  });

  it("does not leak TASSIST_* or NODE_OPTIONS into the child", async () => {
    const r = new ShellRunner({ home, env: { PATH: "/usr/bin:/bin", TASSIST_TEST_SECRET: "s3cret", NODE_OPTIONS: "--x", KEEP: "yes" } });
    const x = run(r, "p", "1", 'echo "[$TASSIST_TEST_SECRET][$NODE_OPTIONS][$KEEP]"');
    await x.done;
    expect(x.out()).toBe("[][][yes]\n");
  });

  it("refuses unavailable shells and empty commands", () => {
    const r = new ShellRunner({ home });
    expect(r.start({ participantId: "p", id: "1", shell: "cmd", command: "dir" }, { onOutput() {}, onExit() {} })).toMatchObject({ ok: false, code: "bad_request" });
    expect(r.start({ participantId: "p", id: "1", shell: "sh", command: "" }, { onOutput() {}, onExit() {} })).toMatchObject({ ok: false, code: "bad_request" });
  });

  it("treats the command as data (no second shell expansion by the runner)", async () => {
    const r = new ShellRunner({ home });
    const x = run(r, "p", "1", "printf '%s' '$(echo injected)'");
    await x.done;
    expect(x.out()).toBe("$(echo injected)");
  });
});

describe("childEnv", () => {
  it("strips TASSIST_* and NODE_OPTIONS only", () => {
    expect(childEnv({ A: "1", TASSIST_X: "2", NODE_OPTIONS: "3" })).toEqual({ A: "1" });
  });
});
