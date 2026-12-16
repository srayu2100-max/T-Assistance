// M4-A acceptance: the rules of design 5.4 end to end. The agent runs as the service does (DeviceService), the technician is an AgentClient behind the fake
// Talio relay, the helper is the fake helper. Real WebRTC on loopback.
import { afterEach, describe, expect, it } from "vitest";
import { verifyDeviceCommit, type Capability, type DevicePolicy } from "@t-assistance/protocol";
import type { AgentClient } from "@t-assistance/rtc-client";
import { NOBODY_THERE, POLICY, SIGNED_IN, startSvcRig, until, type SvcRig, type SvcRigOptions } from "./helpers/service-rig.js";
import type { FakeSession } from "./helpers/fake-talio.js";

let rig: SvcRig | undefined;
afterEach(async () => {
  await rig?.cleanup();
  rig = undefined;
});

const pol = (p: Partial<DevicePolicy> = {}): DevicePolicy => ({ ...POLICY, ...p });

async function boot(policy: DevicePolicy, o: SvcRigOptions = {}): Promise<SvcRig> {
  rig = await startSvcRig({ ...o, enrolPolicy: { ...policy } });
  await rig.bootAndApprove(policy);
  return rig;
}

/** The technician side: wait for the person's decision, then connect the peer. */
async function techConnect(r: SvcRig, s: FakeSession): Promise<{ client: AgentClient; hello: unknown }> {
  await until(() => s.consents.length > 0, 8000, "the consent decision");
  const { client } = await r.tech(s);
  const hello = await client.connect(15_000);
  return { client, hello };
}
const refusals = (r: SvcRig) => r.talio.audit.filter((a) => a.type === "unattended_session_refused").map((a) => a.detail?.reason);

describe("bell, poll, Jump", () => {
  it("rings the bell, polls, and accepts the Jump", async () => {
    const r = await boot(pol());
    const s = r.jump({ requested: ["sysinfo"] });
    await until(() => s.status !== "waiting_for_endpoint", 8000, "accept");
    expect(r.talio.audit.map((a) => a.type)).toContain("unattended_session_accepted");
    expect(r.talio.calls.some((c) => c.action === "device.poll")).toBe(true);
  });
});

describe("who may be reached when", () => {
  it("policy nobody + nobody present: refused nobody_present, audited, and no helper is started", async () => {
    const r = await boot(pol({ whenNobody: "nobody" }));
    r.presence.info = NOBODY_THERE;
    const s = r.jump({ roles: ["senior_technician"] });
    await until(() => s.status === "declined", 8000, "refusal");
    expect(refusals(r)).toEqual(["nobody_present"]);
    expect(r.helper.lines("start")).toHaveLength(0);
  });

  it("policy senior + nobody present: a technician without the senior role is refused policy_denied", async () => {
    const r = await boot(pol({ whenNobody: "senior" }));
    r.presence.info = NOBODY_THERE;
    const s = r.jump({ roles: ["technician"] });
    await until(() => s.status === "declined", 8000, "refusal");
    expect(refusals(r)).toEqual(["policy_denied"]);
  });

  it("policy senior + nobody present: a senior technician is let in", async () => {
    const r = await boot(pol({ whenNobody: "senior" }));
    r.presence.info = NOBODY_THERE;
    const s = r.jump({ roles: ["senior_technician"] });
    await until(() => s.consents.length > 0, 8000, "consent");
    expect(s.consents[0]).toEqual(["sysinfo"]);
    expect(refusals(r)).toEqual([]);
  });

  it("the local cap lacks nobody-present: a senior technician is still refused (local_cap)", async () => {
    const r = await boot(pol({ whenNobody: "senior" }), { local: { maxCaps: ["sysinfo"], allowWhenNobody: false } });
    r.presence.info = NOBODY_THERE;
    const s = r.jump({ roles: ["senior_technician"] });
    await until(() => s.status === "declined", 8000, "refusal");
    expect(refusals(r)).toEqual(["local_cap"]);
  });

  it("outside the allowed hours: refused outside_hours", async () => {
    const r = await boot(pol({ hours: [] }));
    const s = r.jump();
    await until(() => s.status === "declined", 8000, "refusal");
    expect(refusals(r)).toEqual(["outside_hours"]);
  });
});

describe("the banner follows who is signed in, not who is active (review M2)", () => {
  it("signed in but the screen is locked and idle for hours: the policy treats the computer as unattended, and the banner is still shown", async () => {
    const r = await boot(pol({ whenNobody: "senior" }));
    r.presence.info = { ...SIGNED_IN, locked: true, idleS: 7200 };
    const s = r.jump({ requested: ["sysinfo", "view"], roles: ["senior_technician"] });
    const { client } = await techConnect(r, s);
    await client.waitForSas(8000);
    client.sendDeviceVerified();
    await until(() => r.helper.lines().some((l) => l.startsWith("recv banner.show")), 8000, "the banner");
  });
  it("nobody signed in at all: no banner is shown", async () => {
    const r = await boot(pol({ whenNobody: "senior" }));
    r.presence.info = NOBODY_THERE;
    const s = r.jump({ requested: ["sysinfo"], roles: ["senior_technician"] });
    const { client } = await techConnect(r, s);
    await client.waitForSas(8000);
    client.sendDeviceVerified();
    await until(async () => (await client.sysinfo(3000).then(() => true, () => false)) as boolean, 8000, "verified");
    expect(r.helper.lines().some((l) => l.startsWith("recv banner.show"))).toBe(false);
  });
});

describe("notify: the banner comes first", () => {
  it("someone present + notify: banner.show before anything else is granted; the person's End button ends the session as ended_by_person", async () => {
    const r = await boot(pol({ whenPresent: "notify" }));
    const s = r.jump({ requested: ["sysinfo", "chat"] });
    await until(() => s.consents.length > 0, 8000, "consent");
    const lines = r.helper.lines();
    const banner = lines.findIndex((l) => l.startsWith("recv banner.show"));
    expect(banner).toBeGreaterThanOrEqual(0);
    expect(lines.slice(0, banner).some((l) => l.startsWith("ask "))).toBe(false);
    expect(lines.filter((l) => l.startsWith("ask "))).toHaveLength(0); // notify never asks
    expect(s.consents[0]).toEqual(expect.arrayContaining(["sysinfo", "chat"]));
    const { client } = await techConnect(r, s);
    expect(client.isOpen).toBe(true);
    r.helper.press("end");
    await until(() => s.status === "ended", 8000, "end");
    expect(r.talio.audit.map((a) => a.type)).toContain("ended_by_person");
    expect(s.endBy).toBe("person");
  });
});

describe("ask", () => {
  it("shows the consent dialog and a person who says no is refused (never downgraded to notify)", async () => {
    const r = await boot(pol({ whenPresent: "ask" }), { helperEnv: { FAKE_HELPER_CONSENT: "decline" } });
    const s = r.jump();
    await until(() => s.status === "declined" || s.status === "ended", 8000, "refusal");
    expect(refusals(r)).toContain("declined_by_employee");
    expect(r.helper.lines("ask ")[0]).toContain('"timeoutS":60');
  });

  it("no answer in time: refused declined_by_employee", async () => {
    rig = await startSvcRig({ enrolPolicy: pol({ whenPresent: "ask" }), helperEnv: { FAKE_HELPER_CONSENT: "silent" }, service: { askTimeoutMs: 300 } });
    await rig.bootAndApprove(pol({ whenPresent: "ask" }));
    const s = rig.jump();
    await until(() => s.status === "declined" || s.status === "ended", 8000, "refusal");
    expect(refusals(rig)).toContain("declined_by_employee");
  });

  it("grant: the typed security code is also required before the device signature counts", async () => {
    const r = await boot(pol({ whenPresent: "ask" }));
    const s = r.jump({ requested: ["sysinfo"] });
    const { client } = await techConnect(r, s);
    const sas = await client.waitForSas(8000);
    expect(s.commits[0]!.deviceSig).toBeTruthy();
    const key = await r.key.publicKey();
    expect(await verifyDeviceCommit(key, s.id, s.participant.id, s.commits[0]!.commitment, s.commits[0]!.deviceSig!)).toBe(true);
    client.sendDeviceVerified();
    // verified by the console but nobody has typed the code yet: still refused
    await expect(client.sysinfo(3000)).rejects.toMatchObject({ code: "sas_required" });
    expect(r.helper.lines("ask ").some((l) => l.includes('"t":"sas.ask"'))).toBe(true);
    const { writeFileSync } = await import("node:fs");
    writeFileSync(r.helper.sasFile, sas.replace(/\D/g, ""));
    await until(async () => (await client.sysinfo(3000).then(() => true, () => false)) as boolean, 8000, "sysinfo after the typed code");
    expect(s.sasResults.map((x) => x.via)).toEqual(expect.arrayContaining(["device_key", "typed"]));
  });
});

describe("the device signature", () => {
  it("verifies with the enrolled key; a console that pins another key refuses and sends no device_verified, so nothing runs (sas_required)", async () => {
    const r = await boot(pol({ whenPresent: "notify" }));
    const s = r.jump({ requested: ["sysinfo"] });
    const { client } = await techConnect(r, s);
    await client.waitForSas(8000);
    const c = s.commits[0]!;
    const other = await (await import("../src/service/devkey.js")).MemDeviceKey.prototype.publicKey.call(new (await import("../src/service/devkey.js")).MemDeviceKey());
    expect(await verifyDeviceCommit(other, s.id, s.participant.id, c.commitment, c.deviceSig!)).toBe(false);
    expect(await verifyDeviceCommit(await r.key.publicKey(), s.id, s.participant.id, c.commitment, c.deviceSig!)).toBe(true);
    // the console that pins the wrong key sends nothing: the agent keeps asking for the typed code, so sysinfo is refused
    await expect(client.sysinfo(3000)).rejects.toMatchObject({ code: "sas_required" });
    expect(s.sasResults).toEqual([]);
  });

  it("after device_verified, sysinfo works without a typed code (notify)", async () => {
    const r = await boot(pol({ whenPresent: "notify" }));
    const s = r.jump({ requested: ["sysinfo"] });
    const { client } = await techConnect(r, s);
    await client.waitForSas(8000);
    client.sendDeviceVerified();
    await until(async () => (await client.sysinfo(3000).then(() => true, () => false)) as boolean, 8000, "sysinfo");
    expect(s.sasResults).toEqual([{ matched: true, via: "device_key" }]);
    expect(r.helper.lines("ask ").filter((l) => l.includes("sas.ask"))).toHaveLength(0);
  });
});

describe("the local cap and elevation", () => {
  it("shell is never effective when the local cap lacks it, though the server allows it (not_granted)", async () => {
    const r = await boot(pol({ whenPresent: "notify" }), { local: { maxCaps: ["sysinfo", "chat"], allowWhenNobody: true } });
    const s = r.jump({ requested: ["sysinfo", "shell"] });
    const { client } = await techConnect(r, s);
    expect(s.consents[0]).toEqual(["sysinfo"]);
    await client.waitForSas(8000);
    client.sendDeviceVerified();
    await until(async () => (await client.sysinfo(3000).then(() => true, () => false)) as boolean, 8000, "sysinfo");
    await expect(client.exec("sh", "echo hi", { timeoutMs: 3000 }).done).rejects.toMatchObject({ code: "not_granted" });
    expect(r.runas.calls).toEqual([]);
  });

  it("asking only for what the local cap lacks is refused local_cap", async () => {
    const r = await boot(pol(), { local: { maxCaps: ["sysinfo"], allowWhenNobody: true } });
    const s = r.jump({ requested: ["shell"] });
    await until(() => s.status === "declined", 8000, "refusal");
    expect(refusals(r)).toEqual(["local_cap"]);
  });

  async function shellSession(caps: Capability[]): Promise<{ client: AgentClient; s: FakeSession }> {
    const s = rig!.jump({ requested: caps });
    const { client } = await techConnect(rig!, s);
    await client.waitForSas(8000);
    client.sendDeviceVerified();
    await until(async () => (await client.sysinfo(3000).then(() => true, () => false)) as boolean, 8000, "verified");
    return { client, s };
  }

  it("elevated:true without the capability is refused; a normal command runs as the signed-in user", async () => {
    const r = await boot(pol({ whenPresent: "notify" }));
    const { client } = await shellSession(["sysinfo", "shell"]);
    const errors: string[] = [];
    client.onError((e) => errors.push(e.code));
    client.sendRaw(JSON.stringify({ t: "shell.exec", id: "e1e1e1e1-0000-4000-8000-000000000001", shell: "sh", command: "echo hi", elevated: true }));
    await until(() => errors.length > 0, 5000, "refusal");
    expect(errors[0]).toBe("not_granted");
    expect(r.runas.calls).not.toContain(true);
    const res = await client.exec("sh", "echo hi", { timeoutMs: 5000 }).done;
    expect(res.exitCode).toBe(0);
    expect(r.runas.calls).toEqual([false]);
  });

  it("with the elevated capability granted, the operation runs as system", async () => {
    const r = await boot(pol({ whenPresent: "notify" }));
    const { client } = await shellSession(["sysinfo", "shell", "elevated"]);
    client.sendRaw(JSON.stringify({ t: "shell.exec", id: "e1e1e1e1-0000-4000-8000-000000000002", shell: "sh", command: "echo hi", elevated: true }));
    await until(() => r.runas.calls.includes(true), 8000, "the system run");
    expect(r.runas.calls).toEqual([true]);
  });
});

describe("a person signs in during a session", () => {
  it("under ask: view and control pause at once, the shell continues", async () => {
    const r = await boot(pol({ whenPresent: "ask", whenNobody: "senior" }), { helperEnv: { FAKE_HELPER_CONSENT: "silent" } });
    r.presence.info = NOBODY_THERE;
    const s = r.jump({ requested: ["sysinfo", "shell", "view"], roles: ["senior_technician"] });
    const { client } = await techConnect(r, s);
    expect(s.consents[0]).toEqual(expect.arrayContaining(["shell", "view"]));
    const caps: Capability[][] = [];
    client.onCaps((c) => caps.push(c));
    await client.waitForSas(8000);
    client.sendDeviceVerified();
    await until(async () => (await client.sysinfo(3000).then(() => true, () => false)) as boolean, 8000, "verified");
    r.presence.info = SIGNED_IN;
    await until(() => caps.length > 0 && !caps[caps.length - 1]!.includes("view"), 8000, "view paused");
    const last = caps[caps.length - 1]!;
    expect(last).toContain("shell");
    expect(last).not.toContain("view");
    expect(last).not.toContain("control");
    const res = await client.exec("sh", "echo still-here", { timeoutMs: 5000 }).done;
    expect(res.exitCode).toBe(0);
    // the person is asked (the dialog appears) and, with no answer, nothing comes back
    await until(() => r.helper.lines("ask ").some((l) => l.includes("consent.ask")), 8000, "dialog for the person");
  });
});
