import { createHmac } from "node:crypto";
import { LIMITS, type IceServersResponse } from "@t-assistance/protocol";
import type { Config } from "./config.js";

/**
 * coturn "use-auth-secret" REST credentials: username = "<expiry-unix>:<id>",
 * credential = base64(HMAC-SHA1(secret, username)). Valid for 10 minutes.
 * With no TURN_URLS configured (local dev) the list is empty and WebRTC uses host candidates.
 */
export function buildIceServers(config: Pick<Config, "turnUrls" | "turnSharedSecret">, id: string, nowMs: number): IceServersResponse {
  const expiresAtMs = nowMs + LIMITS.turnCredentialTtlSeconds * 1000;
  const expiresAt = new Date(expiresAtMs).toISOString();
  if (config.turnUrls.length === 0 || !config.turnSharedSecret) return { iceServers: [], expiresAt };
  const username = `${Math.floor(expiresAtMs / 1000)}:${id}`;
  const credential = createHmac("sha1", config.turnSharedSecret).update(username).digest("base64");
  return { iceServers: [{ urls: config.turnUrls, username, credential }], expiresAt };
}
