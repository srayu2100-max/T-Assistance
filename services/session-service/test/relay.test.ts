import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { TestEndpoint, TestTech, WsClient, connectedSession, startWorld, type Msg, type World } from "./helpers/harness.js";

let w: World;
afterEach(async () => {
  await w?.close();
});

const FP = Array(32).fill("AB").join(":");
const SDP = `v=0\r\no=- 1 1 IN IP4 0.0.0.0\r\ns=-\r\na=fingerprint:sha-256 ${FP}\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\n`;
const sha = "a".repeat(64);

function shellOp(participantId: string, command = "ls", opId = randomUUID()): Msg {
  return {
    type: "op_authorize", opId, participantId, capability: "shell", op: "shell.exec",
    summary: { op: "shell.exec", shell: "sh", commandRedacted: command, commandSha256: sha, commandLength: command.length },
  };
}
const sysinfoOp = (participantId: string, opId = randomUUID()): Msg => ({
  type: "op_authorize", opId, participantId, capability: "sysinfo", op: "sysinfo.get", summary: { op: "sysinfo.get" },
});
const chatOp = (participantId: string, opId = randomUUID()): Msg => ({
  type: "op_authorize", opId, participantId, capability: "chat", op: "chat", summary: { op: "chat", direction: "to_endpoint", length: 5 },
});
const NONCE = "0123456789abcdef0123456789abcdef";
async function ask(ws: WsClient, msg: Msg): Promise<Msg> {
  ws.send(msg);
  return ws.next((m) => m.type === "op_authorized" && m.opId === msg.opId);
}
const auditOf = (type: string) => w.h.audit.records.filter((r) => r.event.type === type);

describe("offer, answer and ICE relay", () => {
  it("relays at most a burst of offers and commit requests per participant and answers the rest with rate_limited (audit L1)", async () => {
    w = await startWorld();
    const { epWs, techWs } = await connectedSession(w, "bob", ["chat"], ["chat"]);
    for (let i = 0; i < 10; i++) techWs.send({ type: "offer", to: "endpoint", sdp: SDP });
    for (let i = 0; i < 10; i++) techWs.send({ type: "commit_request", to: "endpoint" });
    await techWs.waitFor((m) => m.type === "error" && m.code === "rate_limited");
    await new Promise((r) => setTimeout(r, 300));
    const offers = epWs.messages.filter((m) => m.type === "offer").length;
    const commits = epWs.messages.filter((m) => m.type === "commit_request").length;
    expect(offers).toBe(2);
    expect(commits).toBe(2);
    // still connected, and not counted towards the invalid-message limit (10 would close the socket)
    expect(techWs.ws.readyState).toBe(1);
  });


  it("does not relay an offer from a participant the employee has not approved", async () => {
    w = await startWorld();
    const bob = await TestTech.login(w, "bob");
    const s = await bob.createSession(["chat"]);
    const ep = new TestEndpoint(w);
    await ep.join(s.code);
    const epWs = await ep.connectOk();
    const techWs = await bob.connectOk(s.sessionId);
    techWs.send({ type: "offer", to: "endpoint", sdp: SDP });
    techWs.send({ type: "ice", to: "endpoint", candidate: { candidate: "candidate:1" } });
    expect((await techWs.waitFor("error")).code).toBe("forbidden");
    expect(await epWs.quiet((m) => m.type === "offer" || m.type === "ice")).toBe(true);
  });

  it("relays an approved participant's offer with the right `from`, and answers/ICE back only to that participant", async () => {
    w = await startWorld();
    const { tech: bob, sessionId, epWs, techWs, participantId } = await connectedSession(w, "bob", ["chat"], ["chat"]);
    const carol = await TestTech.login(w, "carol");
    const inv = await bob.post(`/sessions/${sessionId}/invitations`, { target: { kind: "user", userId: carol.user.id }, caps: ["chat"] });
    const acc = await carol.post(`/invitations/${inv.body.invitation.id}/accept`);
    const carolPid = acc.body.participantId;
    epWs.send({ type: "consent", participantId: carolPid, granted: ["chat"] });
    const carolWs = await carol.connectOk(sessionId);
    await carolWs.waitFor((m) => m.session?.participants.some((p: Msg) => p.id === carolPid && p.state === "active"));

    techWs.send({ type: "offer", to: "endpoint", sdp: SDP });
    const off = await epWs.waitFor((m) => m.type === "offer");
    expect(off).toEqual({ type: "offer", from: participantId, sdp: SDP });
    epWs.send({ type: "answer", to: participantId, sdp: SDP, nonce: NONCE });
    expect((await techWs.waitFor("answer")).from).toBe("endpoint");
    expect(await carolWs.quiet("answer")).toBe(true);

    carolWs.send({ type: "offer", to: "endpoint", sdp: SDP });
    await epWs.waitFor((m) => m.type === "offer" && m.from === carolPid);
    techWs.send({ type: "ice", to: "endpoint", candidate: { candidate: "candidate:9", sdpMid: "0", sdpMLineIndex: 0 } });
    expect(await epWs.waitFor((m) => m.type === "ice")).toMatchObject({ from: participantId, candidate: { candidate: "candidate:9" } });
    epWs.send({ type: "ice", to: carolPid, candidate: { candidate: "candidate:7" } });
    expect((await carolWs.waitFor("ice")).candidate.candidate).toBe("candidate:7");
    expect(await techWs.quiet((m) => m.type === "ice" && m.candidate.candidate === "candidate:7")).toBe(true);
  });

  it("relays commit_request and commit (commit-before-reveal) only between the endpoint and an approved participant", async () => {
    w = await startWorld();
    const { epWs, techWs, participantId } = await connectedSession(w, "bob", ["chat"], ["chat"]);
    techWs.send({ type: "commit_request", to: "endpoint" });
    expect(await epWs.waitFor((m) => m.type === "commit_request")).toEqual({ type: "commit_request", from: participantId });
    const commitment = "ab".repeat(32);
    epWs.send({ type: "commit", to: participantId, commitment });
    expect(await techWs.waitFor("commit")).toEqual({ type: "commit", from: "endpoint", commitment });
    // not from the wrong side, not with a malformed hash, not to a stranger
    epWs.send({ type: "commit", to: "someone-else", commitment });
    expect((await epWs.next("error")).code).toBe("forbidden");
    epWs.send({ type: "commit", to: participantId, commitment: "short" });
    expect((await epWs.next("error")).code).toBe("bad_request");
    techWs.send({ type: "commit", to: participantId, commitment } as never);
    expect((await techWs.next("error")).code).toBe("bad_request");
    epWs.send({ type: "answer", to: participantId, sdp: SDP } as never);
    expect((await epWs.next("error")).code).toBe("bad_request");
  });

  it("does not relay commit_request before the employee approved the participant", async () => {
    w = await startWorld();
    const bob = await TestTech.login(w, "bob");
    const s = await bob.createSession(["chat"]);
    const ep = new TestEndpoint(w);
    await ep.join(s.code);
    const epWs = await ep.connectOk();
    const techWs = await bob.connectOk(s.sessionId);
    techWs.send({ type: "commit_request", to: "endpoint" });
    expect((await techWs.waitFor("error")).code).toBe("forbidden");
    expect(await epWs.quiet((m) => m.type === "commit_request")).toBe(true);
  });

  it("rejects offers without exactly one sha-256 fingerprint, and oversize SDP", async () => {
    w = await startWorld();
    const { epWs, techWs } = await connectedSession(w, "bob", ["chat"], ["chat"]);
    techWs.send({ type: "offer", to: "endpoint", sdp: "v=0\r\n" });
    expect((await techWs.next("error")).code).toBe("bad_request");
    techWs.send({ type: "offer", to: "endpoint", sdp: "x".repeat(16 * 1024 + 1) });
    expect((await techWs.next("error")).code).toBe("bad_request");
    expect(await epWs.quiet("offer")).toBe(true);
  });

  it("rejects ICE addressed to a non-participant, in both directions", async () => {
    w = await startWorld();
    const { epWs, techWs } = await connectedSession(w, "bob", ["chat"], ["chat"]);
    techWs.send({ type: "ice", to: "someone-else", candidate: { candidate: "c" } });
    expect((await techWs.next("error")).code).toBe("bad_request");
    epWs.send({ type: "ice", to: "someone-else", candidate: { candidate: "c" } });
    expect((await epWs.next("error")).code).toBe("forbidden");
    epWs.send({ type: "answer", to: "someone-else", sdp: SDP, nonce: NONCE });
    expect((await epWs.next("error")).code).toBe("forbidden");
  });

  it("closes a socket that keeps sending ICE past the cap (review L1)", async () => {
    w = await startWorld();
    const { techWs } = await connectedSession(w, "bob", ["chat"], ["chat"]);
    for (let i = 0; i < 70; i++) techWs.send({ type: "ice", to: "endpoint", candidate: { candidate: `candidate:${i}` } });
    expect((await techWs.waitClose(5000)).code).toBe(4400);
  });

  it("caps ICE candidates at 50 per pair and direction", async () => {
    w = await startWorld();
    const { epWs, techWs } = await connectedSession(w, "bob", ["chat"], ["chat"]);
    for (let i = 0; i < 52; i++) techWs.send({ type: "ice", to: "endpoint", candidate: { candidate: `candidate:${i}` } });
    expect((await techWs.waitFor((m) => m.type === "error" && m.code === "rate_limited")).code).toBe("rate_limited");
    await epWs.quiet("zzz", 200);
    expect(epWs.of("ice")).toHaveLength(50);
    // a new offer starts a fresh negotiation
    techWs.send({ type: "offer", to: "endpoint", sdp: SDP });
    await epWs.waitFor("offer");
    techWs.send({ type: "ice", to: "endpoint", candidate: { candidate: "again" } });
    await epWs.waitFor((m) => m.type === "ice" && m.candidate.candidate === "again");
  });

  it("an endpoint cannot send offers", async () => {
    w = await startWorld();
    const { epWs } = await connectedSession(w, "bob", ["chat"], ["chat"]);
    epWs.send({ type: "offer", to: "endpoint", sdp: SDP });
    expect((await epWs.next("error")).code).toBe("bad_request");
  });
});

describe("op_authorize", () => {
  it("allows an operation, and the audit record is durable BEFORE op_authorized is sent", async () => {
    w = await startWorld();
    const { epWs, participantId } = await connectedSession(w, "bob", ["chat", "shell"], ["chat", "shell"]);
    w.h.audit.delayMs = 150;
    const before = w.h.audit.records.length;
    const t0 = Date.now();
    const op = shellOp(participantId, "ipconfig /all");
    epWs.send(op);
    const reply = await epWs.waitFor((m) => m.type === "op_authorized" && m.opId === op.opId);
    const elapsed = Date.now() - t0;
    expect(reply.ok).toBe(true);
    expect(elapsed).toBeGreaterThanOrEqual(140); // it waited for the (slow) append
    const rec = w.h.audit.records.slice(before).find((r) => r.event.type === "shell_command_authorized")!;
    expect(rec).toBeDefined(); // present at the moment the reply arrived
    expect(rec.event.detail).toMatchObject({
      opId: op.opId, participantId, shell: "sh", commandRedacted: "ipconfig /all", commandSha256: sha, commandLength: 13,
    });
    expect(rec.event.actor).toMatchObject({ kind: "technician", userId: "dev:bob" });
  });

  it("an audit append failure yields ok:false/internal and records nothing as authorized", async () => {
    w = await startWorld();
    const { epWs, participantId } = await connectedSession(w, "bob", ["chat", "shell"], ["chat", "shell"]);
    w.h.audit.failNext = 1;
    const r = await ask(epWs, shellOp(participantId));
    expect(r).toMatchObject({ ok: false, reason: "internal" });
    expect(auditOf("shell_command_authorized")).toHaveLength(0);
    // and the next one works again
    expect((await ask(epWs, shellOp(participantId))).ok).toBe(true);
  });

  it("is denied when the ceiling lacks the capability, with a denial audit record", async () => {
    w = await startWorld();
    const { epWs, participantId } = await connectedSession(w, "alice", ["view", "chat"], ["view", "chat", "shell"], { sas: true });
    const r = await ask(epWs, shellOp(participantId));
    expect(r).toMatchObject({ ok: false, reason: "not_authorized_by_server" });
    expect(auditOf("shell_command_denied")[0]!.event.detail).toMatchObject({ reason: "not_authorized_by_server", participantId });
    expect(auditOf("shell_command_denied")[0]!.event.outcome).toBe("denied");
  });

  it("is denied when consent lacks the capability", async () => {
    w = await startWorld();
    const { epWs, participantId } = await connectedSession(w, "bob", ["chat", "shell", "sysinfo"], ["chat", "sysinfo"]);
    expect(await ask(epWs, shellOp(participantId))).toMatchObject({ ok: false, reason: "not_granted" });
    expect((await ask(epWs, sysinfoOp(participantId))).ok).toBe(true);
  });

  it("is denied until the SAS is confirmed, for gated capabilities only", async () => {
    w = await startWorld();
    const { epWs, participantId } = await connectedSession(w, "bob", ["chat", "shell", "sysinfo"], ["chat", "shell", "sysinfo"], { sas: false });
    expect(await ask(epWs, shellOp(participantId))).toMatchObject({ ok: false, reason: "sas_required" });
    expect(await ask(epWs, sysinfoOp(participantId))).toMatchObject({ ok: false, reason: "sas_required" });
    expect((await ask(epWs, chatOp(participantId))).ok).toBe(true); // chat is not SAS-gated
    epWs.send({ type: "sas_result", participantId, matched: true });
    await epWs.quiet("zzz", 100);
    expect((await ask(epWs, shellOp(participantId))).ok).toBe(true);
    epWs.send({ type: "sas_result", participantId, matched: false });
    await epWs.quiet("zzz", 100);
    expect(await ask(epWs, shellOp(participantId))).toMatchObject({ ok: false, reason: "sas_required" });
    expect(w.h.audit.types()).toEqual(expect.arrayContaining(["sas_confirmed", "sas_mismatch"]));
  });

  it("is denied for a removed participant and for unknown participants", async () => {
    w = await startWorld();
    const { tech: bob, sessionId, epWs } = await connectedSession(w, "bob", ["chat", "shell"], ["chat", "shell"]);
    const carol = await TestTech.login(w, "carol");
    const inv = await bob.post(`/sessions/${sessionId}/invitations`, { target: { kind: "user", userId: carol.user.id }, caps: ["chat", "shell"] });
    const pid = (await carol.post(`/invitations/${inv.body.invitation.id}/accept`)).body.participantId;
    epWs.send({ type: "consent", participantId: pid, granted: ["chat", "shell"] });
    epWs.send({ type: "sas_result", participantId: pid, matched: true });
    await epWs.quiet("zzz", 100);
    expect((await ask(epWs, shellOp(pid))).ok).toBe(true);
    await bob.del(`/sessions/${sessionId}/participants/${pid}`);
    expect(await ask(epWs, shellOp(pid))).toMatchObject({ ok: false, reason: "not_authorized_by_server" });
    expect(await ask(epWs, shellOp("no-such-participant"))).toMatchObject({ ok: false, reason: "not_authorized_by_server" });
  });

  it("is denied for web endpoints (they have no shell) and when the summary does not match the op", async () => {
    w = await startWorld();
    const web = await connectedSession(w, "bob", ["view", "chat", "shell"], ["view", "chat", "shell"], { endpointInfo: { kind: "web", platform: "web" } });
    expect(await ask(web.epWs, shellOp(web.participantId))).toMatchObject({ ok: false, reason: "not_authorized_by_server" });
    const bad = shellOp(web.participantId);
    (bad.summary as Msg).op = "sysinfo.get";
    delete (bad.summary as Msg).shell;
    delete (bad.summary as Msg).commandRedacted;
    delete (bad.summary as Msg).commandSha256;
    delete (bad.summary as Msg).commandLength;
    expect(await ask(web.epWs, bad)).toMatchObject({ ok: false, reason: "bad_request" });
    const wrongCap = { ...chatOp(web.participantId), capability: "shell" };
    expect(await ask(web.epWs, wrongCap)).toMatchObject({ ok: false, reason: "bad_request" });
  });

  it("is rate limited to 20 per 10 seconds per participant", async () => {
    w = await startWorld();
    const { epWs, participantId } = await connectedSession(w, "bob", ["chat"], ["chat"]);
    const replies: Msg[] = [];
    for (let i = 0; i < 22; i++) replies.push(await ask(epWs, chatOp(participantId)));
    expect(replies.filter((r) => r.ok)).toHaveLength(20);
    expect(replies[20]).toMatchObject({ ok: false, reason: "rate_limited" });
    expect(auditOf("chat_message").filter((r) => r.event.outcome === "denied")).toHaveLength(2);
  });

  it("op_authorize with made-up participant ids shares one bucket and does not affect the real participant or other sessions (review L2)", async () => {
    w = await startWorld();
    const a = await connectedSession(w, "bob", ["chat"], ["chat"]);
    const b = await connectedSession(w, "alice", ["chat"], ["chat"], { sas: false });
    for (let i = 0; i < 30; i++) {
      const r = await ask(a.epWs, chatOp(`ghost-${i}`));
      expect(r.ok).toBe(false);
    }
    // the ghosts ran into the limiter together ...
    expect((await ask(a.epWs, chatOp("ghost-x"))).reason).toBe("rate_limited");
    // ... but the real participant, and the other session, are untouched
    expect((await ask(a.epWs, chatOp(a.participantId))).ok).toBe(true);
    expect((await ask(b.epWs, chatOp(b.participantId))).ok).toBe(true);
  });

  it("limits sysinfo to one per 5 seconds per participant", async () => {
    w = await startWorld();
    const { epWs, participantId } = await connectedSession(w, "bob", ["chat", "sysinfo"], ["chat", "sysinfo"]);
    expect((await ask(epWs, sysinfoOp(participantId))).ok).toBe(true);
    expect(await ask(epWs, sysinfoOp(participantId))).toMatchObject({ ok: false, reason: "rate_limited" });
    expect(auditOf("sysinfo_read_authorized")).toHaveLength(1);
    expect(auditOf("sysinfo_read_denied")).toHaveLength(1);
  });

  it("refuses a reused opId and unknown results, and audits op_result as endpoint-reported", async () => {
    w = await startWorld();
    const { epWs, participantId } = await connectedSession(w, "bob", ["chat", "shell", "files_push", "files_pull"], ["chat", "shell", "files_push", "files_pull"]);
    const op = shellOp(participantId, "echo hi");
    expect((await ask(epWs, op)).ok).toBe(true);
    expect(await ask(epWs, op)).toMatchObject({ ok: false, reason: "bad_request" });
    epWs.send({ type: "op_result", opId: "never-authorized", outcome: "completed", detail: {} });
    expect((await epWs.next("error")).code).toBe("bad_request");
    epWs.send({ type: "op_result", opId: op.opId, outcome: "completed", detail: { exitCode: 0, signal: null, durationMs: 12, stdoutBytes: 3, stderrBytes: 0, truncated: false } });
    await epWs.quiet("zzz", 100);
    const fin = auditOf("shell_command_finished")[0]!;
    expect(fin.event.source).toBe("endpoint");
    expect(fin.event.actor.kind).toBe("endpoint");
    expect(fin.event.detail).toMatchObject({ opId: op.opId, outcome: "completed", exitCode: 0, durationMs: 12, stdoutBytes: 3, truncated: false });
    epWs.send({ type: "op_result", opId: op.opId, outcome: "completed", detail: {} });
    expect((await epWs.next("error")).code).toBe("bad_request"); // already finished
    expect(auditOf("shell_command_finished")).toHaveLength(1);

    // file push / pull flows
    const push: Msg = { type: "op_authorize", opId: randomUUID(), participantId, capability: "files_push", op: "file.push", summary: { op: "file.push", name: "a.txt", size: 3, sha256: sha } };
    expect((await ask(epWs, push)).ok).toBe(true);
    expect(auditOf("file_push_authorized")[0]!.event.detail).toMatchObject({ name: "a.txt", size: 3, sha256: sha });
    epWs.send({ type: "op_result", opId: push.opId, outcome: "completed", detail: { savedAs: "a (1).txt", sha256: sha, bytes: 3 } });
    const pull: Msg = { type: "op_authorize", opId: randomUUID(), participantId, capability: "files_pull", op: "file.pull", summary: { op: "file.pull", path: "/home/u/x.txt", size: 9, sha256: sha } };
    expect((await ask(epWs, pull)).ok).toBe(true);
    epWs.send({ type: "op_result", opId: pull.opId, outcome: "declined_by_employee", detail: {} });
    await epWs.quiet("zzz", 100);
    expect(auditOf("file_push_finished")[0]!.event.detail).toMatchObject({ savedAs: "a (1).txt", bytes: 3, outcome: "completed" });
    expect(auditOf("file_pull_finished")[0]!.event).toMatchObject({ outcome: "denied", detail: { outcome: "declined_by_employee", path: "/home/u/x.txt" } });
  });

  it("redacts secrets in logged commands even if the agent forgot to, and never logs chat text", async () => {
    w = await startWorld();
    const { epWs, participantId } = await connectedSession(w, "bob", ["chat", "shell"], ["chat", "shell"]);
    await ask(epWs, shellOp(participantId, "net use x: \\\\srv\\share /user:a password=hunter2"));
    const rec = auditOf("shell_command_authorized")[0]!;
    expect(JSON.stringify(rec)).not.toContain("hunter2");
    expect(rec.event.detail?.commandRedacted).toContain("[REDACTED]");
    await ask(epWs, chatOp(participantId));
    expect(auditOf("chat_message")[0]!.event.detail).toMatchObject({ direction: "to_endpoint", length: 5 });
    expect(Object.keys(auditOf("chat_message")[0]!.event.detail!)).not.toContain("text");
  });

  it("a technician cannot send op_authorize", async () => {
    w = await startWorld();
    const { techWs, participantId } = await connectedSession(w, "bob", ["chat", "shell"], ["chat", "shell"]);
    techWs.send(shellOp(participantId));
    expect((await techWs.next("error")).code).toBe("bad_request");
    expect(auditOf("shell_command_authorized")).toHaveLength(0);
  });

  it("denies everything after the session ended", async () => {
    w = await startWorld();
    const { tech, sessionId, epWs, participantId } = await connectedSession(w, "bob", ["chat"], ["chat"]);
    await tech.post(`/sessions/${sessionId}/end`);
    await epWs.waitFor("end");
    // The socket is closed; ask the manager directly.
    const r = await w.h.manager.authorizeOp(sessionId, chatOp(participantId) as never);
    expect(r).toMatchObject({ ok: false, reason: "session_ended" });
  });
});

describe("socket hygiene", () => {
  it("closes with 4400 after 11 invalid messages (at the 10th)", async () => {
    w = await startWorld();
    const { epWs } = await connectedSession(w, "bob", ["chat"], ["chat"]);
    for (let i = 0; i < 11; i++) {
      try {
        epWs.send({ type: "nonsense", i });
      } catch {
        /* closed already */
      }
    }
    expect((await epWs.waitClose()).code).toBe(4400);
  });

  it("closes the socket after two missed pongs", async () => {
    w = await startWorld({ deps: { hub: { heartbeatMs: 40 } } });
    const bob = await TestTech.login(w, "bob");
    const s = await bob.createSession(["view"]);
    const techWs = await bob.connectOk(s.sessionId);
    const code = await techWs.waitClose(2000);
    expect(code.code).toBe(4408);
    expect(techWs.of("ping").length).toBeGreaterThanOrEqual(2);
  });

  it("keeps a socket that answers pings", async () => {
    w = await startWorld({ deps: { hub: { heartbeatMs: 40 } } });
    const bob = await TestTech.login(w, "bob");
    const s = await bob.createSession(["view"]);
    const techWs = await bob.connectOk(s.sessionId);
    techWs.ws.on("message", (d) => {
      if (JSON.parse(String(d)).type === "ping") techWs.send({ type: "pong" });
    });
    await new Promise((r) => setTimeout(r, 300));
    expect(techWs.closed).toBeUndefined();
    techWs.close();
  });

  it("closes with 4429 when a socket floods more than its burst", async () => {
    w = await startWorld();
    const bob = await TestTech.login(w, "bob");
    const s = await bob.createSession(["view"]);
    const techWs = await bob.connectOk(s.sessionId);
    for (let i = 0; i < 400; i++) {
      try {
        techWs.send({ type: "pong" });
      } catch {
        break;
      }
    }
    expect((await techWs.waitClose()).code).toBe(4429);
  });

  it("drops oversize and binary frames", async () => {
    w = await startWorld();
    const c = await WsClient.connect(w.wsUrl);
    c.ws.send(Buffer.from([1, 2, 3]));
    expect((await c.waitFor("error")).code).toBe("bad_request");
    c.ws.send("x".repeat(70 * 1024));
    expect((await c.waitClose()).code).toBe(1009);
  });
});
