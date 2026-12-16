// Who an operation runs as in service mode (design D4, 5.4). The service itself is SYSTEM or root; that power is used only for an operation that
// carries the `elevated` flag AND whose capability is effective. Everything else runs as the person signed in at the console:
//   Windows  `ta-helper runas-user -- <exe> ...`  (their token, in a job)
//   macOS    the console user's uid and gid on the spawned process
// With nobody signed in and no `elevated`, there is no one to run as, so the operation is refused (`nobody_present`): only sysinfo works then.
import type { ErrorCode } from "@t-assistance/protocol";
import { quoteWindowsArg, type ExecContext } from "../ops/shell.js";
import type { PresenceSource } from "./presence.js";

export interface RunAs {
  resolve(elevated: boolean): Promise<{ ok: true; exec: ExecContext } | { ok: false; code: ErrorCode }>;
  /** The home folder files are confined to, or undefined when nobody is signed in. */
  userHome(): Promise<string | undefined>;
}

export class ConsoleUserRunAs implements RunAs {
  constructor(private readonly presence: PresenceSource) {}

  async resolve(elevated: boolean): Promise<{ ok: true; exec: ExecContext } | { ok: false; code: ErrorCode }> {
    if (elevated) return { ok: true, exec: { runsAs: "system" } };
    const c = await this.presence.read();
    if (!c.consoleUser) return { ok: false, code: "nobody_present" };
    return { ok: true, exec: { runsAs: "user", ...(c.uid !== undefined ? { uid: c.uid } : {}), ...(c.gid !== undefined ? { gid: c.gid } : {}), ...(c.home ? { home: c.home } : {}), user: c.consoleUser } };
  }

  async userHome(): Promise<string | undefined> {
    const c = await this.presence.read();
    return c.consoleUser ? c.home : undefined;
  }
}

export interface UserCommand {
  file: string;
  args: string[];
  /** Platforms without a launcher (development on Linux): the child itself drops to this uid and gid. */
  uid?: number;
  gid?: number;
}

/**
 * Wraps `inner` so it runs as the signed-in person and never as SYSTEM or root (design D4; review H1, M3).
 *   Windows  `ta-helper runas-user -- <exe> args`           (their token, in a job)
 *   macOS    `launchctl asuser <uid> sudo -u <user> -H <exe> args`   (their bootstrap context AND uid, gid and group list: `sudo` calls initgroups;
 *            a bare `launchctl asuser` keeps euid 0, and a bare spawn `uid` option keeps root's supplementary groups)
 *   other    the child sets uid and gid itself (development only)
 */
export function asUserCommand(platform: NodeJS.Platform, helperPath: string, exec: Pick<ExecContext, "uid" | "gid" | "user">, inner: { file: string; args: string[] }): UserCommand | null {
  if (platform === "win32") return { file: helperPath, args: ["runas-user", "--", quoteWindowsArg(inner.file), ...inner.args.map(quoteWindowsArg)] };
  if (platform === "darwin") {
    if (exec.uid === undefined || !exec.user || !/^[A-Za-z0-9._-]{1,64}$/.test(exec.user)) return null;
    return { file: "/bin/launchctl", args: ["asuser", String(exec.uid), "/usr/bin/sudo", "-n", "-u", exec.user, "-H", inner.file, ...inner.args] };
  }
  if (exec.uid === undefined || exec.gid === undefined) return null;
  return { file: inner.file, args: inner.args, uid: exec.uid, gid: exec.gid };
}

/** How the service starts the desk helper inside the signed-in person's session (banner, consent dialog, capture, input). */
export function deskCommand(platform: NodeJS.Platform, helperPath: string, who: Pick<ExecContext, "uid" | "gid" | "user"> | undefined): { file: string; args: string[] } | null {
  const c = asUserCommand(platform, helperPath, who ?? {}, { file: helperPath, args: ["desk"] });
  // Windows keeps the exact old shape: runas-user takes the helper path itself.
  return c ? { file: c.file, args: c.args } : null;
}
