import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig, type Config } from "../../src/config.js";
import { MemoryAuditLog } from "../../src/audit/log.js";
import { createApp, type AppDeps, type AppHandle } from "../../src/app.js";
import { silentLogger } from "../../src/http.js";

export const ORIGIN = "http://localhost:5173";

export function devConfig(extra: Record<string, string> = {}): Config {
  return loadConfig({
    AUTH_MODE: "dev",
    NODE_ENV: "test",
    PORT: "0",
    ALLOWED_ORIGINS: `${ORIGIN},http://localhost:5174`,
    AUDIT_LOG_PATH: join(mkdtempSync(join(tmpdir(), "tassist-")), "audit.jsonl"),
    // The built apps are not served in tests unless a test asks for them.
    CONSOLE_DIST: "/nonexistent/console",
    WEB_ENDPOINT_DIST: "/nonexistent/web-endpoint",
    ...extra,
  });
}

export function oidcConfig(issuer: string, clientId: string, extra: Record<string, string> = {}): Config {
  return loadConfig({
    AUTH_MODE: "oidc",
    NODE_ENV: "test",
    PORT: "0",
    ALLOWED_ORIGINS: ORIGIN,
    CONSOLE_DIST: "/nonexistent/console",
    WEB_ENDPOINT_DIST: "/nonexistent/web-endpoint",
    OIDC_ISSUER_URL: issuer,
    OIDC_CLIENT_ID: clientId,
    OIDC_CLIENT_SECRET: "test-secret",
    OIDC_REDIRECT_URI: `${ORIGIN}/auth/callback`,
    OIDC_ID_TOKEN_ALG: "ES256",
    OIDC_ROLE_MAP: JSON.stringify({ "it-seniors": "senior_technician", "it-techs": "technician", "it-audit": "auditor" }),
    SESSION_SECRET: "s".repeat(48),
    ...extra,
  });
}

export interface TestApp extends AppHandle {
  audit: MemoryAuditLog;
}

export function makeApp(config: Config, extra: Partial<AppDeps> = {}): TestApp {
  const audit = new MemoryAuditLog();
  const h = createApp({ config, audit, logger: silentLogger, quietDevBanner: true, insecureOidc: true, ...extra });
  return Object.assign(h, { audit });
}
