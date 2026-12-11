import { Router } from "express";
import { LIMITS } from "@t-assistance/protocol";
import type { AuditQuery } from "../audit/log.js";
import { auditorOnly, requireUser } from "../auth/middleware.js";
import type { Ctx } from "../ctx.js";
import { recordAudit } from "../ctx.js";
import { HttpError, wrap } from "../http.js";

const str = (v: unknown, max = 128): string | undefined => (typeof v === "string" && v.length > 0 ? v.slice(0, max) : undefined);
const int = (v: unknown, min: number, max: number): number | undefined => {
  if (typeof v !== "string" || !/^\d{1,9}$/.test(v)) return undefined;
  const n = Number(v);
  return n >= min && n <= max ? n : undefined;
};

export function auditRoutes(ctx: Ctx): Router {
  const router = Router();
  const user = requireUser(ctx.config, ctx.tokens);
  const auditor = auditorOnly();

  router.get("/", user, auditor, wrap(async (req, res) => {
    const q: AuditQuery = {
      sessionId: str(req.query.sessionId),
      userId: str(req.query.userId),
      type: str(req.query.type, 64),
      from: str(req.query.from, 40),
      to: str(req.query.to, 40),
      limit: int(req.query.limit, 1, LIMITS.maxAuditPageSize) ?? 100,
      afterSeq: int(req.query.afterSeq, 0, 1_000_000_000),
    };
    // Reading the audit log is itself audited, and refused if that record cannot be written.
    try {
      await recordAudit(ctx, {
        type: "audit_read",
        actor: { kind: "auditor", userId: req.user!.id },
        outcome: "success",
        detail: { userId: req.user!.id, query: JSON.stringify(q) },
      });
    } catch {
      throw new HttpError(503, "internal", "Audit log unavailable");
    }
    res.json(await ctx.audit.query(q));
  }));

  router.get("/verify", user, auditor, wrap(async (req, res) => {
    try {
      await recordAudit(ctx, {
        type: "audit_read",
        actor: { kind: "auditor", userId: req.user!.id },
        outcome: "success",
        detail: { userId: req.user!.id, query: "verify" },
      });
    } catch {
      throw new HttpError(503, "internal", "Audit log unavailable");
    }
    res.json(await ctx.audit.verify());
  }));

  return router;
}
