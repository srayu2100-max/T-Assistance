import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ConfigError, chooseConfigFile, isDevMode, loadAgentConfig, resolveHelperPath, signalUrl } from "../src/config.js";

const load = (file: unknown, env: Record<string, string | undefined> = {}) => loadAgentConfig({ fileContents: file, env, home: "/home/u" });

describe("helperPath (design D1)", () => {
  it("defaults to null, accepts only an absolute path, and is never read from the environment", () => {
    expect(load({ serverUrl: "https://a.example.com" }).helperPath).toBeNull();
    expect(load({ serverUrl: "https://a.example.com", helperPath: "C:\\Program Files\\T-Assistance\\ta-helper.exe" }).helperPath).toMatch(/ta-helper\.exe$/);
    expect(load({ serverUrl: "https://a.example.com", helperPath: "/opt/t-assistance/ta-helper" }).helperPath).toBe("/opt/t-assistance/ta-helper");
    for (const bad of ["ta-helper.exe", "./ta-helper", "..\\ta-helper.exe", 5, ""]) {
      expect(() => load({ serverUrl: "https://a.example.com", helperPath: bad })).toThrow(ConfigError);
    }
    const env = { TASSIST_HELPER_PATH: "/tmp/evil" };
    expect(load({ serverUrl: "https://a.example.com" }, env).helperPath).toBeNull();
  });
  it("resolves next to agent.config.json when not configured", () => {
    expect(resolveHelperPath({ helperPath: null }, "C:\\Program Files\\T-Assistance\\agent.config.json", "win32")).toBe("C:\\Program Files\\T-Assistance\\ta-helper.exe");
    expect(resolveHelperPath({ helperPath: null }, "/opt/ta/agent.config.json", "linux")).toBe("/opt/ta/ta-helper");
    expect(resolveHelperPath({ helperPath: "D:\\x\\ta-helper.exe" }, "C:\\a\\agent.config.json", "win32")).toBe("D:\\x\\ta-helper.exe");
  });
});

describe("loadAgentConfig", () => {
  it("accepts https and defaults requireSas to true", () => {
    const c = load({ serverUrl: "https://support.example.com/" });
    expect(c).toMatchObject({ serverUrl: "https://support.example.com", requireSas: true, downloadDir: null });
    expect(signalUrl(c.serverUrl)).toBe("wss://support.example.com/signal");
  });
  it("is strict by default: a plain environment (no NODE_ENV, nothing set) refuses every development shortcut (review M2)", () => {
    expect(isDevMode({})).toBe(false);
    expect(isDevMode({ NODE_ENV: "development" })).toBe(false);
    expect(isDevMode({ TASSIST_DEV: "true" })).toBe(false);
    expect(() => load({ serverUrl: "http://localhost:8080" }, {})).toThrow(ConfigError);
    expect(() => load({ serverUrl: "https://a.example.com" }, { TASSIST_SERVER_URL: "https://evil.example.com" })).toThrow(/TASSIST_SERVER_URL/);
    expect(() => load({ serverUrl: "https://a.example.com", requireSas: false }, {})).toThrow(ConfigError);
    expect(load({ serverUrl: "https://a.example.com" }, {}).dev).toBe(false);
  });
  it("development mode needs TASSIST_DEV=1, is ignored under NODE_ENV=production, and only allows loopback servers", () => {
    const dev = { TASSIST_DEV: "1" };
    expect(isDevMode({ ...dev, NODE_ENV: "production" })).toBe(false);
    expect(() => load({ serverUrl: "http://localhost:8080" }, { ...dev, NODE_ENV: "production" })).toThrow(ConfigError);
    expect(load({ serverUrl: "http://localhost:8080" }, dev)).toMatchObject({ serverUrl: "http://localhost:8080", dev: true });
    expect(load({ serverUrl: "http://127.0.0.1:8080" }, dev).serverUrl).toBe("http://127.0.0.1:8080");
    expect(load({ serverUrl: "https://localhost:8443" }, dev).serverUrl).toBe("https://localhost:8443");
    // setting the variable can never point the agent at someone else's server
    expect(() => load({ serverUrl: "https://a.example.com" }, dev)).toThrow(/only talks to/);
    expect(() => load({ serverUrl: "http://192.168.1.5" }, dev)).toThrow(ConfigError);
    expect(() => load({ serverUrl: "https://a.example.com" }, { ...dev, TASSIST_SERVER_URL: "https://evil.example.com" })).toThrow(ConfigError);
  });
  it("--config is refused unless development mode is on", () => {
    expect(chooseConfigFile(["node", "main.js"], {}, "/opt/agent/agent.config.json")).toBe("/opt/agent/agent.config.json");
    expect(() => chooseConfigFile(["node", "main.js", "--config", "/tmp/x.json"], {}, "/d")).toThrow(/--config is not accepted/);
    expect(() => chooseConfigFile(["node", "main.js", "--config", "/tmp/x.json"], { NODE_ENV: "development" }, "/d")).toThrow(ConfigError);
    expect(() => chooseConfigFile(["node", "main.js", "--config", "/tmp/x.json"], { TASSIST_DEV: "1", NODE_ENV: "production" }, "/d")).toThrow(ConfigError);
    expect(chooseConfigFile(["node", "main.js", "--config", "/tmp/x.json"], { TASSIST_DEV: "1" }, "/d")).toBe("/tmp/x.json");
  });
  it("rejects other schemes, credentials and garbage", () => {
    for (const u of ["ftp://x", "ws://localhost", "https://u:p@x.com", "nonsense", ""]) expect(() => load({ serverUrl: u })).toThrow(ConfigError);
  });
  it("honours TASSIST_SERVER_URL in development mode only (loopback)", () => {
    expect(load({ serverUrl: "http://localhost:1" }, { TASSIST_DEV: "1", TASSIST_SERVER_URL: "http://localhost:9" }).serverUrl).toBe("http://localhost:9");
  });
  it("requireSas:false is a development-only setting", () => {
    expect(load({ serverUrl: "http://localhost:1", requireSas: false }, { TASSIST_DEV: "1" }).requireSas).toBe(false);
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
