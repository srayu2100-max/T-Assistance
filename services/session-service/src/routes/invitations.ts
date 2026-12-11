import { Router } from "express";
import { InvitationBodySchema, safeParse } from "@t-assistance/protocol";
import { requireSameOrigin, requireUser, techOnly } from "../auth/middleware.js";
import type { Ctx } from "../ctx.js";
import { HttpError, wrap } from "../http.js";
import type { SessionManager } from "../sessions/manager.js";

/** POST/DELETE under /sessions/:id/invitations (owner only). */
export function sessionInvitationRoutes(ctx: Ctx, manager: SessionManager): Router {
  const router = Router();
  const user = requireUser(ctx.config, ctx.tokens);
  const origin = requireSameOrigin(ctx.config);
  const tech = techOnly();

  router.post("/:id/invitations", user, tech, origin, wrap(async (req, res) => {
    const body = safeParse(InvitationBodySchema, req.body);
    if (!body.ok) throw new HttpError(400, "bad_request", "target and caps required");
    const invitation = await manager.invite(req.user!, String(req.params.id), body.value.target, body.value.caps);
    res.status(201).json({ invitation });
  }));

  router.delete("/:id/invitations/:invId", user, tech, origin, wrap(async (req, res) => {
    await manager.revokeInvitation(req.user!, String(req.params.id), String(req.params.invId));
    res.status(204).end();
  }));

  return router;
}

/** /invitations: my inbox. */
export function invitationRoutes(ctx: Ctx, manager: SessionManager): Router {
  const router = Router();
  const user = requireUser(ctx.config, ctx.tokens);
  const origin = requireSameOrigin(ctx.config);
  const tech = techOnly();

  router.get("/", user, tech, (req, res) => {
    res.json({ invitations: manager.listInvitationsFor(req.user!) });
  });

  router.post("/:id/accept", user, tech, origin, wrap(async (req, res) => {
    res.json(await manager.acceptInvitation(req.user!, String(req.params.id)));
  }));

  router.post("/:id/decline", user, tech, origin, wrap(async (req, res) => {
    await manager.declineInvitation(req.user!, String(req.params.id));
    res.status(204).end();
  }));

  return router;
}
