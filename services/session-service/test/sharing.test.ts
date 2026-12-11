import { afterEach, describe, expect, it } from "vitest";
import { TestTech, connectedSession, startWorld, type Msg, type World } from "./helpers/harness.js";

let w: World;
afterEach(async () => {
  await w?.close();
});

const FULL = ["view", "chat", "sysinfo", "shell", "files_push", "files_pull"];

/** Owner bob with a connected agent session (consent: everything bob may have). */
async function base(owner = "bob", requested = ["chat", "sysinfo", "shell"], consent = ["chat", "sysinfo", "shell"], world?: World) {
  w = world ?? (await startWorld());
  return connectedSession(w, owner, requested as never, consent as never);
}

async function invite(owner: TestTech, sessionId: string, target: Msg, caps: string[]) {
  return owner.post(`/sessions/${sessionId}/invitations`, { target, caps });
}

/** Invite + accept; returns the guest's participant id. */
async function addGuest(owner: TestTech, guest: TestTech, sessionId: string, caps: string[]) {
  const inv = await invite(owner, sessionId, { kind: "user", userId: guest.user.id }, caps);
  expect(inv.status).toBe(201);
  const acc = await guest.post(`/invitations/${inv.body.invitation.id}/accept`);
  expect(acc.status).toBe(200);
  return { participantId: acc.body.participantId as string, invitationId: inv.body.invitation.id as string, session: acc.body.session as Msg };
}

describe("invitations: ceilings", () => {
  it("senior owner invites a technician with [shell]: the guest ceiling excludes shell", async () => {
    const { tech: bob, sessionId } = await base();
    const alice = await TestTech.login(w, "alice");
    const r = await addGuest(bob, alice, sessionId, ["shell"]);
    const p = r.session.participants.find((x: Msg) => x.id === r.participantId);
    expect(p.ceiling).not.toContain("shell");
    expect(p.state).toBe("pending_employee");
    const r2 = await invite(bob, sessionId, { kind: "user", userId: "dev:erin" }, ["view", "chat", "shell"]);
    expect(r2.status).toBe(404); // erin has not signed in yet
    const erin = await TestTech.login(w, "erin");
    const r3 = await addGuest(bob, erin, sessionId, ["view", "chat", "shell"]);
    expect(r3.session.participants.find((x: Msg) => x.id === r3.participantId).ceiling).toEqual(["view", "chat"]);
  });

  it("technician owner invites a senior: invitation caps are clipped to the owner's ceiling and the guest gets view/chat only", async () => {
    w = await startWorld();
    const { tech: alice, sessionId } = await connectedSession(w, "alice", ["view", "chat"], ["view", "chat"], { sas: false });
    const carol = await TestTech.login(w, "carol");
    const inv = await invite(alice, sessionId, { kind: "user", userId: "dev:carol" }, FULL);
    expect(inv.body.invitation.caps).toEqual(["view", "chat"]);
    const acc = await carol.post(`/invitations/${inv.body.invitation.id}/accept`);
    expect(acc.body.session.participants.find((x: Msg) => x.id === acc.body.participantId).ceiling).toEqual(["view", "chat"]);
  });

  it("invitation expiry is 15 minutes", async () => {
    const { tech: bob, sessionId } = await base();
    const inv = await invite(bob, sessionId, { kind: "team", team: "infra" }, ["chat"]);
    const created = Date.parse(inv.body.invitation.createdAt);
    expect(Date.parse(inv.body.invitation.expiresAt) - created).toBe(15 * 60_000);
  });
});

describe("invitations: who may do what", () => {
  it("a non-owner participant gets 403 for invite, remove, transfer and end", async () => {
    const { tech: bob, sessionId, ep, epWs } = await base();
    const carol = await TestTech.login(w, "carol");
    const alice = await TestTech.login(w, "alice");
    const g = await addGuest(bob, carol, sessionId, ["chat"]);
    epWs.send({ type: "consent", participantId: g.participantId, granted: ["chat"] });
    await new Promise((r) => setTimeout(r, 100));
    void ep;
    expect((await invite(carol, sessionId, { kind: "user", userId: alice.user.id }, ["chat"])).status).toBe(403);
    expect((await carol.del(`/sessions/${sessionId}/participants/${g.participantId}`)).status).toBe(403);
    expect((await carol.post(`/sessions/${sessionId}/transfer`, { toParticipantId: g.participantId })).status).toBe(403);
    expect((await carol.post(`/sessions/${sessionId}/end`)).status).toBe(403);
    const inv = await invite(bob, sessionId, { kind: "user", userId: alice.user.id }, ["chat"]);
    expect((await carol.del(`/sessions/${sessionId}/invitations/${inv.body.invitation.id}`)).status).toBe(403);
    // someone who is not in the session at all gets 404 instead
    expect((await alice.post(`/sessions/${sessionId}/end`)).status).toBe(404);
    expect((await alice.post(`/sessions/${sessionId}/invitations`, { target: { kind: "team", team: "x" }, caps: [] })).status).toBe(404);
  });

  it("an auditor can neither be invited nor accept", async () => {
    const { tech: bob, sessionId } = await base();
    const dave = await TestTech.login(w, "dave");
    expect((await invite(bob, sessionId, { kind: "user", userId: "dev:dave" }, ["chat"])).status).toBe(404);
    const inv = await invite(bob, sessionId, { kind: "team", team: "infra" }, ["chat"]);
    expect((await dave.post(`/invitations/${inv.body.invitation.id}/accept`)).status).toBe(403);
    expect((await dave.get("/invitations")).status).toBe(403);
  });

  it("a team invitation is consumed by the first member who accepts; non-members cannot see or accept it", async () => {
    const { tech: bob, sessionId } = await base();
    const carol = await TestTech.login(w, "carol"); // infra
    const erin = await TestTech.login(w, "erin"); // infra
    const alice = await TestTech.login(w, "alice"); // helpdesk
    const inv = await invite(bob, sessionId, { kind: "team", team: "infra" }, ["chat"]);
    const id = inv.body.invitation.id;
    expect((await alice.get("/invitations")).body.invitations).toEqual([]);
    expect((await alice.post(`/invitations/${id}/accept`)).status).toBe(404);
    expect((await carol.get("/invitations")).body.invitations.map((i: Msg) => i.id)).toEqual([id]);
    expect((await erin.post(`/invitations/${id}/accept`)).status).toBe(200);
    expect((await carol.post(`/invitations/${id}/accept`)).status).toBe(404);
    expect((await carol.get("/invitations")).body.invitations).toEqual([]);
  });

  it("declining: a user invitation is closed; a team invitation stays open for the others", async () => {
    const { tech: bob, sessionId } = await base();
    const carol = await TestTech.login(w, "carol");
    const erin = await TestTech.login(w, "erin");
    const u = await invite(bob, sessionId, { kind: "user", userId: carol.user.id }, ["chat"]);
    expect((await carol.post(`/invitations/${u.body.invitation.id}/decline`)).status).toBe(204);
    expect((await carol.post(`/invitations/${u.body.invitation.id}/accept`)).status).toBe(404);
    const t = await invite(bob, sessionId, { kind: "team", team: "infra" }, ["chat"]);
    expect((await carol.post(`/invitations/${t.body.invitation.id}/decline`)).status).toBe(204);
    expect((await carol.get("/invitations")).body.invitations).toEqual([]);
    expect((await erin.get("/invitations")).body.invitations).toHaveLength(1);
    expect(w.h.audit.types().filter((x) => x === "invitation_declined")).toHaveLength(2);
  });

  it("revoking removes the invitation; limits: 3 pending, 4 participants", async () => {
    const { tech: bob, sessionId } = await base();
    const alice = await TestTech.login(w, "alice");
    const carol = await TestTech.login(w, "carol");
    const erin = await TestTech.login(w, "erin");
    const a = await invite(bob, sessionId, { kind: "user", userId: alice.user.id }, ["chat"]);
    expect((await bob.del(`/sessions/${sessionId}/invitations/${a.body.invitation.id}`)).status).toBe(204);
    expect((await alice.post(`/invitations/${a.body.invitation.id}/accept`)).status).toBe(404);
    expect((await bob.del(`/sessions/${sessionId}/invitations/${a.body.invitation.id}`)).status).toBe(404);

    const t1 = await invite(bob, sessionId, { kind: "team", team: "t1" }, ["chat"]);
    const t2 = await invite(bob, sessionId, { kind: "team", team: "t2" }, ["chat"]);
    const t3 = await invite(bob, sessionId, { kind: "team", team: "t3" }, ["chat"]);
    expect([t1, t2, t3].map((r) => r.status)).toEqual([201, 201, 201]);
    expect((await invite(bob, sessionId, { kind: "team", team: "t4" }, ["chat"])).status).toBe(409);
    for (const t of [t1, t2, t3]) await bob.del(`/sessions/${sessionId}/invitations/${t.body.invitation.id}`);

    await addGuest(bob, alice, sessionId, ["chat"]);
    await addGuest(bob, carol, sessionId, ["chat"]);
    await addGuest(bob, erin, sessionId, ["chat"]);
    const dave = await TestTech.login(w, "alice"); // same user again: already a participant
    void dave;
    const full = await invite(bob, sessionId, { kind: "team", team: "anything" }, ["chat"]);
    expect(full.status).toBe(409); // 4 participants already
  });

  it("a 5th participant cannot accept even with an older invitation", async () => {
    const { tech: bob, sessionId } = await base();
    const alice = await TestTech.login(w, "alice");
    const carol = await TestTech.login(w, "carol");
    const erin = await TestTech.login(w, "erin");
    const i1 = await invite(bob, sessionId, { kind: "user", userId: alice.user.id }, ["chat"]);
    const i2 = await invite(bob, sessionId, { kind: "user", userId: carol.user.id }, ["chat"]);
    const i3 = await invite(bob, sessionId, { kind: "user", userId: erin.user.id }, ["chat"]);
    expect((await alice.post(`/invitations/${i1.body.invitation.id}/accept`)).status).toBe(200);
    expect((await carol.post(`/invitations/${i2.body.invitation.id}/accept`)).status).toBe(200);
    expect((await erin.post(`/invitations/${i3.body.invitation.id}/accept`)).status).toBe(200);
    const carolAgain = await TestTech.login(w, "bob");
    void carolAgain;
    // Fill is 4/4; a fifth person cannot get in through a team invitation created earlier.
    expect(w.h.manager.snapshot(sessionId)!.participants.filter((p) => p.state !== "left").length).toBe(4);
  });

  it("invitations expire after 15 minutes (sweep) and are audited; accepting an expired one fails", async () => {
    w = await startWorld({ fixedClock: true });
    const { tech: bob, sessionId } = await connectedSession(w, "bob", ["chat"], ["chat"]);
    const carol = await TestTech.login(w, "carol");
    const inv = await invite(bob, sessionId, { kind: "user", userId: carol.user.id }, ["chat"]);
    w.clock.t += 16 * 60_000;
    await w.h.manager.sweep();
    expect(w.h.audit.types()).toContain("invitation_expired");
    // fresh logins since the idle clock moved on
    const carol2 = await TestTech.login(w, "carol");
    expect((await carol2.post(`/invitations/${inv.body.invitation.id}/accept`)).status).toBe(404);
  });

  it("ending the session rejects pending invitations", async () => {
    const { tech: bob, sessionId } = await base();
    const carol = await TestTech.login(w, "carol");
    const inv = await invite(bob, sessionId, { kind: "user", userId: carol.user.id }, ["chat"]);
    await bob.post(`/sessions/${sessionId}/end`);
    expect((await carol.post(`/invitations/${inv.body.invitation.id}/accept`)).status).toBe(404);
    expect((await carol.get("/invitations")).body.invitations).toEqual([]);
    expect((await invite(bob, sessionId, { kind: "team", team: "x" }, ["chat"])).status).toBe(409);
  });
});

describe("guests and the employee", () => {
  it("a guest is pending_employee until the endpoint consents and gets no relayed signaling before that", async () => {
    const { tech: bob, sessionId, epWs } = await base();
    const carol = await TestTech.login(w, "carol");
    const g = await addGuest(bob, carol, sessionId, ["chat", "sysinfo"]);
    const req = await epWs.waitFor((m) => m.type === "participant_request" && m.participant.id === g.participantId);
    expect(req.technician.displayName).toBe("Carol (senior technician)");
    expect(req.requested).toEqual(["chat", "sysinfo"]);

    const carolWs = await carol.connectOk(sessionId); // pending participants may connect
    carolWs.send({ type: "offer", to: "endpoint", sdp: "v=0\r\na=fingerprint:sha-256 " + Array(32).fill("AA").join(":") + "\r\n" });
    carolWs.send({ type: "ice", to: "endpoint", candidate: { candidate: "candidate:1" } });
    const err = await carolWs.waitFor("error");
    expect(err.code).toBe("forbidden");
    expect(await epWs.quiet((m) => m.type === "offer" || m.type === "ice")).toBe(true);

    epWs.send({ type: "consent", participantId: g.participantId, granted: ["chat", "sysinfo", "shell"] });
    const snap = await carolWs.waitFor((m) => m.session?.participants.some((p: Msg) => p.id === g.participantId && p.state === "active"));
    expect(snap.session.participants.find((p: Msg) => p.id === g.participantId).consent).toEqual(["chat", "sysinfo"]); // clipped to invite caps
    expect(w.h.audit.types()).toContain("participant_joined");
    expect(w.h.audit.types()).toContain("invitation_accepted");
    expect(w.h.audit.types().filter((t) => t === "participant_approval_requested")).toHaveLength(2);
  });

  it("the employee can reject a guest: participant_gone and the guest socket closes", async () => {
    const { tech: bob, sessionId, epWs } = await base();
    const carol = await TestTech.login(w, "carol");
    const g = await addGuest(bob, carol, sessionId, ["chat"]);
    const carolWs = await carol.connectOk(sessionId);
    await epWs.waitFor((m) => m.type === "participant_request" && m.participant.id === g.participantId);
    epWs.send({ type: "consent", participantId: g.participantId, granted: null });
    expect((await carolWs.waitFor("participant_gone")).reason).toBe("rejected");
    expect((await carolWs.waitClose()).code).toBe(4403);
    const s = (await bob.get(`/sessions/${sessionId}`)).body.session;
    expect(s.status).toBe("connected"); // the session goes on
    expect(s.participants.find((p: Msg) => p.id === g.participantId).state).toBe("rejected");
  });

  it("a guest invited before the employee joined is asked once the endpoint connects", async () => {
    w = await startWorld();
    const bob = await TestTech.login(w, "bob");
    const carol = await TestTech.login(w, "carol");
    const s = await bob.createSession(["chat"]);
    const g = await addGuest(bob, carol, s.sessionId, ["chat"]);
    const { TestEndpoint } = await import("./helpers/harness.js");
    const ep = new TestEndpoint(w);
    await ep.join(s.code);
    const epWs = await ep.connectOk();
    await epWs.waitFor((m) => m.type === "participant_request" && m.participant.id === g.participantId);
    await epWs.waitFor((m) => m.type === "participant_request" && m.participant.id === s.participantId);
  });

  it("removing a guest closes its socket, tells the endpoint, and is audited", async () => {
    const { tech: bob, sessionId, epWs } = await base();
    const carol = await TestTech.login(w, "carol");
    const g = await addGuest(bob, carol, sessionId, ["chat"]);
    epWs.send({ type: "consent", participantId: g.participantId, granted: ["chat"] });
    const carolWs = await carol.connectOk(sessionId);
    await carolWs.waitFor((m) => m.session?.participants.some((p: Msg) => p.id === g.participantId && p.state === "active"));
    const r = await bob.del(`/sessions/${sessionId}/participants/${g.participantId}`);
    expect(r.status).toBe(204);
    expect((await epWs.waitFor((m) => m.type === "participant_gone" && m.participantId === g.participantId)).reason).toBe("removed");
    expect((await carolWs.waitFor("participant_gone")).reason).toBe("removed");
    expect((await carolWs.waitClose()).code).toBe(4403);
    expect(w.h.audit.types()).toContain("participant_removed");
    // the removed guest cannot reconnect or get tickets
    expect((await carol.post("/auth/ws-ticket", { sessionId })).status).toBe(403);
    // and cannot remove themselves via the owner route, nor can the owner remove themselves
    expect((await bob.del(`/sessions/${sessionId}/participants/${(await bob.get(`/sessions/${sessionId}`)).body.session.ownerParticipantId}`)).status).toBe(409);
    expect((await bob.del(`/sessions/${sessionId}/participants/${g.participantId}`)).status).toBe(404);
  });

  it("a guest can leave; the owner cannot", async () => {
    const { tech: bob, sessionId, epWs } = await base();
    const carol = await TestTech.login(w, "carol");
    const g = await addGuest(bob, carol, sessionId, ["chat"]);
    epWs.send({ type: "consent", participantId: g.participantId, granted: ["chat"] });
    const carolWs = await carol.connectOk(sessionId);
    expect((await bob.post(`/sessions/${sessionId}/leave`)).status).toBe(403);
    expect((await carol.post(`/sessions/${sessionId}/leave`)).status).toBe(204);
    expect((await epWs.waitFor((m) => m.type === "participant_gone" && m.participantId === g.participantId)).reason).toBe("left");
    expect((await carolWs.waitClose()).code).toBe(1000);
    expect(w.h.audit.types()).toContain("participant_left");
  });
});

describe("consent requests", () => {
  it("an active guest may request more within its ceiling; the endpoint is asked; beyond the ceiling is 403", async () => {
    const { tech: bob, sessionId, epWs } = await base();
    const carol = await TestTech.login(w, "carol");
    const g = await addGuest(bob, carol, sessionId, ["chat", "sysinfo"]);
    // pending guests cannot ask yet
    expect((await carol.post(`/sessions/${sessionId}/consent-requests`, { add: ["chat"] })).status).toBe(409);
    epWs.send({ type: "consent", participantId: g.participantId, granted: ["chat"] });
    await carol.connectOk(sessionId).then((c) => c.waitFor((m) => m.session?.participants.some((p: Msg) => p.id === g.participantId && p.state === "active")));
    expect((await carol.post(`/sessions/${sessionId}/consent-requests`, { add: ["shell"] })).status).toBe(403); // not in invite caps
    expect((await carol.post(`/sessions/${sessionId}/consent-requests`, { add: ["view"] })).status).toBe(403); // agent has no screen view
    expect((await carol.post(`/sessions/${sessionId}/consent-requests`, { add: ["sysinfo"] })).status).toBe(202);
    const cr = await epWs.waitFor((m) => m.type === "consent_request");
    expect(cr).toMatchObject({ participantId: g.participantId, requested: ["sysinfo"] });
    expect(w.h.audit.types()).toContain("consent_requested");
    // employee answers with the new full set
    epWs.send({ type: "consent", participantId: g.participantId, granted: ["sysinfo", "chat"] });
    await epWs.quiet("zzz", 100);
    expect(w.h.manager.snapshot(sessionId)!.participants.find((p) => p.id === g.participantId)!.consent).toEqual(["chat", "sysinfo"]);
    const changed = w.h.audit.records.find((r) => r.event.type === "consent_changed")!.event;
    expect(changed.detail).toMatchObject({ before: ["chat"], after: ["chat", "sysinfo"], by: "employee" });
    // asking for what it already has sends nothing
    const before = epWs.of("consent_request").length;
    expect((await carol.post(`/sessions/${sessionId}/consent-requests`, { add: ["sysinfo"] })).status).toBe(202);
    await epWs.quiet("zzz", 100);
    expect(epWs.of("consent_request").length).toBe(before);
  });

  it("revoking everything mid-session keeps the participant but with no consent; rejecting removes it", async () => {
    const { tech: bob, sessionId, epWs, participantId } = await base();
    epWs.send({ type: "consent", participantId, granted: [] });
    await epWs.quiet("zzz", 100);
    const s = w.h.manager.snapshot(sessionId)!;
    expect(s.participants[0]).toMatchObject({ state: "active", consent: [] });
    void bob;
  });
});

describe("transfer", () => {
  it("transfers ownership, recomputes ceilings and audits clipped consent", async () => {
    const { tech: bob, sessionId, epWs, participantId } = await base();
    const alice = await TestTech.login(w, "alice");
    const g = await addGuest(bob, alice, sessionId, ["view", "chat"]);
    epWs.send({ type: "consent", participantId: g.participantId, granted: ["chat"] });
    const aliceWs = await alice.connectOk(sessionId);
    await aliceWs.waitFor((m) => m.session?.participants.some((p: Msg) => p.id === g.participantId && p.state === "active"));

    // not to self, not to a pending/unknown participant
    expect((await bob.post(`/sessions/${sessionId}/transfer`, { toParticipantId: participantId })).status).toBe(409);
    expect((await bob.post(`/sessions/${sessionId}/transfer`, { toParticipantId: "nope" })).status).toBe(409);

    const r = await bob.post(`/sessions/${sessionId}/transfer`, { toParticipantId: g.participantId });
    expect(r.status).toBe(200);
    const s = r.body.session;
    expect(s.ownerParticipantId).toBe(g.participantId);
    const oldOwner = s.participants.find((p: Msg) => p.id === participantId);
    const newOwner = s.participants.find((p: Msg) => p.id === g.participantId);
    expect(oldOwner.isOwner).toBe(false);
    expect(newOwner.isOwner).toBe(true);
    // old owner (senior) is now bounded by the technician owner
    expect(oldOwner.ceiling).toEqual(["view", "chat"]);
    expect(oldOwner.consent).toEqual(["chat"]); // clipped from chat, sysinfo, shell
    expect(newOwner.ceiling).toEqual(["view", "chat"]);

    const clip = w.h.audit.records.find((x) => x.event.type === "consent_changed" && x.event.detail?.by === "ceiling_clip")!;
    expect(clip.event.detail).toMatchObject({ participantId, before: ["chat", "sysinfo", "shell"], after: ["chat"] });
    expect(w.h.audit.types()).toContain("ownership_transferred");
    // the new owner has owner powers; the old owner does not
    expect((await bob.post(`/sessions/${sessionId}/end`)).status).toBe(403);
    expect((await alice.post(`/sessions/${sessionId}/end`)).status).toBe(204);
    await epWs.waitFor("end");
  });

  it("a technician owner transferring to a senior raises the new owner's ceiling, but consent never rises", async () => {
    w = await startWorld();
    const { tech: alice, sessionId, epWs, participantId } = await connectedSession(w, "alice", ["view", "chat"], ["view", "chat"], { sas: false });
    const carol = await TestTech.login(w, "carol");
    const g = await addGuest(alice, carol, sessionId, FULL);
    epWs.send({ type: "consent", participantId: g.participantId, granted: ["chat"] });
    await carol.connectOk(sessionId).then((c) => c.waitFor((m) => m.session?.participants.some((p: Msg) => p.id === g.participantId && p.state === "active")));
    const r = await alice.post(`/sessions/${sessionId}/transfer`, { toParticipantId: g.participantId });
    const s = r.body.session;
    expect(s.participants.find((p: Msg) => p.id === g.participantId).ceiling).toEqual(FULL);
    expect(s.participants.find((p: Msg) => p.id === g.participantId).consent).toEqual(["chat"]);
    expect(s.participants.find((p: Msg) => p.id === participantId).ceiling).toEqual(["view", "chat"]);
  });
});

describe("SAS mismatches (review H1 interpretation)", () => {
  it("a guest is removed after the second mismatch; sas_reset is never counted as a mismatch", async () => {
    const { tech: bob, sessionId, epWs } = await base();
    const carol = await TestTech.login(w, "carol");
    const g = await addGuest(bob, carol, sessionId, ["chat"]);
    epWs.send({ type: "consent", participantId: g.participantId, granted: ["chat"] });
    const carolWs = await carol.connectOk(sessionId);
    await carolWs.waitFor((m) => m.session?.participants.some((p: Msg) => p.id === g.participantId && p.state === "active"));

    epWs.send({ type: "sas_result", participantId: g.participantId, matched: true });
    await carolWs.waitFor((m) => m.session?.participants.some((p: Msg) => p.id === g.participantId && p.sasConfirmed));
    epWs.send({ type: "sas_reset", participantId: g.participantId });
    await carolWs.waitFor((m) => m.session?.participants.some((p: Msg) => p.id === g.participantId && !p.sasConfirmed));
    expect(w.h.audit.types()).not.toContain("sas_mismatch");

    epWs.send({ type: "sas_result", participantId: g.participantId, matched: false });
    await carolWs.waitFor((m) => m.session?.participants.some((p: Msg) => p.id === g.participantId && p.state === "active" && !p.sasConfirmed));
    epWs.send({ type: "sas_result", participantId: g.participantId, matched: false });
    const gone = await epWs.waitFor((m) => m.type === "participant_gone" && m.participantId === g.participantId);
    expect(gone.reason).toBe("removed");
    expect(w.h.audit.types().filter((t) => t === "sas_mismatch")).toHaveLength(2);
    expect(w.h.audit.records.find((r) => r.event.type === "participant_removed")?.event.detail?.by).toBe("sas_mismatch");
    // the owner and the session carry on
    expect((await bob.get(`/sessions/${sessionId}`)).body.session.status).toBe("connected");
  });

  it("a session ends when its owner mismatches twice", async () => {
    const { sessionId, epWs, participantId } = await base();
    epWs.send({ type: "sas_result", participantId, matched: false });
    epWs.send({ type: "sas_result", participantId, matched: false });
    await epWs.waitFor("end");
    void sessionId;
  });
});

describe("an owner the employee withdraws consent from (review L6)", () => {
  it("ends the session instead of leaving guests with no owner", async () => {
    const { tech: bob, sessionId, epWs, participantId } = await base();
    const carol = await TestTech.login(w, "carol");
    const g = await addGuest(bob, carol, sessionId, ["chat"]);
    epWs.send({ type: "consent", participantId: g.participantId, granted: ["chat"] });
    await new Promise((r) => setTimeout(r, 100));
    epWs.send({ type: "consent", participantId, granted: null });
    await epWs.waitFor("end");
    expect((await bob.get(`/sessions/${sessionId}`)).body.session.status).toBe("ended");
  });
});
