import { createHash } from "node:crypto";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ORIGIN } from "./helpers/env.js";
import { TestEndpoint, TestTech, WsClient, startWorld, type World } from "./helpers/harness.js";

let w: World;
afterEach(async () => {
  await w?.close();
});

describe("create, list, get", () => {
  beforeEach(async () => {
    w = await startWorld();
  });

  it("a technician cannot request shell (403); a senior can; auditors cannot create", async () => {
    const alice = await TestTech.login(w, "alice");
    expect((await alice.post("/sessions", { requested: ["shell"] })).status).toBe(403);
    expect((await alice.post("/sessions", { requested: ["view", "chat", "sysinfo"] })).status).toBe(403);
    expect((await alice.post("/sessions", { requested: ["view", "chat"] })).status).toBe(201);
    const bob = await TestTech.login(w, "bob");
    expect((await bob.post("/sessions", { requested: ["shell", "sysinfo"] })).status).toBe(201);
    const dave = await TestTech.login(w, "dave");
    expect((await dave.post("/sessions", { requested: ["view"] })).status).toBe(403);
  });

  it("validates the body strictly", async () => {
    const bob = await TestTech.login(w, "bob");
    expect((await bob.post("/sessions", { requested: [] })).status).toBe(400);
    expect((await bob.post("/sessions", { requested: ["root"] })).status).toBe(400);
    expect((await bob.post("/sessions", { requested: ["view"], extra: 1 })).status).toBe(400);
    expect((await bob.post("/sessions", {})).status).toBe(400);
  });

  it("returns a 9-digit code once and never again", async () => {
    const bob = await TestTech.login(w, "bob");
    const r = await bob.post("/sessions", { requested: ["view"] });
    expect(r.body.code).toMatch(/^\d{9}$/);
    expect(JSON.stringify(r.body.session)).not.toContain(r.body.code);
    const got = await bob.get(`/sessions/${r.body.session.id}`);
    expect(JSON.stringify(got.body)).not.toContain(r.body.code);
    expect(JSON.stringify([...w.h.audit.records])).not.toContain(r.body.code);
  });

  it("stores the code only as a hash", async () => {
    const bob = await TestTech.login(w, "bob");
    const r = await bob.post("/sessions", { requested: ["view"] });
    const rec = w.h.manager.peek(r.body.session.id)!;
    expect(rec.codeHash).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.stringify([...rec.invitations])).not.toContain(r.body.code);
    expect(rec.codeHash).not.toBe(createHash("sha256").update(r.body.code).digest("hex")); // domain separated
  });

  it("lists only my sessions and hides others", async () => {
    const alice = await TestTech.login(w, "alice");
    const bob = await TestTech.login(w, "bob");
    const dave = await TestTech.login(w, "dave");
    const a = await alice.createSession(["view"]);
    await bob.createSession(["view"]);
    const mine = await alice.get("/sessions");
    expect(mine.body.sessions.map((s: { id: string }) => s.id)).toEqual([a.sessionId]);
    expect((await bob.get(`/sessions/${a.sessionId}`)).status).toBe(404);
    expect((await alice.get(`/sessions/${a.sessionId}`)).status).toBe(200);
    expect((await dave.get(`/sessions/${a.sessionId}`)).status).toBe(200); // auditor
    expect((await request(w.h.server).get(`/sessions/${a.sessionId}`)).status).toBe(401);
    expect((await alice.get("/sessions?state=recent")).body.sessions).toEqual([]);
  });

  it("limits active sessions per user to 5", async () => {
    const alice = await TestTech.login(w, "alice");
    for (let i = 0; i < 5; i++) await alice.createSession(["view"]);
    expect((await alice.post("/sessions", { requested: ["view"] })).status).toBe(409);
  });

  it("enforces the server-wide live session bound", async () => {
    await w.close();
    w = await startWorld({ deps: { manager: { maxLiveSessions: 2 } } });
    const alice = await TestTech.login(w, "alice");
    const bob = await TestTech.login(w, "bob");
    await alice.createSession(["view"]);
    await bob.createSession(["view"]);
    const r = await alice.post("/sessions", { requested: ["view"] });
    expect(r.status).toBe(429);
    expect(r.body.error).toBe("busy");
  });

  it("state-changing routes need a signed-in tech and an allowed Origin", async () => {
    expect((await request(w.h.server).post("/sessions").set("Origin", ORIGIN).send({ requested: ["view"] })).status).toBe(401);
    const bob = await TestTech.login(w, "bob");
    expect((await bob.agent.post("/sessions").send({ requested: ["view"] })).status).toBe(403);
  });
});

describe("join and the happy path", () => {
  beforeEach(async () => {
    w = await startWorld();
  });

  it("goes from code to connected with the expected audit sequence", async () => {
    const bob = await TestTech.login(w, "bob");
    const s = await bob.createSession(["view", "chat", "shell"]);
    const ep = new TestEndpoint(w);
    const joined = await ep.join(s.code);
    expect(joined.technician).toEqual({
      displayName: "Bob (senior technician)",
      email: "bob@dev.invalid",
      department: "IT Support",
      teams: ["helpdesk"],
    });
    expect(joined.requested).toEqual(["view", "chat", "shell"]);
    expect(joined.signalUrl).toMatch(/^ws:\/\/.*\/signal$/);
    expect(Object.keys(joined.technician)).not.toContain("id");

    const epWs = await ep.connectOk();
    const req = await epWs.waitFor("participant_request");
    expect(req.requested).toEqual(["view", "chat", "shell"]);
    expect(req.technician.displayName).toBe("Bob (senior technician)");
    const session = (await bob.get(`/sessions/${s.sessionId}`)).body.session;
    expect(session.status).toBe("waiting_for_consent");

    const techWs = await bob.connectOk(s.sessionId);
    epWs.send({ type: "consent", participantId: s.participantId, granted: ["chat", "shell", "view"], askEachCommand: true });
    const snap = await techWs.waitFor((m) => m.type === "session" && m.session.status === "connected");
    const owner = snap.session.participants[0];
    expect(owner).toMatchObject({ isOwner: true, state: "active", consent: ["view", "chat", "shell"] });

    expect(w.h.audit.types()).toEqual([
      "auth_dev_login",
      "session_created",
      "endpoint_joined",
      "participant_approval_requested",
      "consent_granted",
    ]);
    const joinedEvt = w.h.audit.records.find((r) => r.event.type === "endpoint_joined")!.event;
    expect(joinedEvt.detail).toMatchObject({ kind: "agent", platform: "linux", hostname: "pc-01", osUser: "erika" });
    expect(joinedEvt.detail?.deviceKeyThumbprint).toMatch(/^[A-Za-z0-9_-]{43}$/);
  });

  it("a code works exactly once", async () => {
    const bob = await TestTech.login(w, "bob");
    const s = await bob.createSession(["view"]);
    const a = new TestEndpoint(w);
    const b = new TestEndpoint(w);
    expect((await a.rawJoin(s.code)).status).toBe(200);
    const second = await b.rawJoin(s.code);
    expect(second.status).toBe(404);
  });

  it("accepts the displayed form 123 456 789", async () => {
    const bob = await TestTech.login(w, "bob");
    const s = await bob.createSession(["view"]);
    const spaced = s.code.replace(/(\d{3})(\d{3})(\d{3})/, "$1 $2-$3");
    expect((await new TestEndpoint(w).rawJoin(spaced)).status).toBe(200);
  });

  it("wrong, expired and used codes are indistinguishable", async () => {
    await w.close();
    w = await startWorld({ fixedClock: true });
    const bob = await TestTech.login(w, "bob");
    const used = await bob.createSession(["view"]);
    const expired = await bob.createSession(["view"]);
    await new TestEndpoint(w).rawJoin(used.code);
    w.clock.t += 601_000;
    const wrong = used.code === "000000000" ? "111111111" : "000000000";
    const rs = [
      await new TestEndpoint(w).rawJoin(wrong),
      await new TestEndpoint(w).rawJoin(used.code),
      await new TestEndpoint(w).rawJoin(expired.code),
    ];
    for (const r of rs) {
      expect(r.status).toBe(404);
      expect(r.body).toEqual(rs[0]!.body);
    }
    expect(rs[0]!.body.error).toBe("not_found");
  });

  it("an expired code expires the session on sweep and is audited once", async () => {
    await w.close();
    w = await startWorld({ fixedClock: true });
    const bob = await TestTech.login(w, "bob");
    const s = await bob.createSession(["view"]);
    w.clock.t += 601_000;
    await w.h.manager.sweep();
    await w.h.manager.sweep();
    expect((await bob.get(`/sessions/${s.sessionId}`)).body.session.status).toBe("expired");
    expect(w.h.audit.types().filter((t) => t === "session_expired")).toHaveLength(1);
    expect((await new TestEndpoint(w).rawJoin(s.code)).status).toBe(404);
  });

  it("rejects a bad device key", async () => {
    const bob = await TestTech.login(w, "bob");
    const s = await bob.createSession(["view"]);
    const ep = new TestEndpoint(w);
    await ep.genKey();
    const r = await request(w.h.server)
      .post("/sessions/join")
      .send({ code: s.code, endpoint: ep.info, deviceKey: { ...ep.jwk, x: "AAAA", y: "AAAA" } });
    expect(r.status).toBe(400);
    // a wrong code with the same bad key gets the same answer: the key is checked first, so the 400 is no oracle for live codes
    const wrong = await request(w.h.server)
      .post("/sessions/join")
      .send({ code: "000 000 000", endpoint: ep.info, deviceKey: { ...ep.jwk, x: "AAAA", y: "AAAA" } });
    expect(wrong.status).toBe(400);
    expect(wrong.body).toEqual(r.body);
    // and the code is still usable afterwards
    expect((await ep.rawJoin(s.code)).status).toBe(200);
  });

  it("refuses joins from a foreign Origin but allows no Origin (agent)", async () => {
    const bob = await TestTech.login(w, "bob");
    const s = await bob.createSession(["view"]);
    const ep = new TestEndpoint(w);
    expect((await ep.rawJoin(s.code, { Origin: "http://evil.example" })).status).toBe(403);
    expect((await ep.rawJoin(s.code, { Origin: "http://localhost:5174" })).status).toBe(200);
  });

  it("answers CORS preflight for allowed origins only", async () => {
    const ok = await request(w.h.server).options("/sessions/join").set("Origin", "http://localhost:5174");
    expect(ok.status).toBe(204);
    expect(ok.headers["access-control-allow-origin"]).toBe("http://localhost:5174");
    const bad = await request(w.h.server).options("/sessions/join").set("Origin", "http://evil.example");
    expect(bad.headers["access-control-allow-origin"]).toBeUndefined();
  });
});

describe("join rate limits", () => {
  it("the 11th failure from one IP is 429 with retryAfterSeconds, even for the right code", async () => {
    w = await startWorld();
    const bob = await TestTech.login(w, "bob");
    const s = await bob.createSession(["view"]);
    const ep = new TestEndpoint(w);
    for (let i = 0; i < 10; i++) expect((await ep.rawJoin("123456789")).status).toBe(404);
    const blocked = await ep.rawJoin(s.code);
    expect(blocked.status).toBe(429);
    expect(blocked.body.retryAfterSeconds).toBeGreaterThan(0);
    expect(blocked.headers["retry-after"]).toBeDefined();
    expect(w.h.audit.types()).toContain("join_rate_limited");
    expect(w.h.audit.types().filter((t) => t === "join_code_failed")).toHaveLength(10);
  });

  it("a different IP is not affected by another IP's failures", async () => {
    w = await startWorld({ env: { TRUST_PROXY: "1" } });
    const bob = await TestTech.login(w, "bob");
    const s = await bob.createSession(["view"]);
    const ep = new TestEndpoint(w);
    for (let i = 0; i < 10; i++) await ep.rawJoin("123456789", { "X-Forwarded-For": "203.0.113.1" });
    expect((await ep.rawJoin("123456789", { "X-Forwarded-For": "203.0.113.1" })).status).toBe(429);
    expect((await ep.rawJoin(s.code, { "X-Forwarded-For": "203.0.113.2" })).status).toBe(200);
  });

  it("the global breaker trips after 200 failures in a minute and blocks all joins for 60 s", async () => {
    w = await startWorld({ env: { TRUST_PROXY: "1" }, fixedClock: true });
    const bob = await TestTech.login(w, "bob");
    const s = await bob.createSession(["view"]);
    const ep = new TestEndpoint(w);
    await ep.genKey();
    for (let i = 0; i < 200; i++) {
      const r = await ep.rawJoin("123456789", { "X-Forwarded-For": `198.51.${Math.floor(i / 250)}.${i % 250}` });
      expect(r.status).toBe(404);
    }
    expect(w.h.audit.types()).toContain("join_bruteforce_suspected");
    const locked = await ep.rawJoin(s.code, { "X-Forwarded-For": "192.0.2.77" });
    expect(locked.status).toBe(429);
    expect(locked.body.retryAfterSeconds).toBeGreaterThan(0);
    w.clock.t += 61_000;
    expect((await ep.rawJoin(s.code, { "X-Forwarded-For": "192.0.2.77" })).status).toBe(200);
  });
});

describe("WebSocket authentication", () => {
  beforeEach(async () => {
    w = await startWorld();
  });

  async function session() {
    const bob = await TestTech.login(w, "bob");
    const s = await bob.createSession(["view", "chat"]);
    const ep = new TestEndpoint(w);
    await ep.join(s.code);
    return { bob, s, ep };
  }

  it("sends a challenge first and closes with 4401 when no hello arrives", async () => {
    await w.close();
    w = await startWorld({ deps: { hub: { helloTimeoutMs: 150 } } });
    const c = await WsClient.connect(w.wsUrl);
    expect(c.nonce).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect((await c.waitClose()).code).toBe(4401);
  });

  it("endpoint hello with a wrong proof is refused (4401) and audited", async () => {
    const { ep } = await session();
    const c = await WsClient.connect(w.wsUrl);
    // sign a different nonce
    c.send({ type: "hello", as: "endpoint", sessionId: ep.sessionId, token: ep.token, proof: await ep.proof("not-the-nonce") });
    expect((await c.waitClose()).code).toBe(4401);
    expect(w.h.audit.types()).toContain("ws_auth_failed");
  });

  it("endpoint hello with a proof from another key, a bad token or a replayed proof is refused", async () => {
    const { ep } = await session();
    const attacker = new TestEndpoint(w);
    await attacker.genKey();
    const c1 = await WsClient.connect(w.wsUrl);
    c1.send({ type: "hello", as: "endpoint", sessionId: ep.sessionId, token: ep.token, proof: await attacker.proof(c1.nonce, ep.sessionId) });
    expect((await c1.waitClose()).code).toBe(4401);
    const c2 = await WsClient.connect(w.wsUrl);
    c2.send({ type: "hello", as: "endpoint", sessionId: ep.sessionId, token: "x".repeat(43), proof: await ep.proof(c2.nonce) });
    expect((await c2.waitClose()).code).toBe(4401);
    // A proof captured from one connection does not work on another (fresh nonce each time).
    const c3 = await WsClient.connect(w.wsUrl);
    const c4 = await WsClient.connect(w.wsUrl);
    const stale = await ep.proof(c3.nonce);
    c4.send({ type: "hello", as: "endpoint", sessionId: ep.sessionId, token: ep.token, proof: stale });
    expect((await c4.waitClose()).code).toBe(4401);
    c3.close();
  });

  it("an endpoint token from another session does not work", async () => {
    const a = await session();
    const b = await session();
    const c = await WsClient.connect(w.wsUrl);
    c.send({ type: "hello", as: "endpoint", sessionId: a.ep.sessionId, token: b.ep.token, proof: await b.ep.proof(c.nonce, a.ep.sessionId) });
    expect((await c.waitClose()).code).toBe(4401);
  });

  it("a second endpoint socket gets 4409 and the first stays open", async () => {
    const { ep } = await session();
    const first = await ep.connectOk();
    const second = await WsClient.connect(w.wsUrl);
    second.send({ type: "hello", as: "endpoint", sessionId: ep.sessionId, token: ep.token, proof: await ep.proof(second.nonce) });
    expect((await second.waitClose()).code).toBe(4409);
    expect(first.closed).toBeUndefined();
    first.send({ type: "pong" });
    expect(await first.quiet("error")).toBe(true);
  });

  it("technician tickets: reused, for another session, or for the wrong user are refused", async () => {
    const { bob, s } = await session();
    const alice = await TestTech.login(w, "alice");
    const other = await alice.createSession(["view"]);

    const ticket = await bob.ticket(s.sessionId);
    const c1 = await WsClient.connect(w.wsUrl, ORIGIN);
    c1.send({ type: "hello", as: "technician", sessionId: s.sessionId, ticket });
    await c1.waitFor("welcome");
    const c2 = await WsClient.connect(w.wsUrl, ORIGIN);
    c2.send({ type: "hello", as: "technician", sessionId: s.sessionId, ticket });
    expect([4401, 4403]).toContain((await c2.waitClose()).code);

    const forOther = await bob.ticket(s.sessionId);
    const c3 = await WsClient.connect(w.wsUrl, ORIGIN);
    c3.send({ type: "hello", as: "technician", sessionId: other.sessionId, ticket: forOther });
    expect([4401, 4403]).toContain((await c3.waitClose()).code);

    // alice is not a participant of bob's session: cannot even get a ticket
    expect((await alice.post("/auth/ws-ticket", { sessionId: s.sessionId })).status).toBe(403);
    expect((await bob.post("/auth/ws-ticket", { sessionId: "nope" })).status).toBe(403);
    expect((await request(w.h.server).post("/auth/ws-ticket").set("Origin", ORIGIN).send({ sessionId: s.sessionId })).status).toBe(401);
  });

  it("a technician socket needs an allowed Origin; a foreign Origin is refused at upgrade", async () => {
    const { bob, s } = await session();
    const noOrigin = await bob.connect(s.sessionId, { origin: null });
    expect((await noOrigin.waitClose()).code).toBe(4403);
    await expect(WsClient.connect(w.wsUrl, "http://evil.example")).rejects.toThrow(/403/);
  });

  it("closes with 4400 after 10 invalid messages", async () => {
    const c = await WsClient.connect(w.wsUrl);
    for (let i = 0; i < 12; i++) {
      try {
        c.sendRaw("not json");
      } catch {
        /* closed */
      }
    }
    expect((await c.waitClose()).code).toBe(4400);
  });

  it("rejects anything but hello before authentication", async () => {
    const c = await WsClient.connect(w.wsUrl);
    c.send({ type: "end" });
    const e = await c.waitFor("error");
    expect(e.code).toBe("bad_request");
  });
});

describe("consent, end and expiry", () => {
  beforeEach(async () => {
    w = await startWorld();
  });

  it("consent null marks the session declined and closes sockets with 4410", async () => {
    const bob = await TestTech.login(w, "bob");
    const s = await bob.createSession(["view"]);
    const ep = new TestEndpoint(w);
    await ep.join(s.code);
    const epWs = await ep.connectOk();
    const techWs = await bob.connectOk(s.sessionId);
    await epWs.waitFor("participant_request");
    epWs.send({ type: "consent", participantId: s.participantId, granted: null });
    expect((await techWs.waitClose()).code).toBe(4410);
    expect((await epWs.waitClose()).code).toBe(4410);
    expect((await bob.get(`/sessions/${s.sessionId}`)).body.session).toMatchObject({ status: "declined" });
    expect(w.h.audit.types()).toContain("consent_declined");
    expect(w.h.audit.types().filter((t) => t === "session_ended")).toHaveLength(1);
  });

  it("an empty initial grant counts as declined", async () => {
    const bob = await TestTech.login(w, "bob");
    const s = await bob.createSession(["view"]);
    const ep = new TestEndpoint(w);
    await ep.join(s.code);
    const epWs = await ep.connectOk();
    await epWs.waitFor("participant_request");
    epWs.send({ type: "consent", participantId: s.participantId, granted: [] });
    expect((await epWs.waitClose()).code).toBe(4410);
  });

  it("consent is clipped to the participant's ceiling", async () => {
    const alice = await TestTech.login(w, "alice");
    const s = await alice.createSession(["view", "chat"]);
    const ep = new TestEndpoint(w);
    await ep.join(s.code);
    const epWs = await ep.connectOk();
    const techWs = await alice.connectOk(s.sessionId);
    epWs.send({ type: "consent", participantId: s.participantId, granted: ["view", "chat", "shell", "files_pull"] });
    const snap = await techWs.waitFor((m) => m.type === "session" && m.session.status === "connected");
    expect(snap.session.participants[0].consent).toEqual(["view", "chat"]);
  });

  it("the owner ends the session: tokens revoked, all sockets 4410, audited once", async () => {
    const bob = await TestTech.login(w, "bob");
    const s = await bob.createSession(["view", "chat"]);
    const ep = new TestEndpoint(w);
    await ep.join(s.code);
    const epWs = await ep.connectOk();
    const techWs = await bob.connectOk(s.sessionId);
    await epWs.waitFor("participant_request");
    epWs.send({ type: "consent", participantId: s.participantId, granted: ["view", "chat"] });
    await techWs.waitFor((m) => m.type === "session" && m.session.status === "connected");

    expect((await bob.post(`/sessions/${s.sessionId}/end`)).status).toBe(204);
    const endMsg = await techWs.waitFor("end");
    expect(endMsg.reason).toBe("owner");
    expect((await techWs.waitClose()).code).toBe(4410);
    expect((await epWs.waitClose()).code).toBe(4410);
    expect(w.h.ctx.tokens.verifyEndpointToken(ep.token, s.sessionId)).toBeUndefined();
    expect((await bob.post(`/sessions/${s.sessionId}/end`)).status).toBe(409);
    expect(w.h.audit.types().filter((t) => t === "session_ended")).toHaveLength(1);
    // Endpoint cannot come back with its old token.
    const c = await WsClient.connect(w.wsUrl);
    c.send({ type: "hello", as: "endpoint", sessionId: s.sessionId, token: ep.token, proof: await ep.proof(c.nonce) });
    expect([4401, 4410]).toContain((await c.waitClose()).code);
    // ... and tickets for an ended session are not issued
    expect((await bob.post("/auth/ws-ticket", { sessionId: s.sessionId })).status).toBe(403);
  });

  it("the endpoint ends the session with reason endpoint", async () => {
    const bob = await TestTech.login(w, "bob");
    const s = await bob.createSession(["view"]);
    const ep = new TestEndpoint(w);
    await ep.join(s.code);
    const epWs = await ep.connectOk();
    const techWs = await bob.connectOk(s.sessionId);
    epWs.send({ type: "end" });
    expect((await techWs.waitFor("end")).reason).toBe("endpoint");
    expect((await techWs.waitClose()).code).toBe(4410);
    expect((await bob.get(`/sessions/${s.sessionId}`)).body.session.endReason).toBe("endpoint");
  });

  it("a technician socket cannot send endpoint-only messages", async () => {
    const bob = await TestTech.login(w, "bob");
    const s = await bob.createSession(["view"]);
    const ep = new TestEndpoint(w);
    await ep.join(s.code);
    await ep.connectOk();
    const techWs = await bob.connectOk(s.sessionId);
    techWs.send({ type: "consent", participantId: s.participantId, granted: ["view"] });
    techWs.send({ type: "end" });
    await techWs.waitFor("error");
    expect((await bob.get(`/sessions/${s.sessionId}`)).body.session.status).toBe("waiting_for_consent");
  });

  it("only the owner can end", async () => {
    const bob = await TestTech.login(w, "bob");
    const carol = await TestTech.login(w, "carol");
    const s = await bob.createSession(["view"]);
    expect((await carol.post(`/sessions/${s.sessionId}/end`)).status).toBe(404); // not a participant
  });

  it("ends the session 30 s after the endpoint socket drops (grace shortened for the test)", async () => {
    await w.close();
    w = await startWorld({ deps: { manager: { endpointGraceMs: 200 } } });
    const bob = await TestTech.login(w, "bob");
    const s = await bob.createSession(["view"]);
    const ep = new TestEndpoint(w);
    await ep.join(s.code);
    const epWs = await ep.connectOk();
    const techWs = await bob.connectOk(s.sessionId);
    epWs.close();
    const end = await techWs.waitFor("end", 3000);
    expect(end.reason).toBe("endpoint");
  });

  it("still ends the session when the grace timer fires 1 ms early by the clock (audit V2-1)", async () => {
    await w.close();
    w = await startWorld({ fixedClock: true, deps: { manager: { endpointGraceMs: 200 } } });
    const bob = await TestTech.login(w, "bob");
    const s = await bob.createSession(["view"]);
    const ep = new TestEndpoint(w);
    await ep.join(s.code);
    const epWs = await ep.connectOk();
    const techWs = await bob.connectOk(s.sessionId);
    epWs.close();
    for (let i = 0; i < 200 && w.h.manager.peek(s.sessionId)?.endpointDownSince === undefined; i++) await new Promise((r) => setTimeout(r, 5));
    w.clock.t += 199; // the real timer fires after 200 ms, when the clock says 199 ms have passed
    expect((await techWs.waitFor("end", 3000)).reason).toBe("endpoint");
  });

  it("an endpoint that reconnects within the grace period keeps the session", async () => {
    await w.close();
    w = await startWorld({ deps: { manager: { endpointGraceMs: 400 } } });
    const bob = await TestTech.login(w, "bob");
    const s = await bob.createSession(["view"]);
    const ep = new TestEndpoint(w);
    await ep.join(s.code);
    const first = await ep.connectOk();
    first.close();
    await first.waitClose();
    await new Promise((r) => setTimeout(r, 100));
    await ep.connectOk();
    await new Promise((r) => setTimeout(r, 600));
    expect((await bob.get(`/sessions/${s.sessionId}`)).body.session.status).toBe("waiting_for_consent");
  });

  it("idle sessions time out (60 min) and max duration ends them (sweep)", async () => {
    await w.close();
    w = await startWorld({ fixedClock: true });
    const bob = await TestTech.login(w, "bob");
    const s1 = await bob.createSession(["view"]);
    const ep1 = new TestEndpoint(w);
    await ep1.join(s1.code);
    await ep1.connectOk();
    w.clock.t += 59 * 60_000;
    await w.h.manager.sweep();
    expect(w.h.manager.snapshot(s1.sessionId)!.status).toBe("waiting_for_consent");
    w.clock.t += 2 * 60_000;
    await w.h.manager.sweep();
    expect(w.h.manager.snapshot(s1.sessionId)).toMatchObject({ status: "ended", endReason: "timeout" });

    const bob2 = await TestTech.login(w, "bob");
    const s2 = await bob2.createSession(["view"]);
    const ep2 = new TestEndpoint(w);
    await ep2.join(s2.code);
    await ep2.connectOk();
    for (let i = 0; i < 9; i++) {
      w.clock.t += 55 * 60_000;
      (w.h.manager.peek(s2.sessionId) as { lastActivityAt: number }).lastActivityAt = w.clock.t; // keep it busy
      await w.h.manager.sweep();
    }
    expect(w.h.manager.snapshot(s2.sessionId)).toMatchObject({ status: "ended", endReason: "expired" });
    expect(w.h.audit.types().filter((t) => t === "session_ended")).toHaveLength(2);
  });

  it("ICE servers: participants and the endpoint get TURN credentials; others do not", async () => {
    await w.close();
    w = await startWorld({ env: { TURN_URLS: "turns:turn.example:443,turn:turn.example:3478", TURN_SHARED_SECRET: "t".repeat(40) } });
    const bob = await TestTech.login(w, "bob");
    const carol = await TestTech.login(w, "carol");
    const s = await bob.createSession(["view"]);
    const ep = new TestEndpoint(w);
    await ep.join(s.code);
    const mine = await bob.get(`/sessions/${s.sessionId}/ice-servers`);
    expect(mine.status).toBe(200);
    expect(mine.body.iceServers[0].urls).toEqual(["turns:turn.example:443", "turn:turn.example:3478"]);
    const [expiry, who] = mine.body.iceServers[0].username.split(":");
    expect(Number(expiry) * 1000 - Date.now()).toBeLessThanOrEqual(600_000);
    expect(Number(expiry) * 1000 - Date.now()).toBeGreaterThan(590_000);
    expect(who).toBe(s.participantId);
    expect(mine.body.iceServers[0].credential).toMatch(/^[A-Za-z0-9+/]+=*$/);
    const asEndpoint = await request(w.h.server).get(`/sessions/${s.sessionId}/ice-servers`).set("Authorization", `Bearer ${ep.token}`);
    expect(asEndpoint.status).toBe(200);
    expect((await carol.get(`/sessions/${s.sessionId}/ice-servers`)).status).toBe(404);
    expect((await request(w.h.server).get(`/sessions/${s.sessionId}/ice-servers`)).status).toBe(401);
    expect((await request(w.h.server).get(`/sessions/${s.sessionId}/ice-servers`).set("Authorization", "Bearer " + "z".repeat(43))).status).toBe(401);
  });

  it("without TURN configured the ICE list is empty", async () => {
    const bob = await TestTech.login(w, "bob");
    const s = await bob.createSession(["view"]);
    expect((await bob.get(`/sessions/${s.sessionId}/ice-servers`)).body.iceServers).toEqual([]);
  });
});
