import { readFileSync, existsSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve, sep } from "node:path";
import { LIMITS } from "@t-assistance/protocol";

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConfigError";
  }
}

export interface AgentConfig {
  /** Base URL of the session service, e.g. https://support.example.internal */
  serverUrl: string;
  requireSas: boolean;
  maxFileBytes: number;
  /** Absolute directory for received files; null = ~/Downloads/T-Assistance. */
  downloadDir: string | null;
}

export interface LoadConfigOptions {
  /** Path of agent.config.json. */
  file?: string;
  env?: Record<string, string | undefined>;
  home?: string;
  /** Test hook: pre-parsed file contents. */
  fileContents?: unknown;
}

const LOOPBACK = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);

/** Throws unless the URL is https, or http to a loopback host outside production. */
export function validateServerUrl(raw: string, production: boolean): URL {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new ConfigError(`serverUrl is not a valid URL: ${raw}`);
  }
  if (u.username || u.password) throw new ConfigError("serverUrl must not contain credentials");
  if (u.protocol === "https:") return u;
  if (u.protocol === "http:") {
    if (production) throw new ConfigError("serverUrl must be https in production");
    if (!LOOPBACK.has(u.hostname)) throw new ConfigError("http:// is only allowed for localhost, 127.0.0.1 or ::1");
    return u;
  }
  throw new ConfigError("serverUrl must use https");
}

/**
 * Load agent.config.json (installed by IT next to the agent). TASSIST_SERVER_URL
 * may override the server only outside production; in production its presence is an error.
 */
export function loadAgentConfig(opts: LoadConfigOptions = {}): AgentConfig {
  const env = opts.env ?? process.env;
  const production = env.NODE_ENV === "production";
  let file: Record<string, unknown> = {};
  if (opts.fileContents !== undefined) {
    file = opts.fileContents as Record<string, unknown>;
  } else if (opts.file && existsSync(opts.file)) {
    try {
      file = JSON.parse(readFileSync(opts.file, "utf8")) as Record<string, unknown>;
    } catch {
      throw new ConfigError(`${opts.file} is not valid JSON`);
    }
  }
  if (typeof file !== "object" || file === null || Array.isArray(file)) throw new ConfigError("agent.config.json must be an object");
  const known = new Set(["serverUrl", "requireSas", "maxFileBytes", "downloadDir"]);
  for (const k of Object.keys(file)) if (!known.has(k)) throw new ConfigError(`unknown setting "${k}" in agent.config.json`);

  let serverUrl = typeof file.serverUrl === "string" ? file.serverUrl : "";
  const override = env.TASSIST_SERVER_URL;
  if (override) {
    if (production) throw new ConfigError("TASSIST_SERVER_URL is not honoured in production; set serverUrl in agent.config.json");
    serverUrl = override;
  }
  if (!serverUrl) throw new ConfigError("serverUrl is not configured");
  const url = validateServerUrl(serverUrl, production);

  const requireSas = file.requireSas === undefined ? true : file.requireSas;
  if (typeof requireSas !== "boolean") throw new ConfigError("requireSas must be true or false");
  if (production && requireSas === false) throw new ConfigError("requireSas cannot be disabled in production");

  const maxFileBytes = file.maxFileBytes === undefined ? LIMITS.defaultMaxFileBytes : file.maxFileBytes;
  if (typeof maxFileBytes !== "number" || !Number.isInteger(maxFileBytes) || maxFileBytes < 1 || maxFileBytes > LIMITS.hardMaxFileBytes) {
    throw new ConfigError(`maxFileBytes must be an integer between 1 and ${LIMITS.hardMaxFileBytes}`);
  }

  let downloadDir: string | null = null;
  if (file.downloadDir !== undefined && file.downloadDir !== null) {
    if (typeof file.downloadDir !== "string" || !isAbsolute(file.downloadDir)) throw new ConfigError("downloadDir must be an absolute path or null");
    const home = resolve(opts.home ?? homedir());
    const dir = resolve(file.downloadDir);
    if (!(dir === home || dir.startsWith(home + sep)) || dir === home) throw new ConfigError("downloadDir must be inside the user's home directory");
    downloadDir = dir;
  }
  return { serverUrl: url.origin + url.pathname.replace(/\/+$/, ""), requireSas, maxFileBytes, downloadDir };
}

/** ws(s):// URL of the signaling endpoint. */
export function signalUrl(serverUrl: string): string {
  return serverUrl.replace(/^http/, "ws") + "/signal";
}

export function defaultDownloadDir(home: string): string {
  return join(home, "Downloads", "T-Assistance");
}
