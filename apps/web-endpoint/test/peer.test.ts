import { afterEach, describe, expect, it } from "vitest";
import { RTCPeerConnection as NodeRtc } from "node-datachannel/polyfill";
import { AgentClient, type PeerConnectionCtor } from "@t-assistance/rtc-client";
import { TestTech, startWorld, type World } from "../../../services/session-service/test/helpers/harness.js";
import { createDtlsIdentity } from "../../../agents/node-agent/src/dtls.js";
import { WebEndpoint } from "../src/endpoint.js";

let w: World | undefined;
afterEach(async () => {
  await w?.close();
  w = undefined;
});

async function until(fn: () => boolean, ms = 8000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (fn()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error("timeout");
}

async function setup(limits: Record<string, number> = {}) {
  w = await startWorld({ deps: { hub: { roundBurst: 1000, roundIntervalMs: 1 } } });
  const bob = await TestTech.login(w, "bob");
  const s = await bob.createSession(["chat"]);
  const ep = new WebEndpoint({
    baseUrl: w.base,
    fetchFn: fetch,
    WebSocketCtor: WebSocket,
    RTCPeerConnection: NodeRtc as never,
    createDtlsIdentity,
    sasRoundLimits: limits,
  });
  const events: string[] = [];
  let pid = "";
  ep.on((e) => {
    events.push(e.type);
    if (e.type === "request") pid = e.request.participantId;
  });
  await ep.join(s.code);
  await ep.connect();
  await until(() => pid !== "");
  ep.approve(pid, ["chat"]);
  const techWs = await bob.connectOk(s.sessionId);
  await techWs.waitFor((m) => m.session?.participants.some((p: { state: string }) => p.state === "active"));
  const seen: string[] = [];
  const client = new AgentClient({ RTCPeerConnection: NodeRtc as unknown as PeerConnectionCtor, iceServers: [], sendSignal: (m) => (seen.push(m.type), techWs.send(m)) });
  techWs.ws.on("message", (d) => {
    const m = JSON.parse(String(d));
    if (m.type === "commit" || m.type === "answer" || (m.type === "ice" && m.from === "endpoint")) void client.handleSignal(m).catch(() => undefined);
  });
  await client.connect(15_000);
  await until(() => events.includes("sas") && client.sas !== null);
  return { ep, pid, client, seen, techWs, events };
}

describe("web endpoint over real loopback WebRTC: commit-before-reveal and a typed security code", () => {
  it("commits first, then answers with the nonce; the code the technician reads out is accepted", async () => {
    const { ep, pid, client, seen } = await setup();
    expect(seen[0]).toBe("commit_request");
    expect(seen.indexOf("offer")).toBeGreaterThan(0);
    const caps: boolean[] = [];
    client.onCaps((_effective, confirmed) => caps.push(confirmed));
    expect(ep.confirmSas(pid, `${client.sas!.slice(0, 3)} ${client.sas!.slice(3)}`)).toBe(true);
    await until(() => caps.includes(true)); // audit L2: the console is told the code was typed correctly
    await until(() => w!.h.audit.types().includes("sas_confirmed"));
    client.close();
  });

  it("refuses a wrong code, closes the peer and audits a mismatch", async () => {
    const { ep, pid, client } = await setup();
    expect(ep.confirmSas(pid, client.sas === "000000" ? "000001" : "000000")).toBe(false);
    await until(() => w!.h.audit.types().includes("sas_mismatch"));
    client.close();
  });

  it("holds technician chat until the code is typed correctly (review N2)", async () => {
    const { ep, pid, client } = await setup();
    const shown: string[] = [];
    ep.on((e) => e.type === "chat" && shown.push(e.text));
    client.chat("Your security code is 111 111");
    await new Promise((r) => setTimeout(r, 400));
    expect(shown).toEqual([]);
    expect(ep.confirmSas(pid, client.sas!)).toBe(true);
    await until(() => shown.length === 1);
    expect(shown[0]).toContain("111 111");
    client.close();
  });

  it("refuses a further commit/offer round past the cap, warns, and removes the technician on the second failure (review N1)", async () => {
    const { ep, techWs, events, pid, client } = await setup({ minGapMs: 0, perWindow: 100, perSession: 1 });
    const warnings: string[] = [];
    ep.on((e) => e.type === "notice" && e.level === "warning" && warnings.push(e.text));
    techWs.send({ type: "commit_request", to: "endpoint" });
    await until(() => warnings.length === 1);
    expect(warnings[0]).toMatch(/Too many security-check rounds/);
    expect(await techWs.quiet((m) => m.type === "commit", 600)).toBe(true);
    techWs.send({ type: "commit_request", to: "endpoint" });
    await until(() => warnings.length === 2);
    expect(warnings[1]).toMatch(/removed/);
    await until(() => w!.h.audit.types().filter((t) => t === "sas_mismatch").length === 2);
    void events;
    void pid;
    client.close();
  });
});
