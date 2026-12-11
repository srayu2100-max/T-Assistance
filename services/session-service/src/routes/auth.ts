import { Router, type Request, type Response } from "express";
import { serialize } from "cookie";
import {
  DevLoginBodySchema,
  WsTicketBodySchema,
  safeParse,
  type AuthConfig,
  type AuthMe,
} from "@t-assistance/protocol";
import { consoleCookie, consoleCookieName, clearConsoleCookie, OIDC_COOKIE, readCookie, requireSameOrigin, requireUser } from "../auth/middleware.js";
import { roleCaps } from "../auth/roles.js";
import { DEV_USERS, findDevUser, logDevLogin } from "../auth/dev.js";
import { safeReturnTo, type OidcAuth } from "../auth/oidc.js";
import type { Ctx } from "../ctx.js";
import { recordAudit, recordAuditBestEffort, techActor } from "../ctx.js";
import { HttpError, clientIp, isLoopbackAddress, sendError, wrap } from "../http.js";


export interface AuthRouteDeps {
  ctx: Ctx;
  oidc?: OidcAuth;
  /** Is this user an (active or pending) participant of this live session? */
  canUseSession(userId: string, sessionId: string): boolean;
}

const NO_ROLE_PAGE =
  "<!doctype html><title>Access denied</title><h1>Access denied</h1><p>Your account has no T-Assistance role. Ask IT to add you to a mapped group.</p>";

export function authRoutes(deps: AuthRouteDeps): Router {
  const { ctx, oidc } = deps;
  const { config, tokens } = ctx;
  const router = Router();
  const user = requireUser(config, tokens);
  const origin = requireSameOrigin(config);

  router.get("/config", (_req, res) => {
    const body: AuthConfig =
      config.authMode === "dev"
        ? { mode: "dev", devUsers: DEV_USERS.map((u) => ({ id: u.id.replace(/^dev:/, ""), displayName: u.displayName, roles: u.roles })) }
        : { mode: "oidc" };
    res.json(body);
  });

  async function finishLogin(_req: Request, res: Response, u: (typeof DEV_USERS)[number], amr: string[], auditSuccess = true): Promise<boolean> {
    const issued = tokens.issueConsoleToken(u);
    if (!issued) {
      sendError(res, 503, "busy", "Too many sessions; try again later");
      return false;
    }
    try {
      if (auditSuccess) {
        await recordAudit(ctx, {
          type: "auth_login_succeeded",
          actor: techActor(u),
          outcome: "success",
          detail: { userId: u.id, roles: u.roles, teams: u.teams, amr },
        });
      }
    } catch (err) {
      tokens.revokeConsoleToken(issued.token);
      ctx.logger.error("login refused: audit unavailable", { error: String(err) });
      sendError(res, 503, "internal", "Audit log unavailable");
      return false;
    }
    ctx.directory.upsert(u);
    res.append("Set-Cookie", consoleCookie(config, issued.token));
    return true;
  }

  if (config.authMode === "oidc" && oidc) {
    router.get("/login", wrap(async (req, res) => {
      const begun = await oidc.beginLogin(req.query.returnTo);
      if (!begun) {
        sendError(res, 503, "busy", "Sign-in is not available yet; the identity provider has not been reached");
        return;
      }
      res.append(
        "Set-Cookie",
        serialize(OIDC_COOKIE, begun.sealed, { httpOnly: true, sameSite: "lax", secure: config.production, path: "/auth", maxAge: 600 }),
      );
      res.redirect(302, begun.redirectUrl);
    }));

    router.get("/callback", wrap(async (req, res) => {
      const ip = clientIp(req);
      const sealed = readCookie(req, OIDC_COOKIE);
      res.append("Set-Cookie", serialize(OIDC_COOKIE, "", { httpOnly: true, sameSite: "lax", secure: config.production, path: "/auth", maxAge: 0 }));
      const qs = req.originalUrl.includes("?") ? req.originalUrl.slice(req.originalUrl.indexOf("?")) : "";
      const result = await oidc.completeLogin(qs, sealed);
      if (!result.ok) {
        await recordAuditBestEffort(ctx, {
          type: "auth_login_failed",
          actor: { kind: "anonymous", ip },
          outcome: "failure",
          detail: { reason: result.reason, ip },
        });
        if (result.reason === "oidc_error") {
          res.redirect(302, "/?login_error=1");
        } else {
          res.status(403).type("html").send(NO_ROLE_PAGE);
        }
        return;
      }
      if (!(await finishLogin(req, res, result.user, result.amr))) return;
      res.redirect(302, safeReturnTo(result.returnTo));
    }));
  }

  if (config.authMode === "dev") {
    // Mounted only in dev mode; in oidc mode this path does not exist (404).
    router.post("/dev-login", origin, wrap(async (req, res) => {
      if (!isLoopbackAddress(req.socket.remoteAddress)) {
        sendError(res, 403, "forbidden", "Dev login is only available from the local machine");
        return;
      }
      // A local reverse proxy or tunnel makes remote requests look like loopback; proxied requests say so.
      if (req.headers["x-forwarded-for"] !== undefined || req.headers["forwarded"] !== undefined || req.headers["x-real-ip"] !== undefined) {
        sendError(res, 403, "forbidden", "Dev login is refused for proxied requests");
        return;
      }
      const body = safeParse(DevLoginBodySchema, req.body);
      const devUser = body.ok ? findDevUser(body.value.userId) : undefined;
      if (!devUser) {
        sendError(res, 400, "bad_request", "Unknown dev user");
        return;
      }
      const ip = clientIp(req);
      logDevLogin(ctx.logger, devUser.id, ip);
      await recordAudit(ctx, {
        type: "auth_dev_login",
        actor: techActor(devUser),
        outcome: "success",
        detail: { userId: devUser.id, ip },
      }).catch((err: unknown) => {
        throw new HttpError(503, "internal", `Audit log unavailable: ${String(err)}`);
      });
      if (!(await finishLogin(req, res, devUser, [], false))) return;
      res.json({ user: devUser });
    }));
  }

  router.post("/logout", user, origin, wrap(async (req, res) => {
    const raw = readCookie(req, consoleCookieName(config));
    if (raw) tokens.revokeConsoleToken(raw);
    const u = req.user;
    res.append("Set-Cookie", clearConsoleCookie(config));
    if (u) await recordAuditBestEffort(ctx, { type: "auth_logout", actor: techActor(u), outcome: "success", detail: { userId: u.id } });
    res.status(204).end();
  }));

  router.get("/me", user, (req, res) => {
    const u = req.user!;
    const body: AuthMe = { user: u, capabilityCeiling: roleCaps(u.roles) };
    res.json(body);
  });

  router.post("/ws-ticket", user, origin, (req, res) => {
    const body = safeParse(WsTicketBodySchema, req.body);
    if (!body.ok) {
      sendError(res, 400, "bad_request", "sessionId required");
      return;
    }
    const u = req.user!;
    if (!deps.canUseSession(u.id, body.value.sessionId)) {
      sendError(res, 403, "forbidden", "Not a participant of this session");
      return;
    }
    const t = tokens.issueWsTicket(u.id, body.value.sessionId);
    if (!t) {
      sendError(res, 503, "busy", "Too many tickets outstanding");
      return;
    }
    res.json({ ticket: t.ticket, expiresAt: new Date(t.expiresAt).toISOString() });
  });

  return router;
}
