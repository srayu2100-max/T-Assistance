import { appendFileSync, chmodSync, mkdirSync } from "node:fs";
import { join, sep } from "node:path";
import { sanitizeForLog } from "@t-assistance/protocol";

export function defaultLogDir(opts: { platform?: NodeJS.Platform; home: string; env?: Record<string, string | undefined> }): string {
  const platform = opts.platform ?? process.platform;
  const env = opts.env ?? process.env;
  if (platform === "win32") return join(env.LOCALAPPDATA ?? join(opts.home, "AppData", "Local"), "T-Assistance", "logs");
  if (platform === "darwin") return join(opts.home, "Library", "Logs", "T-Assistance");
  return join(env.XDG_STATE_HOME ?? join(opts.home, ".local", "state"), "t-assistance");
}

export interface LocalLogEntry {
  type: string;
  sessionId?: string;
  participantId?: string;
  outcome?: "success" | "denied" | "failure";
  detail?: Record<string, string | number | boolean | null | string[]>;
}

/**
 * The employee's own append-only record of everything that happened on their
 * device, kept independently of the server (design 6.4 item 29). One JSON
 * object per line; every string is escaped with sanitizeForLog.
 */
export class LocalLog {
  readonly file: string;

  constructor(
    readonly dir: string,
    private readonly now: () => Date = () => new Date(),
  ) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    try {
      chmodSync(dir, 0o700);
    } catch {
      /* best effort (Windows) */
    }
    this.file = join(dir, "agent-log.jsonl");
  }

  append(entry: LocalLogEntry): void {
    const clean: Record<string, unknown> = { at: this.now().toISOString(), type: sanitizeForLog(entry.type, 64) };
    if (entry.sessionId) clean.sessionId = sanitizeForLog(entry.sessionId, 128);
    if (entry.participantId) clean.participantId = sanitizeForLog(entry.participantId, 128);
    if (entry.outcome) clean.outcome = entry.outcome;
    if (entry.detail) {
      const d: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(entry.detail)) {
        d[sanitizeForLog(k, 64)] = typeof v === "string" ? sanitizeForLog(v) : Array.isArray(v) ? v.map((s) => sanitizeForLog(s)) : v;
      }
      clean.detail = d;
    }
    appendFileSync(this.file, JSON.stringify(clean) + "\n", { mode: 0o600 });
  }

  /** True if `path` is this log directory or inside it (pull refuses these). */
  contains(path: string): boolean {
    return path === this.dir || path.startsWith(this.dir + sep);
  }
}
