import type { NextFunction, Request, RequestHandler, Response } from "express";
import { parse, serialize } from "cookie";
import { LIMITS, type Technician, type UserRole } from "@t-assistance/protocol";
import type { Config } from "../config.js";
import { isTech, canReadAudit } from "./roles.js";
import { sendError, tagGuard } from "../http.js";
import type { TokenStore } from "./tokens.js";

declare module "express-serve-static-core" {
  interface Request {
    /** Set by requireUser. */
    user?: Technician;
    /** Hash id of the console token (for logout). */
    consoleTokenId?: string;
    /** Set by requireEndpointToken / requireUserOrEndpoint. */
    endpointSessionId?: string;
  }
}

export function consoleCookieName(config: Config): string {
  return config.production ? "__Host-tassist" : "tassist";
}
export const OIDC_COOKIE = "tassist_oidc";

export function consoleCookie(config: Config, token: string): string {
  return serialize(consoleCookieName(config), token, {
    httpOnly: true,
    sameSite: "strict",
    secure: config.production,
    path: "/",
    maxAge: LIMITS.consoleTokenAbsoluteHours * 3600,
  });
}
export function clearConsoleCookie(config: Config): string {
  return serialize(consoleCookieName(config), "", {
    httpOnly: true,
    sameSite: "strict",
    secure: config.production,
    path: "/",
    maxAge: 0,
  });
}

export function readCookie(req: Request, name: string): string | undefined {
  const header = req.headers.cookie;
  if (!header) return undefined;
  return parse(header)[name];
}

/** Console cookie -> req.user, or 401. */
export function requireUser(config: Config, tokens: TokenStore): RequestHandler {
  return tagGuard((req: Request, res: Response, next: NextFunction) => {
    const raw = readCookie(req, consoleCookieName(config));
    const session = raw ? tokens.verifyConsoleToken(raw) : undefined;
    if (!session) {
      sendError(res, 401, "unauthenticated", "Sign in required");
      return;
    }
    req.user = session.user;
    req.consoleTokenId = session.tokenId;
    next();
  }, "user");
}

/** Must run after requireUser. */
export function requireRole(allowed: (roles: readonly UserRole[]) => boolean, label: string): RequestHandler {
  return tagGuard((req: Request, res: Response, next: NextFunction) => {
    if (!req.user || !allowed(req.user.roles)) {
      sendError(res, 403, "forbidden", `This action needs the ${label} role`);
      return;
    }
    next();
  }, `role:${label}`);
}

export const techOnly = (): RequestHandler => requireRole(isTech, "technician");
export const auditorOnly = (): RequestHandler => requireRole(canReadAudit, "auditor");

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

/**
 * CSRF defence in addition to SameSite=Strict: state-changing requests must
 * carry an Origin header that is in ALLOWED_ORIGINS. A missing Origin is refused.
 */
export function requireSameOrigin(config: Config): RequestHandler {
  return tagGuard((req: Request, res: Response, next: NextFunction) => {
    if (SAFE_METHODS.has(req.method)) {
      next();
      return;
    }
    const origin = req.headers.origin;
    if (typeof origin !== "string" || !config.allowedOrigins.includes(origin)) {
      sendError(res, 403, "forbidden", "Origin not allowed");
      return;
    }
    next();
  }, "origin");
}

/** Bearer endpoint token -> req.endpointSessionId, or 401. */
export function requireEndpointBearer(tokens: TokenStore): RequestHandler {
  return tagGuard((req: Request, res: Response, next: NextFunction) => {
    const m = /^Bearer ([A-Za-z0-9_-]{20,128})$/.exec(req.headers.authorization ?? "");
    const hit = m?.[1] ? tokens.lookupEndpointToken(m[1]) : undefined;
    if (!hit) {
      sendError(res, 401, "unauthenticated", "Endpoint token required");
      return;
    }
    req.endpointSessionId = hit.sessionId;
    next();
  }, "endpoint");
}

/** Either a console user or a bearer endpoint token. */
export function requireUserOrEndpoint(config: Config, tokens: TokenStore): RequestHandler {
  const user = requireUser(config, tokens);
  const endpoint = requireEndpointBearer(tokens);
  return tagGuard((req: Request, res: Response, next: NextFunction) => {
    if (req.headers.authorization) endpoint(req, res, next);
    else user(req, res, next);
  }, "user_or_endpoint");
}

/** Allow an Origin that is absent (non-browser agent) or in the allow list; refuse any other. */
export function rejectForeignOrigin(config: Config): RequestHandler {
  return tagGuard((req, res, next) => {
    const origin = req.headers.origin;
    if (typeof origin === "string" && !config.allowedOrigins.includes(origin)) {
      sendError(res, 403, "forbidden", "Origin not allowed");
      return;
    }
    next();
  }, "origin_filter");
}
