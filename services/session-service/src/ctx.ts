import type { AuditActor, AuditEvent, Technician } from "@t-assistance/protocol";
import type { AuditLog } from "./audit/log.js";
import type { TokenStore } from "./auth/tokens.js";
import type { Config } from "./config.js";
import type { Directory } from "./directory.js";
import type { Logger } from "./http.js";
import type { Clock } from "./ratelimit.js";

/** Shared services handed to routers and the hub. */
export interface Ctx {
  config: Config;
  audit: AuditLog;
  tokens: TokenStore;
  directory: Directory;
  logger: Logger;
  now: Clock;
}

export type NewAuditEvent = Omit<AuditEvent, "at" | "source"> & { source?: AuditEvent["source"] };

/** Append an audit event; rejects if the append fails. */
export async function recordAudit(ctx: Pick<Ctx, "audit" | "now">, e: NewAuditEvent): Promise<void> {
  await ctx.audit.append({ ...e, source: e.source ?? "server", at: new Date(ctx.now()).toISOString() });
}

/** Append an audit event; failures are logged, never thrown (for events that must not block the caller). */
export async function recordAuditBestEffort(ctx: Pick<Ctx, "audit" | "now" | "logger">, e: NewAuditEvent): Promise<void> {
  try {
    await recordAudit(ctx, e);
  } catch (err) {
    ctx.logger.error("audit append failed", { type: e.type, error: String(err) });
  }
}

export function techActor(u: Technician, participantId?: string): AuditActor {
  return { kind: "technician", userId: u.id, displayName: u.displayName, ...(participantId ? { participantId } : {}) };
}
