import { afterEach, describe, expect, it } from "vitest";
import { AgentClient, type AgentError } from "@t-assistance/rtc-client";
import { rtc, startRig, until, type Rig } from "./helpers/e2e.js";

let rig: Rig | undefined;
afterEach(async () => {
  await rig?.cleanup();
  rig = undefined;
});

const FAKE_FP = Array.from({ length: 32 }, (_, i) => (i * 7 + 3).toString(16).padStart(2, "0").toUpperCase()).join(":");
const audit = (r: Rig) => r.w.h.audit.records.map((x) => x.event);

/** A technician-side client wired to the rig's signaling socket, with an optional man in the middle on the way back. */
function clientVia(r: Rig, tamper?: (m: Record<string, unknown>) => void): AgentClient {
  const c = new AgentClient({ RTCPeerConnection: rtc, iceServers: [], sendSignal: (m) => r.techWs.send(m) });
  r.techWs.ws.on("message", (d) => {
    const m = JSON.parse(String(d)) as Record<string, unknown>;
    if (m.type === "commit" || m.type === "answer" || (m.type === "ice" && m.from === "endpoint")) {
      tamper?.(m);
      void c.handleSignal(m as never).catch(() => undefined);
    }
  });
  return c;
}

describe("SAS commit-before-reveal (review H1)", () => {
  it("a relay that swaps the endpoint's certificate after the commitment is detected, and no data channel opens", async () => {
    rig = await startRig({ noPeer: true, waitSas: false });
    const mitm = clientVia(rig, (m) => {
      // The service (or anything on the path) answers with a certificate other than the committed one.
      if (m.type === "answer") m.sdp = String(m.sdp).replace(/a=fingerprint:sha-256 \S+/i, `a=fingerprint:sha-256 ${FAKE_FP}`);
    });
    const err = (await mitm.connect(10_000).catch((e) => e)) as AgentError;
    expect(err.code).toBe("sas_commitment_failed");
    expect(mitm.isOpen).toBe(false);
    expect(mitm.sas).toBeNull();
    expect(rig.agent.policy.sasOf(rig.participantId)).toBe(false);
  });

  it("a relay that replaces the committed hash is also caught, because the revealed nonce no longer fits", async () => {
    rig = await startRig({ noPeer: true, waitSas: false });
    const mitm = clientVia(rig, (m) => {
      if (m.type === "commit") m.commitment = "cd".repeat(32);
    });
    const err = (await mitm.connect(10_000).catch((e) => e)) as AgentError;
    expect(err.code).toBe("sas_commitment_failed");
  });

  it("an offer that arrives without a prior commitment is never answered", async () => {
    rig = await startRig({ noPeer: true, waitSas: false });
    const pc = new rtc({ iceServers: [] });
    pc.createDataChannel("ctl");
    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    rig.techWs.send({ type: "offer", to: "endpoint", sdp: pc.localDescription!.sdp });
    expect(await rig.techWs.quiet((m) => m.type === "answer", 1200)).toBe(true);
    pc.close();
    expect(rig.ui.sasPrompts).toHaveLength(0);
  });

  it("a commitment is good for one offer only", async () => {
    rig = await startRig({ waitSas: true });
    const pc = new rtc({ iceServers: [] });
    pc.createDataChannel("ctl");
    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    // the first connection consumed its commitment; replaying an offer without a new request gets no answer
    rig.techWs.send({ type: "offer", to: "endpoint", sdp: pc.localDescription!.sdp });
    expect(await rig.techWs.quiet((m) => m.type === "answer", 1200)).toBe(true);
    pc.close();
  });

  it("the employee types the code: a wrong code closes the peer, and a second mismatch ends a session whose only technician is the owner", async () => {
    rig = await startRig({ waitSas: false, answers: { sas: async () => (await new Promise((r) => setTimeout(r, 800)), "000000") } });
    await until(() => !rig!.client.isOpen, 8000, "first peer closed");
    await until(() => audit(rig!).filter((e) => e.type === "sas_mismatch").length === 1, 4000, "first mismatch audited");
    expect(rig.agent.policy.has(rig.participantId)).toBe(true);
    const second = clientVia(rig);
    await second.connect(10_000).catch(() => undefined);
    // The only technician here is the owner: two mismatches end the session (a guest would be removed; see sharing.test.ts).
    await until(() => audit(rig!).some((e) => e.type === "session_ended"), 8000, "session ended after the second mismatch");
    expect(audit(rig).filter((e) => e.type === "sas_mismatch")).toHaveLength(2);
    await until(() => !rig!.agent.policy.has(rig!.participantId), 4000, "agent forgot the participant");
    expect(rig.ui.notices.some((n) => /failed for .* again/.test(n.text))).toBe(true);
  });

  it("a peer that merely closes sends sas_reset, which the audit log does not count as a mismatch", async () => {
    rig = await startRig();
    rig.client.close();
    await until(() => rig!.agent.policy.sasOf(rig!.participantId) === false, 6000, "agent reset the SAS");
    await rig.techWs.waitFor((m) => m.session?.participants.some((p: { sasConfirmed: boolean }) => p.sasConfirmed === false));
    expect(audit(rig).filter((e) => e.type === "sas_mismatch")).toHaveLength(0);
  });
});

describe("commit/offer rounds are rationed (review N1)", () => {
  /**
   * An interceptor that keeps both legs consistent: every round it asks the endpoint for a fresh commitment,
   * then makes an offer from a brand new certificate, which is exactly what an online grind does.
   */
  async function round(r: Rig): Promise<"answered" | "silent"> {
    const c = clientVia(r);
    const outcome = await c.connect(2500).then(
      () => "answered" as const,
      () => "silent" as const,
    );
    c.close();
    return outcome;
  }

  it("the agent stops answering after the per-session cap, warns, closes the peer and counts a mismatch", async () => {
    rig = await startRig({ noPeer: true, waitSas: false, agent: { sasRoundLimits: { minGapMs: 0, perWindow: 100, perSession: 3 } }, answers: { sas: () => new Promise<string | null>(() => undefined) } });
    const results: string[] = [];
    for (let i = 0; i < 3; i++) results.push(await round(rig));
    expect(results).toEqual(["answered", "answered", "answered"]);
    // round 4 gets no commitment at all: nothing for the interceptor to work with
    expect(await round(rig)).toBe("silent");
    await until(() => rig!.ui.notices.some((n) => n.kind === "warning" && /security check failed/.test(n.text)), 4000, "warning");
    expect(audit(rig).filter((e) => e.type === "sas_mismatch").length).toBeGreaterThanOrEqual(1);
    // a further attempt counts again, and a second failure ends a session whose only technician is the owner
    expect(await round(rig)).toBe("silent");
    await until(() => audit(rig!).some((e) => e.type === "session_ended"), 6000, "session ended");
  }, 60_000);

  it("rounds closer together than the minimum gap are refused", async () => {
    rig = await startRig({ noPeer: true, waitSas: false, agent: { sasRoundLimits: { minGapMs: 1500, perWindow: 100, perSession: 100 } }, answers: { sas: () => new Promise<string | null>(() => undefined) } });
    expect(await round(rig)).toBe("answered");
    expect(await round(rig)).toBe("silent");
    // a retry that is too fast is ignored: no warning, no mismatch, nobody removed
    await new Promise((r) => setTimeout(r, 400));
    expect(audit(rig).some((e) => e.type === "sas_mismatch")).toBe(false);
    expect(rig.ui.notices.some((n) => n.kind === "warning")).toBe(false);
    expect(rig.agent.policy.has(rig.participantId)).toBe(true);
  }, 30_000);

  it("ten honest reconnects, each confirmed by a typed code, never raise a warning (review V1)", async () => {
    rig = await startRig({ noPeer: true, waitSas: false, agent: { sasRoundLimits: { minGapMs: 0 } } });
    for (let i = 0; i < 10; i++) {
      const c = clientVia(rig);
      rig.ui.sasSource = () => c.waitForSas(8000).catch(() => null);
      await c.connect(10_000);
      await until(() => rig!.agent.policy.sasOf(rig!.participantId), 5000, `round ${i} confirmed`);
      c.close();
      await until(() => !rig!.agent.policy.sasOf(rig!.participantId), 5000, `round ${i} peer dropped`);
    }
    expect(rig.ui.notices.filter((n) => n.kind === "warning")).toEqual([]);
    expect(audit(rig).filter((e) => e.type === "sas_mismatch")).toHaveLength(0);
    expect(audit(rig).filter((e) => e.type === "sas_confirmed")).toHaveLength(10);
  }, 90_000);

  it("a consistent interceptor that is never confirmed by a typed code is still stopped after the cap, even after honest rounds (V1)", async () => {
    rig = await startRig({ noPeer: true, waitSas: false, agent: { sasRoundLimits: { minGapMs: 0, perWindow: 100, perSession: 3 } }, answers: { sas: () => new Promise<string | null>(() => undefined) } });
    for (let i = 0; i < 3; i++) expect(await round(rig)).toBe("answered");
    expect(await round(rig)).toBe("silent"); // unconfirmed budget spent
    await until(() => rig!.ui.notices.some((n) => n.kind === "warning"), 4000, "warning");
  }, 60_000);

  it("the window cap applies on its own", async () => {
    rig = await startRig({ noPeer: true, waitSas: false, agent: { sasRoundLimits: { minGapMs: 0, perWindow: 2, perSession: 100 } }, answers: { sas: () => new Promise<string | null>(() => undefined) } });
    expect(await round(rig)).toBe("answered");
    expect(await round(rig)).toBe("answered");
    expect(await round(rig)).toBe("silent");
  }, 30_000);
});
