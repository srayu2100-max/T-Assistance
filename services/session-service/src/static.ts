import { existsSync } from "node:fs";
import path from "node:path";
import express, { type Express, type Request, type Response, type NextFunction } from "express";
import type { Config } from "./config.js";

/** Paths that belong to the API; they are never answered with a page. */
const API_PREFIXES = ["/auth", "/sessions", "/invitations", "/directory", "/audit", "/signal", "/health"];

function isApiPath(p: string): boolean {
  return API_PREFIXES.some((x) => p === x || p.startsWith(`${x}/`));
}

/** Where the built apps are looked for when CONSOLE_DIST / WEB_ENDPOINT_DIST are not set (the monorepo layout). */
export function defaultStaticDirs(): { consoleDir: string; webEndpointDir: string } {
  const repo = path.resolve(import.meta.dirname, "..", "..", "..");
  return { consoleDir: path.join(repo, "apps", "console", "dist"), webEndpointDir: path.join(repo, "apps", "web-endpoint", "dist") };
}

/**
 * The Content-Security-Policy of the two apps. Scripts only from the same origin; the signaling WebSocket is
 * the same origin too (the explicit ws(s) entry covers browsers that do not match 'self' against ws://).
 */
export function contentSecurityPolicy(publicUrl: string): string {
  let ws = "";
  try {
    const u = new URL(publicUrl);
    ws = ` ${u.protocol === "https:" ? "wss:" : "ws:"}//${u.host}`;
  } catch {
    /* no extra entry */
  }
  return [
    "default-src 'none'",
    "script-src 'self'",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:",
    "media-src 'self' blob:",
    `connect-src 'self'${ws}`,
    "font-src 'self'",
    "base-uri 'none'",
    "form-action 'self'",
    "frame-ancestors 'none'",
    "object-src 'none'",
  ].join("; ");
}

/**
 * Serves the built technician console at `/` and the built web endpoint at `/help/` from the same origin as the
 * API (the apps need that: relative requests, the same-site cookie, the signaling URL derived from the page).
 * An app that has not been built (no index.html) is simply not served.
 */
export function mountStatic(app: Express, config: Config, dirs = { consoleDir: config.consoleDir, webEndpointDir: config.webEndpointDir }): void {
  const csp = contentSecurityPolicy(config.publicUrl);
  const secure = (_req: Request, res: Response, next: NextFunction) => {
    res.setHeader("Content-Security-Policy", csp);
    res.setHeader("X-Frame-Options", "DENY");
    next();
  };
  const mount = (prefix: string, dir: string | undefined) => {
    if (!dir) return;
    const index = path.join(dir, "index.html");
    if (!existsSync(index)) return;
    const assets = express.static(dir, {
      index: "index.html",
      fallthrough: true,
      setHeaders(res, file) {
        // Vite names files under /assets by content hash, so they can be cached for good; everything else is revalidated.
        const hashed = file.split(path.sep).includes("assets");
        res.setHeader("Cache-Control", hashed ? "public, max-age=31536000, immutable" : "no-cache");
      },
    });
    const guard = (req: Request, res: Response, next: NextFunction) => {
      if ((req.method !== "GET" && req.method !== "HEAD") || (prefix === "" && isApiPath(req.path)) || (prefix === "" && (req.path === "/help" || req.path.startsWith("/help/")))) return next();
      secure(req, res, () => assets(req, res, next));
    };
    app.use(prefix || "/", guard);
    // Single-page apps: any other page-like path gets index.html (a path with a file extension is a real 404).
    app.get(`${prefix}/*`, (req, res, next) => {
      if (isApiPath(req.path) || (prefix === "" && req.path.startsWith("/help")) || path.extname(req.path) !== "") return next();
      secure(req, res, () => {
        res.setHeader("Cache-Control", "no-cache");
        res.sendFile(index);
      });
    });
  };
  mount("/help", dirs.webEndpointDir);
  mount("", dirs.consoleDir);
}
