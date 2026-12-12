import { afterEach, describe, expect, it } from "vitest";
import { SessionSchema } from "@t-assistance/protocol";
import { TestTech, connectedSession, startWorld, type Msg, type World } from "./helpers/harness.js";

let w: World;
afterEach(async () => {
  await w?.close();
});

describe("participant entries are capped at the schema limit (review M5)", () => {
  it("refuses the 17th entry with a clear 409, and every snapshot up to then still parses", async () => {
    w = await startWorld();
    const { tech: bob, sessionId, epWs } = await connectedSession(w, "bob", ["chat"], ["chat"]);
    const carol = await TestTech.login(w, "carol");
    let last: Msg = {};
    // each cycle adds one entry (the guest stays in the list as "removed"); the owner is entry 1
    for (let i = 0; i < 15; i++) {
      const inv = await bob.post(`/sessions/${sessionId}/invitations`, { target: { kind: "user", userId: carol.user.id }, caps: ["chat"] });
      expect(inv.status, `invite ${i}`).toBe(201);
      const acc = await carol.post(`/invitations/${inv.body.invitation.id}/accept`);
      expect(acc.status, `accept ${i}`).toBe(200);
      last = acc.body.session;
      expect(SessionSchema.safeParse(last).success, `snapshot ${i}`).toBe(true);
      expect((await bob.del(`/sessions/${sessionId}/participants/${acc.body.participantId}`)).status).toBe(204);
    }
    const session = (await bob.get(`/sessions/${sessionId}`)).body.session;
    expect(session.participants).toHaveLength(16);
    expect(SessionSchema.safeParse(session).success).toBe(true);
    const full = await bob.post(`/sessions/${sessionId}/invitations`, { target: { kind: "user", userId: carol.user.id }, caps: ["chat"] });
    expect(full.status).toBe(409);
    expect(full.body.message).toMatch(/limit of 16 participants/);
    void epWs;
  });
});

describe("ended sessions are bounded (review M5)", () => {
  it("keeps at most maxRetainedEnded ended sessions, evicting the oldest first", async () => {
    w = await startWorld({ deps: { manager: { maxRetainedEnded: 3, sessionCreatesPerMinute: 100 } } });
    const bob = await TestTech.login(w, "bob");
    const ids: string[] = [];
    for (let i = 0; i < 6; i++) {
      const s = await bob.createSession(["chat"]);
      ids.push(s.sessionId);
      expect((await bob.post(`/sessions/${s.sessionId}/end`)).status).toBe(204);
    }
    const status = async (id: string) => (await bob.get(`/sessions/${id}`)).status;
    expect(await Promise.all(ids.map(status))).toEqual([404, 404, 404, 200, 200, 200]);
  });

  it("the 24 hour sweep still removes ended sessions", async () => {
    w = await startWorld({ fixedClock: true });
    const bob = await TestTech.login(w, "bob");
    const s = await bob.createSession(["chat"]);
    await bob.post(`/sessions/${s.sessionId}/end`);
    expect(w.h.manager.peek(s.sessionId)).toBeDefined();
    w.clock.t += 25 * 3600_000;
    await w.h.manager.sweep();
    expect(w.h.manager.peek(s.sessionId)).toBeUndefined();
  });
});

describe("session creation is rate limited per technician", () => {
  it("returns 429 after the per-minute allowance", async () => {
    w = await startWorld({ deps: { manager: { sessionCreatesPerMinute: 3 } } });
    const bob = await TestTech.login(w, "bob");
    for (let i = 0; i < 3; i++) {
      const s = await bob.createSession(["chat"]);
      await bob.post(`/sessions/${s.sessionId}/end`);
    }
    const r = await bob.post("/sessions", { requested: ["chat"] });
    expect(r.status).toBe(429);
    expect(r.body.error).toBe("rate_limited");
    // another technician is not affected
    const alice = await TestTech.login(w, "alice");
    expect((await alice.post("/sessions", { requested: ["chat"] })).status).toBe(201);
  });
});
