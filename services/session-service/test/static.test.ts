import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import request from "supertest";
import { afterEach, describe, expect, it } from "vitest";
import { devConfig, makeApp, type TestApp } from "./helpers/env.js";
import { contentSecurityPolicy } from "../src/static.js";

let app: TestApp | undefined;
afterEach(async () => {
  await app?.close();
  app = undefined;
});

function builtApps() {
  const root = mkdtempSync(join(tmpdir(), "tassist-static-"));
  const consoleDir = join(root, "console");
  const helpDir = join(root, "help");
  for (const [dir, name] of [[consoleDir, "console"], [helpDir, "help"]] as const) {
    mkdirSync(join(dir, "assets"), { recursive: true });
    writeFileSync(join(dir, "index.html"), `<!doctype html><title>${name}</title><script type="module" src="/assets/app-abc123.js"></script>`);
    writeFileSync(join(dir, "assets", "app-abc123.js"), `console.log("${name}")`);
    writeFileSync(join(dir, "favicon.svg"), "<svg xmlns='http://www.w3.org/2000/svg'/>");
  }
  return { consoleDir, helpDir };
}

describe("serving the built console at / and the web endpoint at /help/ (audit H1)", () => {
  it("serves each app, caches hashed assets for good and revalidates pages", async () => {
    const { consoleDir, helpDir } = builtApps();
    app = makeApp(devConfig({ CONSOLE_DIST: consoleDir, WEB_ENDPOINT_DIST: helpDir }));
    const root = await request(app.server).get("/");
    expect(root.status).toBe(200);
    expect(root.text).toContain("<title>console</title>");
    expect(root.headers["cache-control"]).toBe("no-cache");
    expect(root.headers["content-security-policy"]).toContain("script-src 'self'");
    expect(root.headers["content-security-policy"]).toContain("frame-ancestors 'none'");
    expect(root.headers["x-content-type-options"]).toBe("nosniff");

    const help = await request(app.server).get("/help/");
    expect(help.status).toBe(200);
    expect(help.text).toContain("<title>help</title>");
    expect((await request(app.server).get("/help")).status).toBe(301);

    const asset = await request(app.server).get("/assets/app-abc123.js");
    expect(asset.text).toBe('console.log("console")');
    expect(asset.headers["cache-control"]).toBe("public, max-age=31536000, immutable");
    const helpAsset = await request(app.server).get("/help/assets/app-abc123.js");
    expect(helpAsset.text).toBe('console.log("help")');
    expect(helpAsset.headers["cache-control"]).toContain("immutable");
    expect((await request(app.server).get("/favicon.svg")).headers["cache-control"]).toBe("no-cache");
  });

  it("falls back to index.html only for page-like paths, never for the API or for files", async () => {
    const { consoleDir, helpDir } = builtApps();
    app = makeApp(devConfig({ CONSOLE_DIST: consoleDir, WEB_ENDPOINT_DIST: helpDir }));
    expect((await request(app.server).get("/some/page")).text).toContain("<title>console</title>");
    expect((await request(app.server).get("/help/some/page")).text).toContain("<title>help</title>");
    expect((await request(app.server).get("/missing.js")).status).toBe(404);
    const api = await request(app.server).get("/sessions/unknown/nothing");
    expect(api.headers["content-type"]).toContain("json");
    const authMe = await request(app.server).get("/auth/me");
    expect(authMe.status).toBe(401);
    expect(authMe.headers["content-type"]).toContain("json");
    expect((await request(app.server).get("/health")).body.status).toBe("ok");
    expect((await request(app.server).get("/audit")).headers["content-type"]).toContain("json");
    expect((await request(app.server).post("/anything")).status).toBe(404);
  });

  it("serves nothing when an app has not been built", async () => {
    app = makeApp(devConfig());
    const r = await request(app.server).get("/");
    expect(r.status).toBe(404);
    expect(r.headers["content-type"]).toContain("json");
  });

  it("builds a CSP that allows only the page's own origin, including its signaling WebSocket", () => {
    expect(contentSecurityPolicy("https://support.example.internal")).toContain("connect-src 'self' wss://support.example.internal");
    expect(contentSecurityPolicy("http://localhost:8080")).toContain("ws://localhost:8080");
    expect(contentSecurityPolicy("https://x.example")).not.toMatch(/script-src[^;]*unsafe/);
  });
});
