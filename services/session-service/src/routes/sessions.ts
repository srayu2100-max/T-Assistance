import { Router } from "express";
import {
  ConsentRequestBodySchema,
  CreateSessionBodySchema,
  JoinBodySchema,
  TransferBodySchema,
  safeParse,
  type CreateSessionResponse,
} from "@t-assistance/protocol";
import {
  rejectForeignOrigin,
  requireSameOrigin,
  requireUser,
  requireUserOrEndpoint,
  techOnly,
} from "../auth/middleware.js";
import type { Ctx } from "../ctx.js";
import { recordAuditBestEffort } from "../ctx.js";
import { HttpError, clientIp, sendError, wrap } from "../http.js";
import type { JoinGuard } from "../sessions/joinguard.js";
import type { SessionManager } from "../sessions/manager.js";

export function sessionRoutes(ctx: Ctx, manager: SessionManager, joinGuard: JoinGuard): Router {
  const router = Router();
  const user = requireUser(ctx.config, ctx.tokens);
  const origin = requireSameOrigin(ctx.config);
  const tech = techOnly();
  const id = (req: { params: Record<string, string | undefined> }): string => String(req.params.id ?? "");

  router.post("/", user, tech, origin, wrap(async (req, res) => {
    const body = safeParse(CreateSessionBodySchema, req.body);
    if (!body.ok) throw new HttpError(400, "bad_request", "requested must list capabilities");
    const { session, code } = await manager.create(req.user!, body.value.requested);
    const out: CreateSessionResponse = { session, code };
    res.status(201).json(out);
  }));

  router.get("/", user, (req, res) => {
    const state = req.query.state === "recent" ? "recent" : "active";
    res.json({ sessions: manager.list(req.user!, state) });
  });

  // Public: the endpoint redeems the code the employee typed in.
  router.post("/join", rejectForeignOrigin(ctx.config), wrap(async (req, res) => {
    const ip = clientIp(req);
    const pre = joinGuard.precheck(ip);
    if (pre.blocked) {
      if (pre.firstForWindow || pre.scope === "global") {
        await recordAuditBestEffort(ctx, {
          type: "join_rate_limited",
          actor: { kind: "anonymous", ip },
          outcome: "denied",
          detail: { ip, scope: pre.scope },
        });
      }
      sendError(res, 429, "rate_limited", "Too many attempts. Try again later.", pre.retryAfterSeconds);
      return;
    }
    const body = safeParse(JoinBodySchema, req.body);
    if (!body.ok) throw new HttpError(400, "bad_request", "Invalid join request");
    const result = await manager.join(body.value.code, body.value.endpoint, body.value.deviceKey);
    if (!result) {
      const f = joinGuard.recordFailure(ip);
      await recordAuditBestEffort(ctx, {
        type: "join_code_failed",
        actor: { kind: "anonymous", ip },
        outcome: "failure",
        detail: { ip, reason: "invalid_code" },
      });
      if (f.tripped) {
        await recordAuditBestEffort(ctx, {
          type: "join_bruteforce_suspected",
          actor: { kind: "system" },
          outcome: "denied",
          detail: { ip, failures: f.failures },
        });
      }
      // Identical for wrong, expired and already-used codes.
      sendError(res, 404, "not_found", "That code is not valid. Check it and try again.");
      return;
    }
    res.json(result);
  }));

  router.get("/:id", user, (req, res) => {
    res.json({ session: manager.get(req.user!, id(req)) });
  });

  router.post("/:id/consent-requests", user, tech, origin, wrap(async (req, res) => {
    const body = safeParse(ConsentRequestBodySchema, req.body);
    if (!body.ok) throw new HttpError(400, "bad_request", "add must list capabilities");
    await manager.requestConsent(req.user!, id(req), body.value.add);
    res.status(202).json({ accepted: true });
  }));

  router.post("/:id/leave", user, tech, origin, wrap(async (req, res) => {
    await manager.leave(req.user!, id(req));
    res.status(204).end();
  }));

  router.post("/:id/end", user, tech, origin, wrap(async (req, res) => {
    await manager.end(req.user!, id(req));
    res.status(204).end();
  }));

  router.get("/:id/ice-servers", requireUserOrEndpoint(ctx.config, ctx.tokens), (req, res) => {
    const sid = id(req);
    if (req.endpointSessionId !== undefined) {
      if (req.endpointSessionId !== sid) throw new HttpError(403, "forbidden", "Token is for another session");
      res.json(manager.iceServers(sid, { endpoint: true }));
      return;
    }
    res.json(manager.iceServers(sid, { user: req.user! }));
  });

  router.delete("/:id/participants/:pid", user, tech, origin, wrap(async (req, res) => {
    await manager.removeParticipant(req.user!, id(req), String(req.params.pid));
    res.status(204).end();
  }));

  router.post("/:id/transfer", user, tech, origin, wrap(async (req, res) => {
    const body = safeParse(TransferBodySchema, req.body);
    if (!body.ok) throw new HttpError(400, "bad_request", "toParticipantId required");
    res.json({ session: await manager.transfer(req.user!, id(req), body.value.toParticipantId) });
  }));

  return router;
}
