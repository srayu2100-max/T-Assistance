// Ports and helpers shared by the Playwright config, fixtures and specs. The ports differ from the
// developer defaults (8080, 5173, 5174) so the suite does not collide with a running dev environment.
import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

export const PORTS = { service: 18080, console: 15173, web: 15174, reconnectService: 18081, reconnectConsole: 15175, prod: 18082 };
export const URLS = {
  service: `http://127.0.0.1:${PORTS.service}`,
  console: `http://localhost:${PORTS.console}`,
  web: `http://localhost:${PORTS.web}`,
  /** One origin for everything: the service serves the built console at / and the web endpoint at /help/. */
  prod: `http://127.0.0.1:${PORTS.prod}`,
};

const CANDIDATES = [
  "/usr/bin/google-chrome",
  "/usr/bin/google-chrome-stable",
  "/usr/bin/chromium",
  "/usr/bin/chromium-browser",
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
  "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
];

/** The Chrome to drive, or undefined when none is installed (every spec then skips). */
export function findChrome(): string | undefined {
  const fromEnv = process.env.PLAYWRIGHT_CHROME;
  if (fromEnv === "none") return undefined; // force the "no Chrome" path (used to test the skip)
  if (fromEnv && existsSync(fromEnv)) return fromEnv;
  return CANDIDATES.find((p) => existsSync(p));
}

/** A temp directory shared by the config and the specs through an environment variable. */
export function dataDir(): string {
  if (!process.env.TASSIST_E2E_DATA) process.env.TASSIST_E2E_DATA = mkdtempSync(path.join(tmpdir(), "tassist-e2e-"));
  return process.env.TASSIST_E2E_DATA;
}

export function serviceEnv(port: number, origins: string[], auditPath: string): Record<string, string> {
  return {
    NODE_ENV: "development",
    AUTH_MODE: "dev",
    PORT: String(port),
    PUBLIC_URL: `http://127.0.0.1:${port}`,
    ALLOWED_ORIGINS: origins.join(","),
    AUDIT_LOG_PATH: auditPath,
    SESSION_SECRET: "",
  };
}
