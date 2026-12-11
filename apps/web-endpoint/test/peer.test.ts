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

async function setup() {
  w = await startWorld();
  const bob = await TestTech.login(w, "bob");
  const s = await bob.createSession(["chat"]);
  const ep = new WebEndpoint({
    baseUrl: w.base,
    fetchFn: fetch,
    WebSocketCtor: WebSocket,
    RTCPeerConnection: NodeRtc as never,
    createDtlsIdentity,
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
  await until(() => events.includes("sas"));
  return { ep, pid, client, seen };
}

describe("web endpoint over real loopback WebRTC: commit-before-reveal and a typed security code", () => {
  it("commits first, then answers with the nonce; the code the technician reads out is accepted", async () => {
    const { ep, pid, client, seen } = await setup();
    expect(seen[0]).toBe("commit_request");
    expect(seen.indexOf("offer")).toBeGreaterThan(0);
    expect(ep.confirmSas(pid, `${client.sas!.slice(0, 3)} ${client.sas!.slice(3)}`)).toBe(true);
    await until(() => w!.h.audit.types().includes("sas_confirmed"));
    client.close();
  });

  it("refuses a wrong code, closes the peer and audits a mismatch", async () => {
    const { ep, pid, client } = await setup();
    expect(ep.confirmSas(pid, client.sas === "000000" ? "000001" : "000000")).toBe(false);
    await until(() => w!.h.audit.types().includes("sas_mismatch"));
    client.close();
  });
});
