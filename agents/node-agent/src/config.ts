import { readFileSync, existsSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve, sep, win32 } from "node:path";
import { ALL_CAPABILITIES, LIMITS, type Capability } from "@t-assistance/protocol";

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConfigError";
  }
}

export interface AgentConfig {
  /** True only for a development run (see isDevMode); false is the default everywhere else. */
  dev: boolean;
  /** Base URL of the session service, e.g. https://support.example.internal */
  serverUrl: string;
  /** `ws` (T-Assistance's own service) or `talio` (the talio-tassist function). */
  transport: "ws" | "talio";
  /**
   * The company's tenant key. With the talio transport it is optional (a downloaded support app has none baked in: it joins with its
   * one-time link, then remembers the company in state.json; design v2-ways-to-help D-W6). Without it and without a saved
   * tenant, the code prompt cannot be used and the agent points to /help.
   */
  tenant?: string;
  requireSas: boolean;
  maxFileBytes: number;
  /** Absolute directory for received files; null = ~/Downloads/T-Assistance. */
  downloadDir: string | null;
  /**
   * Absolute path of `ta-helper` (design D1). Read only from this file, never from PATH or the environment.
   * null = `ta-helper(.exe)` next to agent.config.json, where IT installs it.
   */
  helperPath: string | null;
  /**
   * Service mode on an enrolled company computer (design D4). Read ONLY from this file, which only an administrator or root can write;
   * the server never changes it. Absent = this agent cannot run as a service.
   */
  unattended?: UnattendedConfig;
}

export interface UnattendedConfig {
  /** The local cap: the most any unattended session may ever be given, whatever the server's policy says. */
  maxCaps: Capability[];
  /** false = nobody-present sessions are always refused on this computer, whatever the server's policy says. */
  allowWhenNobody: boolean;
  /** The project's public (anon) key for the Realtime doorbell. Public by design. Also read from enrol.json. */
  anonKey?: string;
  /** IANA time zone for the policy hours as seen by this computer (default: the computer's own). */
  timeZone?: string;
  /** Development only: the Realtime websocket URL (loopback ws://). In production it is derived from the function URL. */
  realtimeUrl?: string;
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

/**
 * Development mode is OFF unless `TASSIST_DEV=1` is set, and it is never honoured when NODE_ENV=production.
 * The employee's NODE_ENV is NOT what makes the agent safe: an employee starts the agent without setting
 * anything, and that must give the strict behaviour. Dev mode exists for developers only, and even then it
 * only talks to a loopback server (see validateServerUrl), so setting the variable can never point the
 * agent at someone else's server. IT does not ship or document the variable for employees.
 */
export function isDevMode(env: Record<string, string | undefined> = process.env): boolean {
  return env.TASSIST_DEV === "1" && env.NODE_ENV !== "production";
}

/** Throws unless the URL is https; in development mode only loopback hosts are allowed (http or https). */
export function validateServerUrl(raw: string, production: boolean): URL {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new ConfigError(`serverUrl is not a valid URL: ${raw}`);
  }
  if (u.username || u.password) throw new ConfigError("serverUrl must not contain credentials");
  if (!production && !LOOPBACK.has(u.hostname)) throw new ConfigError("development mode only talks to localhost, 127.0.0.1 or ::1");
  if (u.protocol === "https:") return u;
  if (u.protocol === "http:") {
    if (production) throw new ConfigError("serverUrl must be https");
    return u;
  }
  throw new ConfigError("serverUrl must use https");
}

/**
 * Load agent.config.json (installed by IT next to the agent). Production is the default: TASSIST_SERVER_URL,
 * requireSas:false and http:// are refused unless development mode is on explicitly (isDevMode), and dev
 * mode itself only allows loopback servers.
 */
export function loadAgentConfig(opts: LoadConfigOptions = {}): AgentConfig {
  const env = opts.env ?? process.env;
  const dev = isDevMode(env);
  const production = !dev;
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
  const known = new Set(["serverUrl", "requireSas", "maxFileBytes", "downloadDir", "transport", "tenant", "helperPath", "unattended"]);
  for (const k of Object.keys(file)) if (!known.has(k)) throw new ConfigError(`unknown setting "${k}" in agent.config.json`);

  let serverUrl = typeof file.serverUrl === "string" ? file.serverUrl : "";
  const override = env.TASSIST_SERVER_URL;
  if (override) {
    if (production) throw new ConfigError("TASSIST_SERVER_URL is not accepted; set serverUrl in agent.config.json (IT installs it next to the agent)");
    serverUrl = override;
  }
  if (!serverUrl) throw new ConfigError("serverUrl is not configured");
  const url = validateServerUrl(serverUrl, production);

  const requireSas = file.requireSas === undefined ? true : file.requireSas;
  if (typeof requireSas !== "boolean") throw new ConfigError("requireSas must be true or false");
  if (production && requireSas === false) throw new ConfigError("requireSas cannot be disabled");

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
  let helperPath: string | null = null;
  if (file.helperPath !== undefined && file.helperPath !== null) {
    if (typeof file.helperPath !== "string" || file.helperPath.includes("\0") || !(isAbsolute(file.helperPath) || win32.isAbsolute(file.helperPath))) {
      throw new ConfigError("helperPath must be an absolute path or null");
    }
    helperPath = file.helperPath;
  }
  const transport = file.transport === undefined || file.transport === "ws" ? "ws" : file.transport === "talio" ? "talio" : null;
  if (!transport) throw new ConfigError('transport must be "ws" or "talio"');
  let tenant: string | undefined;
  if (transport === "talio") {
    if (file.tenant !== undefined) {
      if (typeof file.tenant !== "string" || !/^[A-Za-z2-7]{16}$/.test(file.tenant)) throw new ConfigError("tenant must be the company's 16 character key when it is set");
      tenant = file.tenant;
    }
  } else if (file.tenant !== undefined) throw new ConfigError("tenant is only used with transport talio");
  let unattended: UnattendedConfig | undefined;
  if (file.unattended !== undefined) {
    if (transport !== "talio") throw new ConfigError("unattended is only used with transport talio");
    // The tenant key says which company this computer belongs to: a service that could enrol with any company's file would be one stolen enrol.json away from joining a stranger's server account.
    if (!tenant) throw new ConfigError("unattended needs the company's 16 character tenant key in agent.config.json");
    unattended = parseUnattended(file.unattended, production);
  }
  return { dev, serverUrl: url.origin + url.pathname.replace(/\/+$/, ""), transport, ...(tenant ? { tenant } : {}), requireSas, maxFileBytes, downloadDir, helperPath, ...(unattended ? { unattended } : {}) };
}

/** The `unattended` block of agent.config.json. Strict: an unknown setting or a bad value is an error, never silently ignored. */
export function parseUnattended(raw: unknown, production: boolean): UnattendedConfig {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw new ConfigError("unattended must be an object");
  const o = raw as Record<string, unknown>;
  for (const k of Object.keys(o)) if (!["maxCaps", "allowWhenNobody", "anonKey", "timeZone", "realtimeUrl"].includes(k)) throw new ConfigError(`unknown setting "unattended.${k}" in agent.config.json`);
  if (!Array.isArray(o.maxCaps) || o.maxCaps.some((c) => typeof c !== "string" || !(ALL_CAPABILITIES as readonly string[]).includes(c))) throw new ConfigError("unattended.maxCaps must be a list of capability names");
  if (typeof o.allowWhenNobody !== "boolean") throw new ConfigError("unattended.allowWhenNobody must be true or false");
  const out: UnattendedConfig = { maxCaps: [...new Set(o.maxCaps as Capability[])], allowWhenNobody: o.allowWhenNobody };
  if (o.anonKey !== undefined) {
    if (typeof o.anonKey !== "string" || !/^[A-Za-z0-9._-]{20,2048}$/.test(o.anonKey)) throw new ConfigError("unattended.anonKey is not a valid public key");
    out.anonKey = o.anonKey;
  }
  if (o.timeZone !== undefined) {
    if (typeof o.timeZone !== "string") throw new ConfigError("unattended.timeZone must be a time zone name");
    try {
      new Intl.DateTimeFormat("en", { timeZone: o.timeZone });
    } catch {
      throw new ConfigError("unattended.timeZone is not a known time zone");
    }
    out.timeZone = o.timeZone;
  }
  if (o.realtimeUrl !== undefined) {
    if (production) throw new ConfigError("unattended.realtimeUrl is only accepted in a development run");
    if (typeof o.realtimeUrl !== "string" || !/^wss?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?(\/|$)/.test(o.realtimeUrl)) throw new ConfigError("unattended.realtimeUrl must be a loopback ws:// URL");
    out.realtimeUrl = o.realtimeUrl;
  }
  return out;
}

/** ws(s):// URL of the signaling endpoint. */
export function signalUrl(serverUrl: string): string {
  return serverUrl.replace(/^http/, "ws") + "/signal";
}

/** Where the helper is: the configured absolute path, else next to agent.config.json. */
export function resolveHelperPath(config: Pick<AgentConfig, "helperPath">, configFile: string, platform: NodeJS.Platform = process.platform): string {
  if (config.helperPath) return config.helperPath;
  const dir = platform === "win32" ? win32.dirname(configFile) : dirname(configFile);
  return (platform === "win32" ? win32.join : join)(dir, platform === "win32" ? "ta-helper.exe" : "ta-helper");
}

export function defaultDownloadDir(home: string): string {
  return join(home, "Downloads", "T-Assistance");
}

/**
 * Which config file to read. `--config <path>` is a development convenience: it is refused unless development
 * mode is on, so an employee cannot be talked into pointing the agent at a file someone else prepared.
 */
export function chooseConfigFile(argv: readonly string[], env: Record<string, string | undefined>, defaultFile: string): string {
  const i = argv.indexOf("--config");
  if (i < 0) return defaultFile;
  if (!isDevMode(env)) throw new ConfigError("--config is not accepted; IT installs agent.config.json next to the agent.");
  const f = argv[i + 1];
  if (!f) throw new ConfigError("--config needs a file path");
  return f;
}
