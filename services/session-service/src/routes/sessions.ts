import { Router } from "express";
import type { AuditLog } from "../audit/log.js";
import { requireTechnician } from "../auth/oidc.js";
import type { SessionStore } from "../sessions/store.js";

/**
 * REST surface for session management. Handlers are stubs: the shapes are in
 * place, the behaviour is marked TODO.
 */
export function sessionRoutes(store: SessionStore, audit: AuditLog): Router {
  const router = Router();

  // Technician creates a session and receives the one-time code.
  router.post("/", requireTechnician, async (req, res) => {
    const technician = req.technician;
    if (!technician) {
      res.status(401).json({ error: "unauthenticated" });
      return;
    }
    const session = await store.create(technician);
    await audit.append({
      type: "session_created",
      sessionId: session.id,
      at: new Date().toISOString(),
      actor: "technician",
    });
    res.status(201).json(session);
  });

  router.get("/:id", requireTechnician, async (req, res) => {
    const session = await store.get(String(req.params.id));
    if (!session) {
      res.status(404).json({ error: "not_found" });
      return;
    }
    res.json(session);
  });

  // Endpoint (agent or web page) redeems the code the employee typed in.
  router.post("/join", async (_req, res) => {
    // TODO: rate-limit by IP and device, look up the code, bind the session to
    // the device certificate, return the technician's verified identity and a
    // short-lived endpoint token. The employee must still approve in the UI.
    res.status(501).json({ error: "not_implemented" });
  });

  router.post("/:id/end", requireTechnician, async (_req, res) => {
    // TODO: mark ended, revoke tokens, close sockets, write the audit record.
    res.status(501).json({ error: "not_implemented" });
  });

  return router;
}
