// Who is at the computer (design D4): `ta-helper presence` answers one JSON line, run by the service (SYSTEM or root).
// Windows: the console session's user, its lock state and its last input time (WTS). macOS: the console user, CGSession's lock flag and HIDIdleTime.
// Present means: someone is signed in at the console AND the screen is unlocked AND there was input in the last 10 minutes.
import { spawn as nodeSpawn, type ChildProcess } from "node:child_process";
import { LIMITS } from "@t-assistance/protocol";
import { assertAbsoluteHelperPath, type SpawnFn } from "../helper.js";
import { childEnv } from "../ops/shell.js";
import { isPresent, type PresenceReading } from "./unattended.js";

export interface ConsoleInfo {
  /** The signed-in console user (a name for display), or null when nobody is signed in. */
  consoleUser: string | null;
  uid?: number;
  gid?: number;
  /** The user's home folder (macOS) or profile folder (Windows). */
  home?: string;
  locked: boolean;
  /** Seconds since the last keyboard or mouse input; null when it cannot be told. */
  idleS: number | null;
}

export interface PresenceSource {
  read(): Promise<ConsoleInfo>;
}

export function readingOf(c: ConsoleInfo): PresenceReading {
  return { state: isPresent({ consoleUser: c.consoleUser !== null, locked: c.locked, idleS: c.idleS }) ? "present" : c.consoleUser !== null && c.idleS === null ? "unknown" : "nobody", user: c.consoleUser, locked: c.locked, idleS: c.idleS };
}

/** Parses the helper's line, bounding every field. Anything odd is "unknown", never "nobody": the stricter reading wins. */
export function parseConsoleInfo(text: string): ConsoleInfo | null {
  let v: unknown;
  try {
    v = JSON.parse(text.trim().split("\n").pop() ?? "");
  } catch {
    return null;
  }
  if (typeof v !== "object" || v === null || Array.isArray(v)) return null;
  const o = v as Record<string, unknown>;
  const user = o.consoleUser === null ? null : typeof o.consoleUser === "string" && o.consoleUser.length <= 256 ? o.consoleUser : undefined;
  if (user === undefined || typeof o.locked !== "boolean") return null;
  const idle = o.idleS === null || o.idleS === undefined ? null : Number.isInteger(o.idleS) && (o.idleS as number) >= 0 && (o.idleS as number) <= 31_536_000 ? (o.idleS as number) : undefined;
  if (idle === undefined) return null;
  const nat = (x: unknown) => (typeof x === "number" && Number.isInteger(x) && x >= 0 && x < 2 ** 31 ? x : undefined);
  return {
    consoleUser: user,
    locked: o.locked,
    idleS: idle,
    ...(nat(o.uid) !== undefined ? { uid: nat(o.uid)! } : {}),
    ...(nat(o.gid) !== undefined ? { gid: nat(o.gid)! } : {}),
    ...(typeof o.home === "string" && o.home.length <= 1024 && !o.home.includes("\0") ? { home: o.home } : {}),
  };
}

export class HelperPresence implements PresenceSource {
  constructor(
    private readonly helperPath: string,
    private readonly o: { spawn?: SpawnFn; env?: NodeJS.ProcessEnv; timeoutMs?: number } = {},
  ) {
    assertAbsoluteHelperPath(helperPath);
  }
  read(): Promise<ConsoleInfo> {
    return new Promise((resolve) => {
      // If the helper cannot tell, someone is assumed to be there but idle time is unknown: "unknown" reads as present for every decision.
      const unknown: ConsoleInfo = { consoleUser: "", locked: false, idleS: null };
      let child: ChildProcess;
      try {
        child = (this.o.spawn ?? (nodeSpawn as SpawnFn))(this.helperPath, ["presence"], { stdio: ["ignore", "pipe", "ignore"], env: childEnv(this.o.env ?? process.env), windowsHide: true, shell: false });
      } catch {
        return resolve(unknown);
      }
      let out = "";
      let done = false;
      const end = (c: ConsoleInfo) => {
        if (done) return;
        done = true;
        clearTimeout(t);
        resolve(c);
      };
      const t = setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {
          /* gone */
        }
        end(unknown);
      }, this.o.timeoutMs ?? LIMITS.helperStartTimeoutMs);
      t.unref();
      child.stdout?.on("data", (d: Buffer) => {
        if (out.length < 2048) out += d.toString("utf8");
      });
      child.on("error", () => end(unknown));
      child.on("close", (code) => end(code === 0 ? (parseConsoleInfo(out) ?? unknown) : unknown));
    });
  }
}
