import { type ChildProcess, spawn } from "node:child_process";
import path from "node:path";
import { PORTS, serviceEnv } from "./env.js";

const root = path.resolve(import.meta.dirname, "..");

export interface Proc {
  stop(): Promise<void>;
}

async function waitFor(url: string, timeoutMs: number): Promise<void> {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    try {
      const r = await fetch(url);
      if (r.status < 500) return;
    } catch {
      // not up yet
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`timeout waiting for ${url}`);
}

function wrap(child: ChildProcess): Proc {
  return {
    async stop() {
      if (child.exitCode !== null || !child.pid) return;
      const done = new Promise<void>((r) => child.once("exit", () => r()));
      try {
        process.kill(-child.pid, "SIGTERM");
      } catch {
        child.kill("SIGTERM");
      }
      await Promise.race([done, new Promise((r) => setTimeout(r, 5000))]);
    },
  };
}

/** A session service of its own (dev auth), for specs that stop and restart it. */
export async function startService(port: number, origins: string[], auditPath: string): Promise<Proc> {
  const child = spawn("npm", ["run", "start", "--workspace", "@t-assistance/session-service"], {
    cwd: root,
    detached: true,
    stdio: "ignore",
    env: { ...process.env, ...serviceEnv(port, origins, auditPath) },
  });
  await waitFor(`http://127.0.0.1:${port}/health`, 60_000);
  return wrap(child);
}

/** A console dev server of its own whose API proxy points at `target`. */
export async function startConsole(port: number, target: string): Promise<Proc> {
  const child = spawn("npm", ["run", "dev", "--workspace", "@t-assistance/console", "--", "--bypass-lock"], {
    cwd: root,
    detached: true,
    stdio: "ignore",
    env: { ...process.env, NODE_ENV: "development", TASSIST_DEV_SERVER: target, TASSIST_DEV_PORT: String(port) },
  });
  await waitFor(`http://localhost:${port}/`, 60_000);
  return wrap(child);
}

export { PORTS };
