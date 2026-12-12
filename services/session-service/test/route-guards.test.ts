import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { guardOf } from "../src/http.js";
import { devConfig, makeApp, oidcConfig, type TestApp } from "./helpers/env.js";
import { startMockIdp, type MockIdp } from "./helpers/mockIdp.js";

interface Layer {
  route?: { path: string; methods: Record<string, boolean>; stack: Array<{ handle: unknown }> };
  name?: string;
  handle: { stack?: Layer[] };
  regexp?: RegExp;
}
interface FoundRoute {
  method: string;
  path: string;
  guards: string[];
}

/** Express 4 stores mount paths only as a regexp; turn "^\/auth\/?(?=\/|$)" back into "/auth". */
function mountPath(l: Layer): string {
  const src = l.regexp?.source ?? "";
  if (src === "^\\/?(?=\\/|$)" || src === "^\\/?$") return "";
  return src.replace(/^\^/, "").replace(/\\\/\?\(\?=\\\/\|\$\)$/, "").replace(/\\\//g, "/");
}

function walk(stack: Layer[], prefix: string, out: FoundRoute[]): void {
  for (const l of stack) {
    if (l.route) {
      const guards = l.route.stack.map((s) => guardOf(s.handle)).filter((g): g is string => !!g).map((g) => (g.startsWith("role:") ? "role" : g));
      for (const m of Object.keys(l.route.methods)) out.push({ method: m.toUpperCase(), path: (prefix + (l.route.path === "/" ? "" : l.route.path)) || "/", guards });
    } else if (l.name === "router" && l.handle.stack) {
      walk(l.handle.stack, prefix + mountPath(l), out);
    }
  }
}

function routesOf(t: TestApp): FoundRoute[] {
  const out: FoundRoute[] = [];
  const stack = (t.app as unknown as { _router: { stack: Layer[] } })._router.stack;
  walk(stack, "", out);
  return out;
}

const PUBLIC = new Set(["GET /health", "GET /auth/config", "GET /auth/login", "GET /auth/callback", "POST /auth/dev-login", "POST /sessions/join"]);
const AUTH = new Set(["user", "user_or_endpoint", "endpoint"]);

function check(routes: FoundRoute[]) {
  const unguarded = routes.filter((r) => !PUBLIC.has(`${r.method} ${r.path}`) && !r.guards.some((g) => AUTH.has(g)));
  expect(unguarded, "routes without an authentication guard").toEqual([]);
  // Cookie-authenticated, state-changing routes must also check the Origin (CSRF); bearer-token routes need not.
  const csrf = routes.filter(
    (r) => ["POST", "PUT", "PATCH", "DELETE"].includes(r.method) && !r.guards.includes("endpoint") && !r.guards.includes("origin") && !r.guards.includes("origin_filter"),
  );
  expect(csrf, "state-changing routes without an Origin check").toEqual([]);
  // Role-restricted routes must be authenticated first.
  for (const r of routes) {
    const iRole = r.guards.indexOf("role");
    const iUser = Math.min(...["user", "user_or_endpoint", "endpoint"].map((g) => (r.guards.includes(g) ? r.guards.indexOf(g) : 99)));
    if (iRole >= 0) expect(iUser, `${r.method} ${r.path}: role check before authentication`).toBeLessThan(iRole);
  }
  // Nothing public beyond the allowlist.
  const publicFound = routes.filter((r) => !r.guards.some((g) => AUTH.has(g))).map((r) => `${r.method} ${r.path}`);
  for (const p of publicFound) expect(PUBLIC.has(p), `unexpected public route ${p}`).toBe(true);
  return publicFound;
}

describe("route guard walk (dev mode)", () => {
  let t: TestApp;
  beforeAll(() => {
    t = makeApp(devConfig(), { noSweeper: true });
  });
  afterAll(() => t.close());

  it("finds the routes (the walker is not vacuous)", () => {
    const r = routesOf(t).map((x) => `${x.method} ${x.path}`);
    for (const expected of ["GET /health", "GET /auth/me", "POST /auth/dev-login", "POST /sessions", "GET /sessions/:id/ice-servers", "POST /sessions/join", "GET /audit", "GET /audit/verify", "POST /invitations/:id/accept", "DELETE /sessions/:id/participants/:pid", "GET /directory/technicians"]) {
      expect(r, expected).toContain(expected);
    }
    expect(r.length).toBeGreaterThanOrEqual(24);
  });

  it("every route has an auth guard except the public allowlist; mutations check Origin", () => {
    const pub = check(routesOf(t));
    expect(pub.sort()).toEqual(["GET /auth/config", "GET /health", "POST /auth/dev-login", "POST /sessions/join"]);
  });

  it("the audit routes are auditor-only and the session routes technician-only", () => {
    const r = routesOf(t);
    const audit = r.filter((x) => x.path.startsWith("/audit"));
    expect(audit.length).toBe(2);
    for (const a of audit) expect(a.guards).toContain("role");
    const create = r.find((x) => x.method === "POST" && x.path === "/sessions");
    expect(create?.guards).toEqual(["user", "role", "origin"]);
  });
});

describe("route guard walk (OIDC mode)", () => {
  let idp: MockIdp;
  let t: TestApp;
  beforeAll(async () => {
    idp = await startMockIdp();
    t = makeApp(oidcConfig(idp.issuer, idp.clientId), { noSweeper: true });
    await t.ready;
  });
  afterAll(async () => {
    await t.close();
    await idp.close();
  });

  it("login and callback are public, there is no dev login, everything else is guarded", () => {
    const routes = routesOf(t);
    const pub = check(routes);
    expect(pub.sort()).toEqual(["GET /auth/callback", "GET /auth/config", "GET /auth/login", "GET /health", "POST /sessions/join"]);
    expect(routes.some((r) => r.path === "/auth/dev-login")).toBe(false);
  });
});
