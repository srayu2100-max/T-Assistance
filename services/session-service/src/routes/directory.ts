import { Router } from "express";
import type { DirectoryResponse } from "@t-assistance/protocol";
import { requireUser, techOnly } from "../auth/middleware.js";
import type { Ctx } from "../ctx.js";

export function directoryRoutes(ctx: Ctx): Router {
  const router = Router();
  router.get("/technicians", requireUser(ctx.config, ctx.tokens), techOnly(), (req, res) => {
    const q = typeof req.query.q === "string" ? req.query.q.slice(0, 100) : "";
    const body: DirectoryResponse = ctx.directory.search(q);
    res.json(body);
  });
  return router;
}
