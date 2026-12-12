import type { Technician } from "@t-assistance/protocol";
import type { Config } from "../config.js";
import type { Logger } from "../http.js";

/** Fixed dev users (design 4.1). Only reachable when AUTH_MODE=dev. */
export const DEV_USERS: readonly Technician[] = [
  { id: "dev:alice", displayName: "Alice (technician)", email: "alice@dev.invalid", department: "IT Support", teams: ["helpdesk"], roles: ["technician"] },
  { id: "dev:bob", displayName: "Bob (senior technician)", email: "bob@dev.invalid", department: "IT Support", teams: ["helpdesk"], roles: ["senior_technician"] },
  { id: "dev:carol", displayName: "Carol (senior technician)", email: "carol@dev.invalid", department: "IT Infrastructure", teams: ["infra"], roles: ["senior_technician"] },
  { id: "dev:dave", displayName: "Dave (auditor)", email: "dave@dev.invalid", department: "Security", teams: [], roles: ["auditor"] },
  { id: "dev:erin", displayName: "Erin (technician)", email: "erin@dev.invalid", department: "IT Infrastructure", teams: ["infra"], roles: ["technician"] },
];

export function findDevUser(name: string): Technician | undefined {
  return DEV_USERS.find((u) => u.id === `dev:${name}` || u.id === name);
}

/** Defence in depth: loadConfig already refuses this combination. */
export function assertDevModeAllowed(config: Pick<Config, "authMode" | "production">): void {
  if (config.authMode === "dev" && config.production) {
    throw new Error("AUTH_MODE=dev refused: NODE_ENV=production");
  }
}

export const DEV_BANNER = [
  "================================================================",
  "WARNING: DEV LOGIN ENABLED - NOT FOR PRODUCTION",
  "Anyone who can reach this machine's loopback interface can sign in",
  "as a fixed dev user. Set AUTH_MODE=oidc for real deployments.",
  "================================================================",
].join("\n");

/** Print the banner now and every 10 minutes. Returns a stop function. */
export function startDevBanner(write: (text: string) => void = (t) => process.stderr.write(t + "\n"), intervalMs = 10 * 60_000): () => void {
  write(DEV_BANNER);
  const timer = setInterval(() => write(DEV_BANNER), intervalMs);
  timer.unref();
  return () => clearInterval(timer);
}

export function logDevLogin(logger: Logger, userId: string, ip: string): void {
  logger.warn("DEV LOGIN used", { userId, ip });
}
