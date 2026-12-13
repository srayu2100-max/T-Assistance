import { execFileSync } from "node:child_process";
import { join } from "node:path";

export interface PrivilegeDeps {
  platform?: NodeJS.Platform;
  getuid?: () => number;
  /** Returns the output of `whoami /groups` (Windows). */
  whoamiGroups?: () => string;
  env?: Record<string, string | undefined>;
}

/**
 * The agent never runs as root or elevated: a remote shell with those rights
 * would be far more dangerous. Returns a message when the process must refuse to start.
 */
export function privilegeProblem(deps: PrivilegeDeps = {}): string | undefined {
  const platform = deps.platform ?? process.platform;
  if (platform === "win32") {
    let out = "";
    try {
      out =
        deps.whoamiGroups?.() ??
        execFileSync(join(deps.env?.SystemRoot ?? process.env.SystemRoot ?? "C:\\Windows", "System32", "whoami.exe"), ["/groups"], {
          encoding: "utf8",
          windowsHide: true,
          timeout: 10_000,
        });
    } catch {
      return "Could not check whether this program is running with administrator rights, so it will not start.";
    }
    // High (12288) and System (16384) mandatory integrity levels.
    if (out.includes("S-1-16-12288") || out.includes("S-1-16-16384")) {
      return "This program must not run as administrator. Start it from a normal (non-elevated) window.";
    }
    return undefined;
  }
  const uid = deps.getuid ? deps.getuid() : process.getuid?.();
  if (uid === 0) return "This program must not run as root. Start it as your normal user.";
  return undefined;
}

/**
 * Service mode is the opposite: it only runs as SYSTEM (Windows) or root (macOS, Linux), because that is the account the installer registered it under,
 * and it never runs from a normal user's window (no hidden copy for a person to start; design 6.4 item 37).
 */
export function serviceProblem(deps: PrivilegeDeps = {}): string | undefined {
  const platform = deps.platform ?? process.platform;
  if (platform === "win32") {
    let out = "";
    try {
      out =
        deps.whoamiGroups?.() ??
        execFileSync(join(deps.env?.SystemRoot ?? process.env.SystemRoot ?? "C:\\Windows", "System32", "whoami.exe"), ["/groups"], { encoding: "utf8", windowsHide: true, timeout: 10_000 });
    } catch {
      return "Could not check which account the service runs as, so it will not start.";
    }
    return out.includes("S-1-16-16384") ? undefined : "The T-Assistance service only runs as the system service the installer registered.";
  }
  const uid = deps.getuid ? deps.getuid() : process.getuid?.();
  return uid === 0 ? undefined : "The T-Assistance service only runs as the system service the installer registered.";
}
