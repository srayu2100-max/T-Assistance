import { defaultStaticDirs } from "./static.js";
import { randomBytes } from "node:crypto";
import { LIMITS, type UserRole } from "@t-assistance/protocol";

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConfigError";
  }
}

export interface OidcConfig {
  issuerUrl: string;
  clientId: string;
  clientSecret: string;
  redirectUri: string;
  groupsClaim: string;
  roleMap: Record<string, UserRole>;
  teamPrefix: string;
  requiredAmr?: string;
  extraScopes: string[];
  /** Expected alg of ID tokens. */
  idTokenAlg: string;
}

export interface Config {
  nodeEnv: string;
  production: boolean;
  port: number;
  publicUrl: string;
  allowedOrigins: string[];
  authMode: "oidc" | "dev";
  oidc: OidcConfig;
  sessionSecret: string;
  sessionCodeTtlSeconds: number;
  sessionMaxHours: number;
  auditLogPath: string;
  /** Built apps served by the service (CONSOLE_DIST, WEB_ENDPOINT_DIST); default: the monorepo build output. */
  consoleDir?: string;
  webEndpointDir?: string;
  turnUrls: string[];
  turnSharedSecret: string;
  trustProxy?: number;
  version: string;
}

type Env = Record<string, string | undefined>;

const WEAK = /change-me|changeme|example|password|secret$/i;

function int(env: Env, name: string, def: number, min: number, max: number): number {
  const raw = env[name];
  if (raw === undefined || raw === "") return def;
  if (!/^\d+$/.test(raw.trim())) throw new ConfigError(`${name} must be an integer`);
  const n = Number(raw);
  if (n < min || n > max) throw new ConfigError(`${name} must be between ${min} and ${max}`);
  return n;
}

function list(raw: string | undefined): string[] {
  return (raw ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

function parseRoleMap(raw: string | undefined): Record<string, UserRole> {
  if (!raw) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new ConfigError("OIDC_ROLE_MAP must be valid JSON");
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new ConfigError('OIDC_ROLE_MAP must be a JSON object like {"group":"role"}');
  }
  const out: Record<string, UserRole> = {};
  for (const [group, role] of Object.entries(parsed)) {
    if (role !== "technician" && role !== "senior_technician" && role !== "auditor") {
      throw new ConfigError(`OIDC_ROLE_MAP: unknown role for group "${group}"`);
    }
    out[group] = role;
  }
  return out;
}

function origin(value: string, name: string): string {
  let u: URL;
  try {
    u = new URL(value);
  } catch {
    throw new ConfigError(`${name}: "${value}" is not a URL`);
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") throw new ConfigError(`${name}: unsupported scheme`);
  return u.origin;
}

/**
 * Parses and validates the environment (design 4.6). Throws ConfigError; the
 * entry point turns that into a fatal log line and exit code 1 before listening.
 */
export function loadConfig(env: Env = process.env): Config {
  const nodeEnv = env.NODE_ENV ?? "development";
  const production = nodeEnv === "production";

  const authModeRaw = env.AUTH_MODE ?? "oidc";
  if (authModeRaw !== "oidc" && authModeRaw !== "dev") {
    throw new ConfigError('AUTH_MODE must be "oidc" or "dev"');
  }
  const authMode = authModeRaw;
  if (authMode === "dev" && production) {
    throw new ConfigError("AUTH_MODE=dev is not allowed when NODE_ENV=production");
  }

  const port = int(env, "PORT", 8080, 0, 65535);
  const publicUrl = (env.PUBLIC_URL ?? "http://localhost:8080").replace(/\/+$/, "");
  const publicOrigin = origin(publicUrl, "PUBLIC_URL");
  if (production && !publicUrl.startsWith("https://")) {
    throw new ConfigError("PUBLIC_URL must be https in production");
  }

  const originsRaw = list(env.ALLOWED_ORIGINS);
  const allowedOrigins = (
    originsRaw.length > 0
      ? originsRaw
      : production
        ? []
        : ["http://localhost:5173", "http://localhost:5174", publicOrigin]
  ).map((o) => origin(o, "ALLOWED_ORIGINS"));
  if (production) {
    if (allowedOrigins.length === 0) throw new ConfigError("ALLOWED_ORIGINS is required in production");
    if (allowedOrigins.some((o) => !o.startsWith("https://"))) {
      throw new ConfigError("ALLOWED_ORIGINS must all be https in production");
    }
  }

  let sessionSecret = env.SESSION_SECRET ?? "";
  if (production) {
    if (Buffer.byteLength(sessionSecret) < 32 || WEAK.test(sessionSecret)) {
      throw new ConfigError("SESSION_SECRET must be at least 32 bytes and not a placeholder in production");
    }
  } else if (sessionSecret === "" || Buffer.byteLength(sessionSecret) < 32) {
    // Development only: an ephemeral secret (sealed cookies do not survive a restart).
    sessionSecret = randomBytes(32).toString("base64url");
  }

  const turnSharedSecret = env.TURN_SHARED_SECRET ?? "";
  if (production && (Buffer.byteLength(turnSharedSecret) < 32 || WEAK.test(turnSharedSecret))) {
    throw new ConfigError("TURN_SHARED_SECRET must be at least 32 bytes and not a placeholder in production");
  }

  const oidc: OidcConfig = {
    issuerUrl: env.OIDC_ISSUER_URL ?? "",
    clientId: env.OIDC_CLIENT_ID ?? "",
    clientSecret: env.OIDC_CLIENT_SECRET ?? "",
    redirectUri: env.OIDC_REDIRECT_URI ?? "",
    groupsClaim: env.OIDC_GROUPS_CLAIM || "groups",
    roleMap: parseRoleMap(env.OIDC_ROLE_MAP),
    teamPrefix: env.OIDC_TEAM_PREFIX ?? "tassist-team-",
    requiredAmr: env.OIDC_REQUIRED_AMR || undefined,
    extraScopes: list(env.OIDC_EXTRA_SCOPES?.replace(/\s+/g, ",")),
    idTokenAlg: env.OIDC_ID_TOKEN_ALG || "RS256",
  };
  if (authMode === "oidc") {
    for (const [k, v] of [
      ["OIDC_ISSUER_URL", oidc.issuerUrl],
      ["OIDC_CLIENT_ID", oidc.clientId],
      ["OIDC_CLIENT_SECRET", oidc.clientSecret],
      ["OIDC_REDIRECT_URI", oidc.redirectUri],
    ] as const) {
      if (!v) throw new ConfigError(`${k} is required when AUTH_MODE=oidc`);
    }
    origin(oidc.issuerUrl, "OIDC_ISSUER_URL");
    origin(oidc.redirectUri, "OIDC_REDIRECT_URI");
    if (Object.keys(oidc.roleMap).length === 0) {
      throw new ConfigError("OIDC_ROLE_MAP must map at least one group to a role");
    }
    if (production && !oidc.issuerUrl.startsWith("https://")) {
      throw new ConfigError("OIDC_ISSUER_URL must be https in production");
    }
  }

  const trustProxyRaw = env.TRUST_PROXY;
  const trustProxy = trustProxyRaw ? int(env, "TRUST_PROXY", 1, 1, 10) : undefined;

  return {
    nodeEnv,
    production,
    port,
    publicUrl,
    allowedOrigins,
    authMode,
    oidc,
    sessionSecret,
    sessionCodeTtlSeconds: int(env, "SESSION_CODE_TTL_SECONDS", LIMITS.defaultCodeTtlSeconds, 30, LIMITS.maxCodeTtlSeconds),
    sessionMaxHours: int(env, "SESSION_MAX_HOURS", LIMITS.defaultSessionMaxHours, 1, 24),
    auditLogPath: env.AUDIT_LOG_PATH || "./data/audit.jsonl",
    consoleDir: env.CONSOLE_DIST || defaultStaticDirs().consoleDir,
    webEndpointDir: env.WEB_ENDPOINT_DIST || defaultStaticDirs().webEndpointDir,
    turnUrls: list(env.TURN_URLS),
    turnSharedSecret,
    trustProxy,
    version: "0.1.0",
  };
}
