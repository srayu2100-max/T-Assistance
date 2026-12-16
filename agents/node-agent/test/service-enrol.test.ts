import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { startSvcRig, until, ANON, type SvcRig } from "./helpers/service-rig.js";

let rig: SvcRig | undefined;
afterEach(async () => {
  await rig?.cleanup();
  rig = undefined;
});

describe("service start, enrolment and the doorbell", () => {
  it("enrols from enrol.json, waits as pending, and subscribes to ta:d:<doorbell> once approved", async () => {
    rig = await startSvcRig();
    rig.enrolFile();
    await rig.svc.start();
    await until(() => rig!.talio.devices.size === 1, 8000, "enrolment");
    const id = rig.assetId();
    // pending: no doorbell yet, no Realtime join, and the enrolment file is gone (the token has done its job)
    await until(() => rig!.svc.currentState?.state === "pending", 4000, "pending state");
    expect(rig.rt.joins).toHaveLength(0);
    expect(existsSync(join(rig.dataDir, "enrol.json"))).toBe(false);
    // the pending state is saved by the enrolment itself; the first heartbeat is the next round (pendingMs later), so wait for it instead of assuming it already ran
    await until(() => rig!.talio.devices.get(id)!.heartbeats.length > 0, 8000, "first heartbeat");
    expect(rig.rt.joins).toHaveLength(0);
    rig.talio.approve(id, rig.talio.devices.get(id)!.policy ?? { whenPresent: "notify", whenNobody: "senior", caps: ["sysinfo"], hours: null, maxMinutes: 60, requireReason: false });
    await until(() => rig!.rt.joins.length === 1, 8000, "doorbell join");
    const d = rig.talio.devices.get(id)!;
    expect(rig.rt.joins[0]!.topic).toBe(`realtime:ta:d:${d.doorbell}`);
    expect(rig.rt.joins[0]!.payload.access_token).toBe(ANON);
    expect(rig.rt.joins[0]!.payload.config.private).toBe(false);
    expect(rig.svc.currentState?.state).toBe("active");
    // the state file holds no key and survives a restart
    const saved = JSON.parse(readFileSync(join(rig.dataDir, "state.json"), "utf8"));
    expect(saved.assetId).toBe(id);
    expect(Object.keys(saved)).not.toContain("d");
  });
});
