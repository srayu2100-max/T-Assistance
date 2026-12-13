import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { POLICY, startSvcRig, until, type SvcRig } from "./helpers/service-rig.js";

let rig: SvcRig | undefined;
afterEach(async () => {
  await rig?.cleanup();
  rig = undefined;
});

describe("the service over time", () => {
  it("an empty bell makes the device poll; a join after a lost link polls again", async () => {
    rig = await startSvcRig();
    await rig.bootAndApprove();
    const polls = () => rig!.talio.calls.filter((c) => c.action === "device.poll").length;
    const before = polls();
    rig.rt.bell(rig.talio.devices.get(rig.assetId())!.doorbell);
    await until(() => polls() > before, 4000, "poll after the bell");
    const joins = rig.rt.joins.length;
    rig.rt.dropAll();
    await until(() => rig!.rt.joins.length > joins, 8000, "re-join");
    expect(rig.svc.realtimeJoined).toBe(true);
  });

  it("a restart keeps its identity and its counters (no second enrolment, counters keep growing)", async () => {
    rig = await startSvcRig();
    await rig.bootAndApprove();
    const id = rig.assetId();
    const saved = JSON.parse(readFileSync(join(rig.dataDir, "state.json"), "utf8"));
    await rig.svc.stop();
    const { DeviceService } = await import("../src/service/service.js");
    const { LocalLog } = await import("../src/locallog.js");
    const { rtc } = await import("./helpers/e2e.js");
    const again = new DeviceService({ config: rig.config, configFile: rig.configFile, dataDir: rig.dataDir, log: new LocalLog(join(rig.dir, "logs2")), helperPath: join(rig.dir, "ta-helper"), key: rig.key, presence: rig.presence, rtc, tray: false, realtime: { backoffMs: 50 }, intervals: { heartbeatMs: 300, pendingMs: 100, presenceMs: 100, enrolWatchMs: 100, trayMs: 100 } });
    const before = rig.talio.calls.filter((c) => c.action === "device.heartbeat").length;
    await again.start();
    await until(() => rig!.talio.calls.filter((c) => c.action === "device.heartbeat").length > before, 4000, "heartbeat after restart");
    expect(rig.talio.devices.size).toBe(1);
    expect(again.currentState?.assetId).toBe(id);
    expect(JSON.parse(readFileSync(join(rig.dataDir, "state.json"), "utf8")).ctrReserved).toBeGreaterThanOrEqual(saved.ctrReserved);
    await again.stop();
  });

  it("revoked on the server: the service stops, forgets its state and its key, and waits for a new enrol.json", async () => {
    rig = await startSvcRig();
    await rig.bootAndApprove();
    rig.talio.remove(rig.assetId());
    await until(() => rig!.svc.currentState === null, 8000, "state cleared");
    expect(existsSync(join(rig.dataDir, "state.json"))).toBe(false);
    expect(rig.key.exists).toBe(false);
    await until(() => !rig!.svc.realtimeJoined, 4000, "doorbell left");
    // a fresh enrol.json enrols again, with a new key
    rig.enrolFile();
    await until(() => rig!.talio.devices.size === 2, 8000, "re-enrolment");
    expect(rig.svc.currentState?.assetId).toBe([...rig.talio.devices.keys()][1]);
  });

  it("a revoke message in the mailbox does the same", async () => {
    rig = await startSvcRig();
    await rig.bootAndApprove();
    (rig.talio as any).mail?.(rig.talio.devices.get(rig.assetId()), { type: "revoke" });
    await until(() => rig!.svc.currentState === null, 8000, "state cleared");
  });

  it("a policy mail replaces the stored policy (and is still cut by the local cap when used)", async () => {
    rig = await startSvcRig({ local: { maxCaps: ["sysinfo"], allowWhenNobody: true } });
    await rig.bootAndApprove();
    rig.talio.setPolicy(rig.assetId(), { ...POLICY, caps: ["sysinfo", "shell"], maxMinutes: 15 });
    await until(() => rig!.svc.currentState?.policy?.maxMinutes === 15, 8000, "policy applied");
    const s = rig.jump({ requested: ["shell"] });
    await until(() => s.status === "declined", 8000, "refusal");
    expect(rig.talio.audit.find((a) => a.type === "unattended_session_refused")?.detail?.reason).toBe("local_cap");
  });
});

describe("enrolment edge cases", () => {
  it("a rejected token is not retried and the file stays for the administrator", async () => {
    rig = await startSvcRig();
    rig.enrolFile();
    const f = join(rig.dataDir, "enrol.json");
    const bad = JSON.parse(readFileSync(f, "utf8"));
    bad.token = "A".repeat(43);
    (await import("node:fs")).writeFileSync(f, JSON.stringify(bad));
    await rig.svc.start();
    await until(() => rig!.talio.calls.some((c) => c.action === "device.enrol" && c.status === 404), 4000, "rejection");
    await new Promise((r) => setTimeout(r, 500));
    expect(rig.talio.calls.filter((c) => c.action === "device.enrol")).toHaveLength(1);
    expect(rig.svc.currentState).toBeNull();
  });

  it("an enrol.json for another server is ignored, never followed", async () => {
    rig = await startSvcRig();
    rig.enrolFile();
    const f = join(rig.dataDir, "enrol.json");
    const e = JSON.parse(readFileSync(f, "utf8"));
    e.url = "https://other.example/functions/v1/talio-tassist";
    (await import("node:fs")).writeFileSync(f, JSON.stringify(e));
    await rig.svc.start();
    await new Promise((r) => setTimeout(r, 500));
    expect(rig.talio.calls.filter((c) => c.action === "device.enrol")).toHaveLength(0);
  });

  it("an expired enrol.json is ignored", async () => {
    rig = await startSvcRig();
    rig.enrolFile();
    const f = join(rig.dataDir, "enrol.json");
    const e = JSON.parse(readFileSync(f, "utf8"));
    e.expiresAt = "2020-01-01T00:00:00Z";
    (await import("node:fs")).writeFileSync(f, JSON.stringify(e));
    await rig.svc.start();
    await new Promise((r) => setTimeout(r, 400));
    expect(rig.talio.devices.size).toBe(0);
  });

  it("with no unattended block yet, the first enrol.json supplies the local cap, written once to agent.config.json", async () => {
    rig = await startSvcRig({ local: null, enrolPolicy: { caps: ["sysinfo", "chat"], whenNobody: "nobody" } });
    rig.enrolFile();
    await rig.svc.start();
    await until(() => rig!.talio.devices.size === 1, 8000, "enrolment");
    await until(() => JSON.parse(readFileSync(rig!.configFile, "utf8")).unattended !== undefined, 4000, "cap written");
    const cfg = JSON.parse(readFileSync(rig.configFile, "utf8"));
    expect(cfg.unattended).toMatchObject({ maxCaps: ["sysinfo", "chat"], allowWhenNobody: false });
    expect(cfg.serverUrl).toBe(rig.talio.base);
  });

  it("a computer that is not yet approved takes no Jump", async () => {
    rig = await startSvcRig();
    rig.enrolFile();
    await rig.svc.start();
    await until(() => rig!.talio.devices.size === 1, 8000, "enrolment");
    const s = rig.jump();
    await new Promise((r) => setTimeout(r, 600));
    expect(s.status).toBe("waiting_for_endpoint");
  });
});

describe("Get help", () => {
  it("the tray's help.request (500 characters at most) becomes device.help", async () => {
    rig = await startSvcRig();
    // the service owns the tray helper only when it is on: build this rig with it
    await rig.cleanup();
    rig = await startSvcRig({ service: { tray: true, trayEnv: undefined } });
    await rig.bootAndApprove();
    await until(() => rig!.helper.lines("tray.enable").length > 0, 8000, "tray enabled");
    rig.helper.send({ t: "help.request", problem: "My printer is on fire. ".repeat(40) });
    const d = rig.talio.devices.get(rig.assetId())!;
    await until(() => d.help.length > 0, 8000, "help request");
    expect(d.help[0]!.problem.length).toBeLessThanOrEqual(500);
    expect(d.help[0]!.user).toBe("tester");
  });
});
