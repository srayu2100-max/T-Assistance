import { describe, expect, it } from "vitest";
import { ConfigError, loadConfig } from "../src/config.js";

const good32 = "x".repeat(40);
const prodBase = {
  NODE_ENV: "production",
  AUTH_MODE: "oidc",
  PUBLIC_URL: "https://support.example.internal",
  ALLOWED_ORIGINS: "https://support.example.internal",
  SESSION_SECRET: good32,
  TURN_SHARED_SECRET: good32,
  OIDC_ISSUER_URL: "https://idp.example.internal",
  OIDC_CLIENT_ID: "c",
  OIDC_CLIENT_SECRET: "s",
  OIDC_REDIRECT_URI: "https://support.example.internal/auth/callback",
  OIDC_ROLE_MAP: '{"it-seniors":"senior_technician"}',
};

describe("loadConfig", () => {
  it("accepts a valid production config", () => {
    const c = loadConfig(prodBase);
    expect(c.production).toBe(true);
    expect(c.authMode).toBe("oidc");
    expect(c.oidc.roleMap["it-seniors"]).toBe("senior_technician");
  });
  it("throws for AUTH_MODE=dev with NODE_ENV=production", () => {
    expect(() => loadConfig({ ...prodBase, AUTH_MODE: "dev" })).toThrow(/not allowed/);
  });
  it("throws for a short SESSION_SECRET in production", () => {
    expect(() => loadConfig({ ...prodBase, SESSION_SECRET: "short" })).toThrow(ConfigError);
  });
  it("throws for a placeholder SESSION_SECRET in production", () => {
    expect(() => loadConfig({ ...prodBase, SESSION_SECRET: "change-me".padEnd(40, "-") })).toThrow(ConfigError);
  });
  it("throws for a placeholder or short TURN_SHARED_SECRET in production", () => {
    expect(() => loadConfig({ ...prodBase, TURN_SHARED_SECRET: "change-me" })).toThrow(ConfigError);
    expect(() => loadConfig({ ...prodBase, TURN_SHARED_SECRET: "" })).toThrow(ConfigError);
  });
  it("throws for an http PUBLIC_URL in production", () => {
    expect(() => loadConfig({ ...prodBase, PUBLIC_URL: "http://support.example.internal" })).toThrow(/https/);
  });
  it("throws for non-https origins and issuer in production", () => {
    expect(() => loadConfig({ ...prodBase, ALLOWED_ORIGINS: "http://x.example" })).toThrow(ConfigError);
    expect(() => loadConfig({ ...prodBase, OIDC_ISSUER_URL: "http://idp.example" })).toThrow(ConfigError);
  });
  it("requires OIDC settings and a role map in oidc mode", () => {
    expect(() => loadConfig({ AUTH_MODE: "oidc" })).toThrow(/OIDC_ISSUER_URL/);
    expect(() => loadConfig({ ...prodBase, OIDC_ROLE_MAP: "{}" })).toThrow(/OIDC_ROLE_MAP/);
    expect(() => loadConfig({ ...prodBase, OIDC_ROLE_MAP: '{"g":"root"}' })).toThrow(/unknown role/);
    expect(() => loadConfig({ ...prodBase, OIDC_ROLE_MAP: "nope" })).toThrow(/JSON/);
  });
  it("allows dev mode outside production with generated secret", () => {
    const c = loadConfig({ AUTH_MODE: "dev" });
    expect(c.authMode).toBe("dev");
    expect(c.sessionSecret.length).toBeGreaterThanOrEqual(32);
    expect(c.allowedOrigins).toContain("http://localhost:5173");
  });
  it("validates numeric settings and bounds the code TTL", () => {
    expect(() => loadConfig({ AUTH_MODE: "dev", SESSION_CODE_TTL_SECONDS: "9999" })).toThrow(ConfigError);
    expect(() => loadConfig({ AUTH_MODE: "dev", PORT: "abc" })).toThrow(ConfigError);
    expect(loadConfig({ AUTH_MODE: "dev", SESSION_CODE_TTL_SECONDS: "900" }).sessionCodeTtlSeconds).toBe(900);
  });
  it("rejects unknown AUTH_MODE", () => {
    expect(() => loadConfig({ AUTH_MODE: "none" })).toThrow(ConfigError);
  });
});
