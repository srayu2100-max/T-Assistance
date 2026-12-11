import { afterEach, describe, expect, it } from "vitest";
import { TestTech, startWorld, type World } from "../../../services/session-service/test/helpers/harness.js";
import { WebEndpoint, JoinFailure, type EndpointEvent } from "../src/endpoint.js";

let w: World | undefined;
afterEach(async () => {
  await w?.close();
  w = undefined;
});

class FakeRtc {}
function newEndpoint(world: World) {
  return new WebEndpoint({
    baseUrl: world.base,
    fetchFn: fetch,
    WebSocketCtor: WebSocket,
    RTCPeerConnection: FakeRtc as never,
  });
}

function fakeScreen() {
  const listeners: Array<() => void> = [];
  let stopped = 0;
  const track = { stop: () => void stopped++, addEventListener: (_t: string, fn: () => void) => void listeners.push(fn) };
  const stream = { getTracks: () => [track], getVideoTracks: () => [track] } as unknown as MediaStream;
  return { stream, stopped: () => stopped, endFromBrowser: () => listeners.forEach((l) => l()) };
}

async function until(fn: () => boolean, ms = 4000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (fn()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error("timeout");
}

describe("WebEndpoint against the session service", () => {
  it("joins, shows the verified technician, and shares nothing until the employee approves", async () => {
    w = await startWorld();
    const bob = await TestTech.login(w, "bob");
    const s = await bob.createSession(["view", "chat"]);
    const ep = newEndpoint(w);
    const events: EndpointEvent[] = [];
    ep.on((e) => events.push(e));
    const j = await ep.join(s.code.replace(/(\d{3})(?=\d)/g, "$1 "));
    expect(j.technician.displayName).toBe("Bob (senior technician)");
    expect(j.requested).toEqual(["view", "chat"]);
    await ep.connect();
    await until(() => events.some((e) => e.type === "request"));
    const req = events.find((e) => e.type === "request");
    expect(req?.type === "request" && req.request.technician.email).toBe("bob@dev.invalid");
    // The server session is still not connected: no consent yet
    expect((await bob.get(`/sessions/${s.sessionId}`)).body.session.status).toBe("waiting_for_consent");
    expect(ep.banner()).toBe("Your screen is not being shared");
    expect(ep.sharing).toBe(false);
  });

  it("approve with a screen: consent is recorded, the banner names the technician, Stop revokes view and stops every track", async () => {
    w = await startWorld();
    const bob = await TestTech.login(w, "bob");
    const s = await bob.createSession(["view", "chat"]);
    const ep = newEndpoint(w);
    let pid = "";
    ep.on((e) => e.type === "request" && (pid = e.request.participantId));
    await ep.join(s.code);
    await ep.connect();
    await until(() => pid !== "");
    const screen = fakeScreen();
    ep.approve(pid, ["view", "chat"], screen.stream);
    await until(() => w!.h.audit.types().includes("consent_granted"));
    expect(w.h.audit.records.find((r) => r.event.type === "consent_granted")?.event.detail?.granted).toEqual(["view", "chat"]);
    expect(ep.sharing).toBe(true);
    expect(ep.banner()).toBe("Your screen is shared with Bob (senior technician)");
    await ep.stopSharing();
    expect(screen.stopped()).toBe(1);
    expect(ep.sharing).toBe(false);
    expect(ep.banner()).toBe("Your screen is not being shared");
    await until(() => w!.h.audit.types().includes("consent_changed"));
    const changed = w.h.audit.records.find((r) => r.event.type === "consent_changed")?.event.detail;
    expect(changed?.after).toEqual(["chat"]);
  });

  it("the browser's own Stop sharing button has the same effect", async () => {
    w = await startWorld();
    const bob = await TestTech.login(w, "bob");
    const s = await bob.createSession(["view"]);
    const ep = newEndpoint(w);
    let pid = "";
    ep.on((e) => e.type === "request" && (pid = e.request.participantId));
    await ep.join(s.code);
    await ep.connect();
    await until(() => pid !== "");
    const screen = fakeScreen();
    ep.approve(pid, ["view"], screen.stream);
    await until(() => ep.sharing);
    screen.endFromBrowser();
    await until(() => !ep.sharing);
    expect(ep.banner()).toBe("Your screen is not being shared");
  });

  it("view without a captured screen is not granted; declining is recorded", async () => {
    w = await startWorld();
    const bob = await TestTech.login(w, "bob");
    const s = await bob.createSession(["view", "chat"]);
    const ep = newEndpoint(w);
    let pid = "";
    ep.on((e) => e.type === "request" && (pid = e.request.participantId));
    await ep.join(s.code);
    await ep.connect();
    await until(() => pid !== "");
    ep.approve(pid, ["view", "chat"]); // the picker was cancelled: no stream
    await until(() => w!.h.audit.types().includes("consent_granted"));
    expect(w.h.audit.records.find((r) => r.event.type === "consent_granted")?.event.detail?.granted).toEqual(["chat"]);
    expect(ep.sharing).toBe(false);
  });

  it("declining the technician ends the session as declined", async () => {
    w = await startWorld();
    const bob = await TestTech.login(w, "bob");
    const s = await bob.createSession(["chat"]);
    const ep = newEndpoint(w);
    let pid = "";
    ep.on((e) => e.type === "request" && (pid = e.request.participantId));
    await ep.join(s.code);
    await ep.connect();
    await until(() => pid !== "");
    ep.decline(pid);
    await until(() => w!.h.audit.types().includes("consent_declined"));
    expect((await bob.get(`/sessions/${s.sessionId}`)).body.session.status).toBe("declined");
  });

  it("bad codes give clear messages and never reach the network when malformed", async () => {
    w = await startWorld();
    const ep = newEndpoint(w);
    await expect(ep.join("12345")).rejects.toThrow(JoinFailure);
    await expect(ep.join("123456789")).rejects.toThrow(/not valid/);
  });
});
