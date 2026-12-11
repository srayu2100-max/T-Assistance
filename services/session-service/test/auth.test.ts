import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import request from "supertest";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { isLoopbackAddress } from "../src/http.js";
import { devConfig, makeApp, oidcConfig, ORIGIN, type TestApp } from "./helpers/env.js";
import { startMockIdp, type MockIdp } from "./helpers/mockIdp.js";

const here = dirname(fileURLToPath(import.meta.url));

describe("OIDC login (mock IdP)", () => {
  let idp: MockIdp;
  let t: TestApp;
  beforeAll(async () => {
    idp = await startMockIdp();
    t = makeApp(oidcConfig(idp.issuer, idp.clientId, { OIDC_REQUIRED_AMR: "" }));
    await t.ready;
  });
  afterAll(async () => {
    await t.close();
    await idp.close();
  });
  beforeEach(() => idp.reset());

  /** Walk the browser flow: /auth/login -> IdP /authorize -> /auth/callback. */
  async function login(agent: ReturnType<typeof request.agent>) {
    const start = await agent.get("/auth/login?returnTo=/sessions");
    expect(start.status).toBe(302);
    const toIdp = await fetch(start.headers.location!, { redirect: "manual" });
    expect(toIdp.status).toBe(302);
    const back = new URL(toIdp.headers.get("location")!);
    return agent.get(back.pathname + back.search);
  }

  it("completes login, maps groups to role and team, and /auth/me returns them", async () => {
    const agent = request.agent(t.app);
    const cb = await login(agent);
    expect(cb.status).toBe(302);
    expect(cb.headers.location).toBe("/sessions");
    const setCookie = (cb.headers["set-cookie"] as unknown as string[]).join(";");
    expect(setCookie).toMatch(/tassist=/);
    expect(setCookie).toMatch(/HttpOnly/i);
    expect(setCookie).toMatch(/SameSite=Strict/i);
    // PKCE S256, state and nonce were all sent to the IdP
    expect(idp.lastAuthorize!.get("code_challenge_method")).toBe("S256");
    expect(idp.lastAuthorize!.get("code_challenge")).toBeTruthy();
    expect(idp.lastAuthorize!.get("state")).toBeTruthy();
    expect(idp.lastAuthorize!.get("nonce")).toBeTruthy();
    const me = await agent.get("/auth/me");
    expect(me.status).toBe(200);
    expect(me.body.user).toMatchObject({
      id: "oidc:u-1001",
      displayName: "Sam Senior",
      email: "sam@example.test",
      roles: ["senior_technician"],
      teams: ["helpdesk"],
    });
    expect(me.body.capabilityCeiling).toEqual(["view", "chat", "sysinfo", "shell", "files_push", "files_pull"]);
    expect(t.audit.types()).toContain("auth_login_succeeded");
  });

  it("reads groups from userinfo when the ID token has none", async () => {
    idp.knobs.groupsViaUserinfo = true;
    const agent = request.agent(t.app);
    const cb = await login(agent);
    expect(cb.status).toBe(302);
    expect((await agent.get("/auth/me")).body.user.roles).toEqual(["senior_technician"]);
  });

  async function expectLoginFails(status: number, reason: string) {
    const before = t.audit.records.length;
    const agent = request.agent(t.app);
    const cb = await login(agent);
    expect(cb.status).toBe(status);
    expect((await agent.get("/auth/me")).status).toBe(401);
    const failed = t.audit.records.slice(before).find((r) => r.event.type === "auth_login_failed");
    expect(failed?.event.detail?.reason).toBe(reason);
  }

  it("fails for a wrong nonce", async () => {
    idp.knobs.nonce = "not-the-nonce";
    await expectLoginFails(302, "oidc_error");
  });
  it("fails for a wrong audience", async () => {
    idp.knobs.aud = "someone-else";
    await expectLoginFails(302, "oidc_error");
  });
  it("fails for an expired ID token", async () => {
    idp.knobs.expOffset = -600;
    await expectLoginFails(302, "oidc_error");
  });
  it("fails for a token signed with an unknown key", async () => {
    idp.knobs.signWithWrongKey = true;
    await expectLoginFails(302, "oidc_error");
  });
  it("rejects a user with no mapped role (403) and audits it", async () => {
    idp.knobs.groups = ["random-group"];
    await expectLoginFails(403, "no_role");
  });
  it("rejects a tampered state", async () => {
    const agent = request.agent(t.app);
    const start = await agent.get("/auth/login");
    const toIdp = await fetch(start.headers.location!, { redirect: "manual" });
    const back = new URL(toIdp.headers.get("location")!);
    back.searchParams.set("state", "forged");
    const cb = await agent.get(back.pathname + back.search);
    expect(cb.status).toBe(302);
    expect(cb.headers.location).toBe("/?login_error=1");
    expect((await agent.get("/auth/me")).status).toBe(401);
  });
  it("rejects a callback without the sealed login cookie", async () => {
    const start = await request(t.app).get("/auth/login");
    const toIdp = await fetch(start.headers.location!, { redirect: "manual" });
    const back = new URL(toIdp.headers.get("location")!);
    const cb = await request(t.app).get(back.pathname + back.search); // no cookie jar
    expect(cb.headers.location).toBe("/?login_error=1");
  });
  it("only honours relative returnTo values", async () => {
    const agent = request.agent(t.app);
    const start = await agent.get("/auth/login?returnTo=//evil.example/x");
    const toIdp = await fetch(start.headers.location!, { redirect: "manual" });
    const back = new URL(toIdp.headers.get("location")!);
    const cb = await agent.get(back.pathname + back.search);
    expect(cb.headers.location).toBe("/");
  });
  it("dev login does not exist in oidc mode", async () => {
    const r = await request(t.app).post("/auth/dev-login").set("Origin", ORIGIN).send({ userId: "alice" });
    expect(r.status).toBe(404);
    expect((await request(t.app).get("/auth/config")).body).toEqual({ mode: "oidc" });
  });
});

describe("OIDC required amr", () => {
  let idp: MockIdp;
  let t: TestApp;
  beforeAll(async () => {
    idp = await startMockIdp();
    t = makeApp(oidcConfig(idp.issuer, idp.clientId, { OIDC_REQUIRED_AMR: "mfa" }));
    await t.ready;
  });
  afterAll(async () => {
    await t.close();
    await idp.close();
  });
  async function run() {
    const agent = request.agent(t.app);
    const start = await agent.get("/auth/login");
    const toIdp = await fetch(start.headers.location!, { redirect: "manual" });
    const back = new URL(toIdp.headers.get("location")!);
    return { agent, cb: await agent.get(back.pathname + back.search) };
  }
  it("rejects when amr lacks the required value", async () => {
    idp.reset();
    idp.knobs.amr = ["pwd"];
    const { agent, cb } = await run();
    expect(cb.status).toBe(403);
    expect((await agent.get("/auth/me")).status).toBe(401);
    expect(t.audit.records.at(-1)!.event.detail?.reason).toBe("amr_missing");
  });
  it("rejects when amr is absent", async () => {
    idp.reset();
    const { cb } = await run();
    expect(cb.status).toBe(403);
  });
  it("accepts when amr contains it", async () => {
    idp.reset();
    idp.knobs.amr = ["pwd", "mfa"];
    const { agent, cb } = await run();
    expect(cb.status).toBe(302);
    expect((await agent.get("/auth/me")).status).toBe(200);
  });
});

describe("dev login", () => {
  let t: TestApp;
  beforeEach(() => {
    t = makeApp(devConfig());
  });
  afterEach(async () => {
    await t.close();
    vi.useRealTimers();
  });

  const devLogin = (agent: ReturnType<typeof request.agent>, userId = "alice") =>
    agent.post("/auth/dev-login").set("Origin", ORIGIN).send({ userId });

  it("lists dev users in /auth/config", async () => {
    const r = await request(t.app).get("/auth/config");
    expect(r.body.mode).toBe("dev");
    expect(r.body.devUsers.map((u: { id: string }) => u.id)).toEqual(["alice", "bob", "carol", "dave", "erin"]);
  });

  it("refuses proxied requests (X-Forwarded-For, Forwarded, X-Real-IP) even from loopback (review L7)", async () => {
    for (const h of ["X-Forwarded-For", "Forwarded", "X-Real-IP"]) {
      const r = await request(t.app).post("/auth/dev-login").set("Origin", ORIGIN).set(h, "203.0.113.9").send({ userId: "alice" });
      expect(r.status, h).toBe(403);
      expect(r.headers["set-cookie"]).toBeUndefined();
    }
  });

  it("works from loopback, sets the cookie, audits, and /auth/me reflects the user", async () => {
    const agent = request.agent(t.app);
    const r = await devLogin(agent, "bob");
    expect(r.status).toBe(200);
    expect(r.body.user).toMatchObject({ id: "dev:bob", roles: ["senior_technician"], teams: ["helpdesk"] });
    expect(r.headers["set-cookie"]![0]).toMatch(/^tassist=[A-Za-z0-9_-]{43};.*HttpOnly.*SameSite=Strict/i);
    expect((await agent.get("/auth/me")).body.user.id).toBe("dev:bob");
    expect(t.audit.types()).toContain("auth_dev_login");
  });

  it("unknown dev user is a 400 and bad JSON is a 400", async () => {
    expect((await devLogin(request.agent(t.app), "mallory")).status).toBe(400);
    const bad = await request(t.app).post("/auth/dev-login").set("Origin", ORIGIN).set("Content-Type", "application/json").send("{nope");
    expect(bad.status).toBe(400);
  });

  it("POST without an allowed Origin is 403 (missing and foreign)", async () => {
    const agent = request.agent(t.app);
    expect((await agent.post("/auth/dev-login").send({ userId: "alice" })).status).toBe(403);
    expect((await agent.post("/auth/dev-login").set("Origin", "http://evil.example").send({ userId: "alice" })).status).toBe(403);
    await devLogin(agent);
    expect((await agent.post("/auth/logout")).status).toBe(403);
    expect((await agent.post("/auth/logout").set("Origin", "http://evil.example")).status).toBe(403);
    expect((await agent.get("/auth/me")).status).toBe(200); // still signed in
  });

  it("logout revokes the cookie server-side", async () => {
    const agent = request.agent(t.app);
    const login = await devLogin(agent);
    const cookie = login.headers["set-cookie"]![0]!.split(";")[0]!;
    const out = await agent.post("/auth/logout").set("Origin", ORIGIN);
    expect(out.status).toBe(204);
    // Replaying the old cookie by hand fails: the token is gone, not just the client copy.
    expect((await request(t.app).get("/auth/me").set("Cookie", cookie)).status).toBe(401);
    expect(t.audit.types()).toContain("auth_logout");
  });

  it("idle timeout after 30 minutes and absolute timeout after 8 hours", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-01-01T09:00:00Z"));
    const agent = request.agent(t.app);
    await devLogin(agent);
    vi.setSystemTime(new Date("2026-01-01T09:29:00Z"));
    expect((await agent.get("/auth/me")).status).toBe(200);
    vi.setSystemTime(new Date("2026-01-01T09:58:00Z")); // 29 min idle: ok
    expect((await agent.get("/auth/me")).status).toBe(200);
    vi.setSystemTime(new Date("2026-01-01T10:29:00Z")); // 31 min idle
    expect((await agent.get("/auth/me")).status).toBe(401);

    vi.setSystemTime(new Date("2026-01-02T09:00:00Z"));
    const a2 = request.agent(t.app);
    await devLogin(a2);
    for (let m = 20; m <= 470; m += 20) {
      vi.setSystemTime(new Date(Date.UTC(2026, 0, 2, 9, 0) + m * 60_000)); // stay active
      expect((await a2.get("/auth/me")).status).toBe(200);
    }
    vi.setSystemTime(new Date(Date.UTC(2026, 0, 2, 17, 1)));
    expect((await a2.get("/auth/me")).status).toBe(401);
  });

  it("cookie cannot be forged: random values are rejected", async () => {
    const r = await request(t.app).get("/auth/me").set("Cookie", "tassist=" + "A".repeat(43));
    expect(r.status).toBe(401);
  });

  it("isLoopbackAddress accepts only loopback", () => {
    expect(isLoopbackAddress("127.0.0.1")).toBe(true);
    expect(isLoopbackAddress("::1")).toBe(true);
    expect(isLoopbackAddress("::ffff:127.0.0.1")).toBe(true);
    expect(isLoopbackAddress("10.0.0.5")).toBe(false);
    expect(isLoopbackAddress("::ffff:10.0.0.5")).toBe(false);
    expect(isLoopbackAddress(undefined)).toBe(false);
  });

  it("refuses a non-loopback client", async () => {
    // Drive the real route with a socket that claims a remote address.
    const handler = t.app;
    const res = await new Promise<{ status: number }>((resolve) => {
      const http = createFakeRequest("203.0.113.9");
      handler(http.req as never, http.res as never);
      http.done.then(resolve);
    });
    expect(res.status).toBe(403);
  });

  it("directory requires a technician role", async () => {
    const agent = request.agent(t.app);
    expect((await request(t.app).get("/directory/technicians?q=al")).status).toBe(401);
    await devLogin(agent, "dave"); // auditor
    expect((await agent.get("/directory/technicians?q=al")).status).toBe(403);
    const b = request.agent(t.app);
    await devLogin(b, "bob");
    await devLogin(request.agent(t.app), "alice");
    await devLogin(request.agent(t.app), "dave");
    const r = await b.get("/directory/technicians?q=alic");
    expect(r.status).toBe(200);
    expect(r.body.users.map((u: { id: string }) => u.id)).toEqual(["dev:alice"]);
    expect((await b.get("/directory/technicians?q=a")).body.users).toEqual([]);
  });

  it("every response is no-store", async () => {
    expect((await request(t.app).get("/health")).headers["cache-control"]).toBe("no-store");
    expect((await request(t.app).get("/auth/me")).headers["cache-control"]).toBe("no-store");
  });
});

/** Minimal fake of a Node request/response pair, for a non-loopback peer address. */
import { EventEmitter } from "node:events";
import { Readable } from "node:stream";
function createFakeRequest(remoteAddress: string) {
  const req = Object.assign(Readable.from([Buffer.from(JSON.stringify({ userId: "alice" }))]), {
    method: "POST",
    url: "/auth/dev-login",
    originalUrl: "/auth/dev-login",
    headers: { origin: ORIGIN, "content-type": "application/json", "content-length": "18" },
    socket: { remoteAddress },
    connection: { remoteAddress },
    httpVersion: "1.1",
  });
  let status = 200;
  const emitter = new EventEmitter();
  const headers: Record<string, unknown> = {};
  let resolve!: (v: { status: number }) => void;
  const done = new Promise<{ status: number }>((r) => (resolve = r));
  const res = Object.assign(emitter, {
    statusCode: 200,
    headersSent: false,
    setHeader: (k: string, v: unknown) => void (headers[k.toLowerCase()] = v),
    getHeader: (k: string) => headers[k.toLowerCase()],
    removeHeader: (k: string) => void delete headers[k.toLowerCase()],
    status(s: number) {
      status = s;
      return res;
    },
    json() {
      resolve({ status });
      return res;
    },
    append: () => res,
    end() {
      resolve({ status });
      return res;
    },
    writeHead() {},
    write() {
      return true;
    },
  });
  return { req, res, done };
}

describe("startup guard", () => {
  it("exits with code 1 and a fatal message for AUTH_MODE=dev under NODE_ENV=production", () => {
    const require = createRequire(import.meta.url);
    const tsxCli = require.resolve("tsx/cli");
    const r = spawnSync(process.execPath, [tsxCli, "src/index.ts"], {
      cwd: join(here, ".."),
      env: { PATH: process.env.PATH, NODE_ENV: "production", AUTH_MODE: "dev", PORT: "0" },
      encoding: "utf8",
      timeout: 30_000,
    });
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/FATAL/);
    expect(r.stderr).toMatch(/AUTH_MODE=dev/);
  });
});
