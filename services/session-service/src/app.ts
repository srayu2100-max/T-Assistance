import { createServer, type Server } from "node:http";
import express, { type ErrorRequestHandler, type Express } from "express";
import { LIMITS } from "@t-assistance/protocol";
import { FileAuditLog, type AuditLog } from "./audit/log.js";
import { assertDevModeAllowed, startDevBanner } from "./auth/dev.js";
import { OidcAuth } from "./auth/oidc.js";
import { TokenStore } from "./auth/tokens.js";
import type { Config } from "./config.js";
import { type Ctx } from "./ctx.js";
import { Directory } from "./directory.js";
import { HttpError, consoleLogger, sendError, type Logger } from "./http.js";
import { systemClock, type Clock } from "./ratelimit.js";
import { auditRoutes } from "./routes/audit.js";
import { authRoutes } from "./routes/auth.js";
import { directoryRoutes } from "./routes/directory.js";
import { invitationRoutes, sessionInvitationRoutes } from "./routes/invitations.js";
import { sessionRoutes } from "./routes/sessions.js";
import { JoinGuard } from "./sessions/joinguard.js";
import { SessionManager, type ManagerOptions } from "./sessions/manager.js";
import { InMemorySessionStore } from "./sessions/store.js";
import { mountStatic } from "./static.js";
import { SignalingHub, type HubOptions } from "./signaling/hub.js";

export interface AppDeps {
  config: Config;
  audit?: AuditLog;
  logger?: Logger;
  now?: Clock;
  tokens?: TokenStore;
  /** Tests only: allow an http:// OIDC issuer. */
  insecureOidc?: boolean;
  /** Tests only: do not print the dev banner. */
  quietDevBanner?: boolean;
  manager?: ManagerOptions;
  hub?: HubOptions;
  /** Tests: do not start the 60 s sweep timer (call manager.sweep() directly). */
  noSweeper?: boolean;
}

export interface AppHandle {
  app: Express;
  server: Server;
  ctx: Ctx;
  oidc?: OidcAuth;
  manager: SessionManager;
  hub: SignalingHub;
  joinGuard: JoinGuard;
  /** Resolves when OIDC discovery has completed (immediately in dev mode). */
  ready: Promise<void>;
  close(): Promise<void>;
}

/** Builds the Express app and HTTP server. Does not listen; callers do. */
export function createApp(deps: AppDeps): AppHandle {
  const config = deps.config;
  assertDevModeAllowed(config);
  const logger = deps.logger ?? consoleLogger;
  const now = deps.now ?? systemClock;
  const ctx: Ctx = {
    config,
    audit: deps.audit ?? new FileAuditLog(config.auditLogPath, { echoToStdout: true }),
    tokens: deps.tokens ?? new TokenStore({ now }),
    directory: new Directory(),
    logger,
    now,
  };

  const app = express();
  app.disable("x-powered-by");
  if (config.trustProxy) app.set("trust proxy", config.trustProxy);

  // Headers for every response: nothing is cacheable, and basic hardening.
  app.use((req, res, next) => {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Referrer-Policy", "no-referrer");
    const origin = req.headers.origin;
    if (typeof origin === "string" && config.allowedOrigins.includes(origin)) {
      res.setHeader("Access-Control-Allow-Origin", origin);
      res.setHeader("Vary", "Origin");
      res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");
      res.setHeader("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS");
      if (req.method === "OPTIONS") {
        res.status(204).end();
        return;
      }
    }
    next();
  });
  app.use(express.json({ limit: LIMITS.jsonBodyBytes, strict: true }));

  const oidc =
    config.authMode === "oidc"
      ? new OidcAuth(config.oidc, { allowInsecure: deps.insecureOidc, logger, sessionSecret: config.sessionSecret })
      : undefined;
  const ready = oidc ? oidc.start() : Promise.resolve();

  let stopBanner: (() => void) | undefined;
  if (config.authMode === "dev" && !deps.quietDevBanner) stopBanner = startDevBanner();

  app.get("/health", (_req, res) => {
    res.json({ status: "ok", version: config.version });
  });

  const server = createServer(app);
  const manager = new SessionManager(ctx, new InMemorySessionStore(), deps.manager);
  const joinGuard = new JoinGuard(now);
  const hub = new SignalingHub(server, ctx, manager, deps.hub);
  if (!deps.noSweeper) manager.startSweeper();

  app.use("/auth", authRoutes({ ctx, oidc, canUseSession: (u, s) => manager.isLiveParticipant(u, s) }));
  app.use("/directory", directoryRoutes(ctx));
  app.use("/sessions", sessionRoutes(ctx, manager, joinGuard));
  app.use("/sessions", sessionInvitationRoutes(ctx, manager));
  app.use("/invitations", invitationRoutes(ctx, manager));
  app.use("/audit", auditRoutes(ctx));
  mountStatic(app, config);

  app.use((_req, res) => {
    sendError(res, 404, "not_found", "Not found");
  });

  const onError: ErrorRequestHandler = (err, _req, res, _next) => {
    if (res.headersSent) return;
    if (err instanceof HttpError) {
      sendError(res, err.status, err.code, err.message, err.retryAfterSeconds);
      return;
    }
    const status = (err as { status?: number } | undefined)?.status;
    if (status === 400 || status === 413 || status === 415) {
      sendError(res, status === 413 ? 413 : 400, status === 413 ? "too_large" : "bad_request", "Invalid request body");
      return;
    }
    logger.error("unhandled error", { error: err instanceof Error ? err.message : String(err) });
    sendError(res, 500, "internal", "Internal error");
  };
  app.use(onError);

  return {
    app,
    server,
    ctx,
    oidc,
    manager,
    hub,
    joinGuard,
    ready,
    close: async () => {
      stopBanner?.();
      oidc?.stop();
      await manager.shutdown();
      hub.close();
      if (server.listening) await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
