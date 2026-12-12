import { type ChildProcessWithoutNullStreams, spawn, spawnSync } from "node:child_process";
import path from "node:path";
import { URLS } from "./env.js";

const root = path.resolve(import.meta.dirname, "..");

/**
 * The agent refuses to run as root (on purpose). Containers and CI often are root, so as root the
 * agent runs through `runuser` as the user named in TASSIST_E2E_AGENT_USER.
 * Returns a reason when the agent specs cannot run here, otherwise undefined.
 */
export function agentUnavailable(): string | undefined {
  const uid = process.getuid?.();
  if (uid === undefined) return "the agent specs need a POSIX system";
  if (uid !== 0) return undefined;
  const user = process.env.TASSIST_E2E_AGENT_USER;
  if (!user) return "running as root: set TASSIST_E2E_AGENT_USER to a non-root user to run the agent specs";
  const r = spawnSync("id", ["-u", user], { encoding: "utf8" });
  if (r.status !== 0 || r.stdout.trim() === "0") return `TASSIST_E2E_AGENT_USER=${user} is not a usable non-root user`;
  return undefined;
}

export function agentHome(): string {
  if (process.getuid?.() !== 0) return process.env.HOME ?? "";
  const user = process.env.TASSIST_E2E_AGENT_USER ?? "";
  const r = spawnSync("getent", ["passwd", user], { encoding: "utf8" });
  return r.stdout.split(":")[5] ?? "";
}

export interface AgentHandle {
  proc: ChildProcessWithoutNullStreams;
  output(): string;
  /** Wait for the regex in output not yet consumed; consumes up to the match. */
  expect(re: RegExp, timeoutMs?: number): Promise<RegExpMatchArray>;
  send(line: string): void;
  exited: Promise<number | null>;
  stop(): void;
}

export function startAgent(serverUrl = URLS.service): AgentHandle {
  const env = ["TASSIST_DEV=1", `TASSIST_SERVER_URL=${serverUrl}`, `HOME=${agentHome()}`];
  const args = ["run", "dev:agent"];
  const asRoot = process.getuid?.() === 0;
  const proc = asRoot
    ? spawn("runuser", ["-u", process.env.TASSIST_E2E_AGENT_USER!, "--", "env", ...env, "npm", ...args], { cwd: root, detached: true })
    : spawn("npm", args, { cwd: root, detached: true, env: { ...process.env, TASSIST_DEV: "1", TASSIST_SERVER_URL: serverUrl } });
  let buf = "";
  let consumed = 0;
  const onData = (d: Buffer) => {
    buf += d.toString();
  };
  proc.stdout.on("data", onData);
  proc.stderr.on("data", onData);
  const exited = new Promise<number | null>((resolve) => proc.on("exit", (c) => resolve(c)));
  return {
    proc,
    output: () => buf,
    async expect(re, timeoutMs = 25_000) {
      const t0 = Date.now();
      while (Date.now() - t0 < timeoutMs) {
        const rest = buf.slice(consumed);
        const m = rest.match(re);
        if (m && m.index !== undefined) {
          consumed += m.index + m[0].length;
          return m;
        }
        await new Promise((r) => setTimeout(r, 100));
      }
      throw new Error(`agent: timeout waiting for ${re}; tail: ${buf.slice(-800)}`);
    },
    send(line) {
      proc.stdin.write(`${line}\n`);
    },
    exited,
    stop() {
      // npm starts the agent through a shell, so signal the whole process group.
      if (proc.exitCode === null && proc.pid) {
        try {
          process.kill(-proc.pid, "SIGTERM");
        } catch {
          proc.kill("SIGTERM");
        }
      }
    },
  };
}
