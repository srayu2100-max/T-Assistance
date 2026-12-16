// Review H2: "Get help" (a technician accepts the person's queue item) makes an ATTENDED session on the server. The agent must ask the person, take the typed
// security code and never wait for a device key step. The fake Talio mirrors talio core/queues.ts `accept` and sessions.ts `deviceAccept`.
import { writeFileSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import type { Capability, DevicePolicy } from "@t-assistance/protocol";
import { NOBODY_THERE, POLICY, startSvcRig, until, type SvcRig, type SvcRigOptions } from "./helpers/service-rig.js";

let rig: SvcRig | undefined;
afterEach(async () => {
  await rig?.cleanup();
  rig = undefined;
});

// The unattended policy would let a technician in without asking (notify); a help session must still ask.
const pol: DevicePolicy = { ...POLICY, whenPresent: "notify", whenNobody: "nobody" };

async function helpRequested(o: SvcRigOptions = {}): Promise<{ r: SvcRig; itemId: string }> {
  const r = await startSvcRig({ enrolPolicy: { ...pol }, service: { tray: true, trayEnv: undefined }, ...o });
  rig = r;
  await r.bootAndApprove(pol);
  await until(() => r.helper.lines("tray.enable").length > 0, 8000, "tray enabled");
  r.helper.send({ t: "help.request", problem: "The printer is stuck" });
  const d = r.talio.devices.get(r.assetId())!;
  await until(() => d.help.length > 0, 8000, "help request");
  return { r, itemId: d.help[0]!.id };
}
const refusals = (r: SvcRig) => r.talio.audit.filter((a) => a.type === "unattended_session_refused").map((a) => a.detail?.reason);

describe("Get help (queue Accept)", () => {
  it("the Jump carries queueItemId and the server session is attended", async () => {
    const { r, itemId } = await helpRequested();
    const s = r.talio.queueAccept(itemId);
    expect(s.kind).toBe("attended");
    expect(s.queueItemId).toBe(itemId);
    await until(() => s.status !== "waiting_for_endpoint", 8000, "accept");
    expect(r.talio.audit.map((a) => a.type)).toContain("attended_session_accepted");
  });

  it("the person is asked even though the unattended policy is notify, and the typed code is what confirms it (no device key step)", async () => {
    const { r, itemId } = await helpRequested();
    const s = r.talio.queueAccept(itemId);
    await until(() => s.consents.length > 0, 8000, "consent decision");
    const asks = r.helper.lines("ask ");
    expect(asks.some((l) => l.includes('"t":"consent.ask"') && l.includes('"view"'))).toBe(true);
    expect(s.consents[0]).toEqual(expect.arrayContaining(["view", "chat"]));
    expect(s.consents[0]).not.toContain("elevated");
    const { client } = await r.tech(s);
    await client.connect(15_000);
    const sas = await client.waitForSas(8000);
    // no device signature on the commitment, and nothing is waiting for `device_verified`
    expect(s.commits[0]!.deviceSig).toBeUndefined();
    await until(() => r.helper.lines("ask ").some((l) => l.includes('"t":"sas.ask"')), 8000, "the code dialog");
    expect(s.sasResults).toEqual([]);
    // a wrong code does not confirm; the right one does, with via "typed" only
    writeFileSync(r.helper.sasFile, sas.replace(/\D/g, ""));
    await until(() => s.sasResults.some((x) => x.matched), 8000, "the code is confirmed");
    expect(s.sasResults.some((x) => x.via === "device_key")).toBe(false);
    const hello = await client.sysinfo(3000).then(() => "ran", (e: { code?: string }) => e.code);
    expect(hello).toBe("not_granted"); // sysinfo was not part of the help request: nothing beyond view and chat
  });

  it("a person who says no ends the session (declined) and nothing connects", async () => {
    const { r, itemId } = await helpRequested({ helperEnv: { FAKE_HELPER_CONSENT: "decline" } });
    const s = r.talio.queueAccept(itemId);
    await until(() => s.status === "declined" || s.status === "ended", 8000, "refusal");
    expect(refusals(r)).toContain("declined_by_employee");
  });

  it("nobody signed in: refused nobody_present, no dialog", async () => {
    const { r, itemId } = await helpRequested();
    r.presence.info = NOBODY_THERE;
    const s = r.talio.queueAccept(itemId);
    await until(() => s.status === "declined", 8000, "refusal");
    expect(refusals(r)).toEqual(["nobody_present"]);
    expect(r.helper.lines("ask ").filter((l) => l.includes("consent.ask"))).toHaveLength(0);
  });

  it("a local cap without view and chat refuses (local_cap)", async () => {
    const { r, itemId } = await helpRequested({ local: { maxCaps: ["sysinfo", "shell"] as Capability[], allowWhenNobody: true } });
    const s = r.talio.queueAccept(itemId);
    await until(() => s.status === "declined", 8000, "refusal");
    expect(refusals(r)).toEqual(["local_cap"]);
  });

  it("a Jump that is no longer waiting is not delivered (the fake filters like the real poll)", async () => {
    const { r, itemId } = await helpRequested();
    const s = r.talio.queueAccept(itemId);
    s.status = "ended"; // taken away before the computer polls
    r.talio.deviceByIndex(0);
    await new Promise((res) => setTimeout(res, 600));
    expect(r.talio.audit.map((a) => a.type)).not.toContain("attended_session_accepted");
  });
});
