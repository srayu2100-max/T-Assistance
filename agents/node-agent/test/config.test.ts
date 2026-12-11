import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ConfigError, loadAgentConfig, signalUrl } from "../src/config.js";

const load = (file: unknown, env: Record<string, string | undefined> = {}) => loadAgentConfig({ fileContents: file, env, home: "/home/u" });

describe("loadAgentConfig", () => {
  it("accepts https and defaults requireSas to true", () => {
    const c = load({ serverUrl: "https://support.example.com/" });
    expect(c).toMatchObject({ serverUrl: "https://support.example.com", requireSas: true, downloadDir: null });
    expect(signalUrl(c.serverUrl)).toBe("wss://support.example.com/signal");
  });
  it("allows http only to loopback outside production", () => {
    expect(load({ serverUrl: "http://localhost:8080" }).serverUrl).toBe("http://localhost:8080");
    expect(load({ serverUrl: "http://127.0.0.1:8080" }).serverUrl).toBe("http://127.0.0.1:8080");
    expect(() => load({ serverUrl: "http://support.example.com" })).toThrow(ConfigError);
    expect(() => load({ serverUrl: "http://192.168.1.5" })).toThrow(ConfigError);
    expect(() => load({ serverUrl: "http://localhost:8080" }, { NODE_ENV: "production" })).toThrow(ConfigError);
  });
  it("rejects other schemes, credentials and garbage", () => {
    for (const u of ["ftp://x", "ws://localhost", "https://u:p@x.com", "nonsense", ""]) expect(() => load({ serverUrl: u })).toThrow(ConfigError);
  });
  it("honours TASSIST_SERVER_URL outside production only", () => {
    expect(load({ serverUrl: "https://a.example.com" }, { TASSIST_SERVER_URL: "http://localhost:9" }).serverUrl).toBe("http://localhost:9");
    expect(() => load({ serverUrl: "https://a.example.com" }, { NODE_ENV: "production", TASSIST_SERVER_URL: "https://evil.example.com" })).toThrow(/production/);
  });
  it("cannot disable SAS in production", () => {
    expect(load({ serverUrl: "https://a.example.com", requireSas: false }).requireSas).toBe(false);
    expect(() => load({ serverUrl: "https://a.example.com", requireSas: false }, { NODE_ENV: "production" })).toThrow(ConfigError);
  });
  it("rejects unknown keys and bad limits", () => {
    expect(() => load({ serverUrl: "https://a.example.com", extra: 1 })).toThrow(/unknown/);
    expect(() => load({ serverUrl: "https://a.example.com", maxFileBytes: 0 })).toThrow(ConfigError);
    expect(() => load({ serverUrl: "https://a.example.com", maxFileBytes: 2 ** 40 })).toThrow(ConfigError);
    expect(() => load({ serverUrl: "https://a.example.com", maxFileBytes: 1.5 })).toThrow(ConfigError);
  });
  it("downloadDir must be inside home", () => {
    expect(load({ serverUrl: "https://a.example.com", downloadDir: "/home/u/Recv" }).downloadDir).toBe("/home/u/Recv");
    expect(() => load({ serverUrl: "https://a.example.com", downloadDir: "/etc" })).toThrow(ConfigError);
    expect(() => load({ serverUrl: "https://a.example.com", downloadDir: "/home/u" })).toThrow(ConfigError);
    expect(() => load({ serverUrl: "https://a.example.com", downloadDir: "rel" })).toThrow(ConfigError);
    expect(() => load({ serverUrl: "https://a.example.com", downloadDir: "/home/u/../x" })).toThrow(ConfigError);
  });
  it("reads a file from disk", () => {
    const d = mkdtempSync(join(tmpdir(), "ta-cfg-"));
    try {
      const f = join(d, "agent.config.json");
      writeFileSync(f, JSON.stringify({ serverUrl: "https://a.example.com" }));
      expect(loadAgentConfig({ file: f, env: {} }).serverUrl).toBe("https://a.example.com");
      writeFileSync(f, "{not json");
      expect(() => loadAgentConfig({ file: f, env: {} })).toThrow(ConfigError);
    } finally {
      rmSync(d, { recursive: true, force: true });
    }
  });
  it("requires a server url", () => {
    expect(() => load({})).toThrow(/not configured/);
  });
});
