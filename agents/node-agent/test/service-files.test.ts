// Review H1: in service mode every file operation is done by a worker that runs as the signed-in person, inside that person's home folder,
// and never touches the agent's own folders (device key, state, enrolment, logs, install folder).
import { mkdirSync, readFileSync, readdirSync, symlinkSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { Capability, DevicePolicy } from "@t-assistance/protocol";
import type { AgentClient } from "@t-assistance/rtc-client";
import { POLICY, startSvcRig, until, type SvcRig, type SvcRigOptions } from "./helpers/service-rig.js";

let rig: SvcRig | undefined;
afterEach(async () => {
  await rig?.cleanup();
  rig = undefined;
});

const CAPS: Capability[] = ["sysinfo", "shell", "chat", "view", "control", "elevated", "files_pull", "files_push"];
const pol: DevicePolicy = { ...POLICY, caps: CAPS, whenPresent: "notify" };

async function session(want: Capability[] = ["sysinfo", "files_pull", "files_push"], more: SvcRigOptions = {}, policy: DevicePolicy = pol): Promise<{ r: SvcRig; client: AgentClient }> {
  const r = await startSvcRig({ enrolPolicy: { ...policy }, local: { maxCaps: CAPS, allowWhenNobody: true }, ...more });
  rig = r;
  await r.bootAndApprove(policy);
  const s = r.jump({ requested: want });
  await until(() => s.consents.length > 0, 8000, "consent");
  const { client } = await r.tech(s);
  await client.connect(15_000);
  const sas = await client.waitForSas(8000);
  client.sendDeviceVerified();
  if (policy.whenPresent === "ask") writeFileSync(r.helper.sasFile, sas.replace(/\D/g, ""));
  await until(async () => (await client.sysinfo(3000).then(() => true, () => false)) as boolean, 8000, "verified");
  return { r, client };
}
const home = (r: SvcRig) => join(r.dir, "home");
const refused = (p: Promise<unknown>) => expect(p).rejects.toMatchObject({ code: "unsafe_path" });

describe("pull is confined to the signed-in person's home", () => {
  it("a file in the home folder is sent, and it is the person's own worker that reads it", async () => {
    const { r, client } = await session();
    writeFileSync(join(home(r), "notes.txt"), "hello from the person");
    const res = await client.pull(join(home(r), "notes.txt"));
    expect(Buffer.from(res.data).toString()).toBe("hello from the person");
    expect(r.workerStarts).toEqual(["user"]);
    expect(r.runas.calls).not.toContain(true);
  });

  it("with no way to run as the person, nothing is read (fail closed), also with the elevated capability granted", async () => {
    const { r, client } = await session(["sysinfo", "files_pull", "files_push", "elevated"], { noFileWorker: true });
    writeFileSync(join(home(r), "notes.txt"), "hello");
    await refused(client.pull(join(home(r), "notes.txt")));
    await expect(client.push("x.txt", new TextEncoder().encode("x"))).rejects.toBeTruthy();
    expect(r.workerStarts).toEqual([]);
  });

  it("the device key, state, enrolment and logs are never sent, by their path or through ..", async () => {
    const { r, client } = await session();
    writeFileSync(join(r.dataDir, "device.key"), "secret-scalar");
    for (const p of [join(r.dataDir, "device.key"), join(r.dataDir, "state.json"), join(home(r), "..", "data", "device.key"), join(r.dir, "install", "agent.config.json")]) {
      await refused(client.pull(p));
    }
  });

  it("an absolute path outside the home folder is refused", async () => {
    const { r, client } = await session();
    writeFileSync(join(r.dir, "outside.txt"), "x");
    await refused(client.pull(join(r.dir, "outside.txt")));
    await refused(client.pull("/etc/hostname"));
    await refused(client.pull(join(home(r), "..", "outside.txt")));
  });

  it("a symlink inside the home folder that points outside it is refused, also when it points at the device key", async () => {
    const { r, client } = await session();
    writeFileSync(join(r.dataDir, "device.key"), "secret-scalar");
    writeFileSync(join(r.dir, "outside.txt"), "x");
    symlinkSync(join(r.dataDir, "device.key"), join(home(r), "innocent.txt"));
    symlinkSync(r.dir, join(home(r), "dir-link"));
    await refused(client.pull(join(home(r), "innocent.txt")));
    await refused(client.pull(join(home(r), "dir-link", "outside.txt")));
    await refused(client.pull("~/dir-link/data/device.key"));
  });
});

describe("a file is asked about by name under ask (review L3)", () => {
  const ask: DevicePolicy = { ...pol, whenPresent: "ask" };
  it("the person sees the real path and size, and a no sends nothing", async () => {
    const { r, client } = await session(["sysinfo", "files_pull"], { helperEnv: { FAKE_HELPER_FILE: "deny" } }, ask);
    writeFileSync(join(home(r), "notes.txt"), "hello");
    await expect(client.pull(join(home(r), "notes.txt"))).rejects.toMatchObject({ code: "declined_by_employee" });
    const asks = r.helper.lines("ask ").filter((l) => l.includes('"t":"file.ask"'));
    expect(asks).toHaveLength(1);
    expect(asks[0]).toContain("notes.txt");
    expect(asks[0]).toContain('"size":5');
  });
  it("a late answer to an earlier question (another id) does not answer this one", async () => {
    const { r, client } = await session(["sysinfo", "files_pull"], { helperEnv: { FAKE_HELPER_FILE: "stale" } }, ask);
    writeFileSync(join(home(r), "notes.txt"), "hello");
    await expect(client.pull(join(home(r), "notes.txt"))).rejects.toMatchObject({ code: "declined_by_employee" });
  });
  it("a yes sends the file", async () => {
    const { r, client } = await session(["sysinfo", "files_pull"], {}, ask);
    writeFileSync(join(home(r), "notes.txt"), "hello");
    expect(Buffer.from((await client.pull(join(home(r), "notes.txt"))).data).toString()).toBe("hello");
  });
  it("under notify nobody is asked: the policy is the consent", async () => {
    const { r, client } = await session();
    writeFileSync(join(home(r), "notes.txt"), "hello");
    await client.pull(join(home(r), "notes.txt"));
    expect(r.helper.lines("ask ").some((l) => l.includes("file.ask"))).toBe(false);
  });
});

describe("push is done by the person's worker, inside the home folder", () => {
  it("lands in Downloads/T-Assistance under the home folder and the service itself wrote nothing there", async () => {
    const { r, client } = await session();
    const data = new TextEncoder().encode("pushed bytes");
    const res = await client.push("pushed.txt", data);
    const dest = join(home(r), "Downloads", "T-Assistance");
    expect(readFileSync(join(dest, res.savedAs), "utf8")).toBe("pushed bytes");
    expect(readdirSync(dest).filter((n) => n !== ".partial")).toEqual([res.savedAs]);
  });

  it("a symlinked Downloads folder that leaves the home folder is refused", async () => {
    const { r, client } = await session();
    mkdirSync(join(r.dir, "elsewhere"));
    symlinkSync(join(r.dir, "elsewhere"), join(home(r), "Downloads"));
    await expect(client.push("x.txt", new TextEncoder().encode("x"))).rejects.toBeTruthy();
    expect(existsSync(join(r.dir, "elsewhere", "T-Assistance"))).toBe(false);
  });
});
