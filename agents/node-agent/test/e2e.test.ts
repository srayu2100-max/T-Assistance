import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { LIMITS, formatSas, parseSystemInfo } from "@t-assistance/protocol";
import { AgentError } from "@t-assistance/rtc-client";
import { TestTech, startWorld } from "../../../services/session-service/test/helpers/harness.js";
import { startRig, until, type Rig } from "./helpers/e2e.js";

let rig: Rig | undefined;
afterEach(async () => {
  await rig?.cleanup();
  rig = undefined;
});

const sha = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");
const audit = (r: Rig) => r.w.h.audit.records.map((x) => x.event);
const ofType = (r: Rig, t: string) => audit(r).filter((e) => e.type === t);
const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  try {
    return !/^\d+ \(.*\) [ZX]/.test(readFileSync(`/proc/${pid}/stat`, "utf8"));
  } catch {
    return true;
  }
};
const rejects = async (p: Promise<unknown>) => {
  try {
    await p;
  } catch (e) {
    return e as AgentError;
  }
  throw new Error("expected rejection");
};

describe("agent end to end (service, agent and AgentClient over loopback WebRTC)", () => {
  it("(a) join, consent and SAS, then sysinfo.get returns valid info and is audited", async () => {
    rig = await startRig();
    // The employee saw the verified technician, every requested capability and the SAS
    expect(rig.ui.prompts[0]?.technician.displayName).toBe("Bob (senior technician)");
    expect(rig.ui.prompts[0]?.technician.email).toBe("bob@dev.invalid");
    expect(rig.ui.prompts[0]?.requested).toEqual(["chat", "sysinfo", "shell", "files_push", "files_pull"]);
    expect(rig.ui.sasPrompts).toEqual(["Bob (senior technician)"]);
    expect(rig.client.formattedSas()).toBe(formatSas(rig.client.sas!));
    expect(rig.client.hello?.shells.length).toBeGreaterThan(0);

    const info = await rig.client.sysinfo();
    expect(parseSystemInfo(info).ok).toBe(true);
    const types = rig.w.h.audit.types();
    expect(types).toContain("sysinfo_read_authorized");
    expect(types.indexOf("consent_granted")).toBeLessThan(types.indexOf("sysinfo_read_authorized"));
  });

  it("(b) shell.exec streams output and exit 0; audit holds authorised and finished with redacted text", async () => {
    rig = await startRig();
    let out = "";
    const h = rig.client.exec("sh", "echo hi password=hunter2", { onOutput: (_s, d) => (out += d) });
    const r = await h.done;
    expect(out).toBe("hi password=hunter2\n");
    expect(r.exitCode).toBe(0);
    await until(() => ofType(rig!, "shell_command_finished").length === 1, 3000, "finished audit");
    const auth = ofType(rig, "shell_command_authorized")[0]!;
    expect(String(auth.detail?.commandRedacted)).toContain("[REDACTED]");
    expect(JSON.stringify(audit(rig))).not.toContain("hunter2");
    expect(auth.detail?.commandSha256).toBe(createHash("sha256").update("echo hi password=hunter2").digest("hex"));
    const fin = ofType(rig, "shell_command_finished")[0]!;
    expect(fin.detail).toMatchObject({ outcome: "completed", exitCode: 0 });
    // Output text itself is never in the audit log
    expect(JSON.stringify(audit(rig))).not.toContain('"hi password');
    // and the employee's own log has it too
    expect(readFileSync(join(rig.logDir, "agent-log.jsonl"), "utf8")).toContain("shell_finished");
  });

  it("(c) pushes a 3 MiB random file: saved under Downloads/T-Assistance with matching SHA-256 and audited", async () => {
    rig = await startRig();
    const data = new Uint8Array(randomBytes(3 * 1024 * 1024));
    const progress: number[] = [];
    const r = await rig.client.push("data.bin", data, { onProgress: (s) => progress.push(s) });
    const dest = join(rig.home, "Downloads", "T-Assistance");
    expect(r.savedAs).toBe("data.bin");
    expect(sha(readFileSync(join(dest, "data.bin")))).toBe(sha(data));
    expect(r.sha256).toBe(sha(data));
    expect(progress.at(-1)).toBe(data.length);
    expect(readdirSync(join(dest, ".partial"))).toEqual([]);
    await until(() => ofType(rig!, "file_push_finished").length === 1, 3000, "finished audit");
    expect(ofType(rig, "file_push_authorized")[0]?.detail).toMatchObject({ name: "data.bin", size: data.length, sha256: sha(data) });
    expect(ofType(rig, "file_push_finished")[0]?.detail).toMatchObject({ outcome: "completed", savedAs: "data.bin", bytes: data.length });
    // a second push of the same name never overwrites
    const r2 = await rig.client.push("data.bin", new Uint8Array([1, 2, 3]));
    expect(r2.savedAs).toBe("data (1).bin");
    expect(sha(readFileSync(join(dest, "data.bin")))).toBe(sha(data));
  }, 60_000);

  it("(M4) many sequential pushes on one connection all succeed", async () => {
    rig = await startRig();
    const dest = join(rig.home, "Downloads", "T-Assistance");
    for (let i = 0; i < 8; i++) {
      const data = randomBytes(2000 + i);
      const r = await rig.client.push(`seq-${i}.bin`, data);
      expect(r.savedAs).toBe(`seq-${i}.bin`);
      expect(sha(readFileSync(join(dest, `seq-${i}.bin`)))).toBe(sha(data));
    }
    await until(() => ofType(rig!, "file_push_finished").length === 8, 4000, "8 push audits");
  }, 60_000);

  it("(L3) several 3 MiB pushes and pulls in parallel all match their hashes", async () => {
    rig = await startRig();
    const dest = join(rig.home, "Downloads", "T-Assistance");
    const files = Array.from({ length: 4 }, () => new Uint8Array(randomBytes(3 * 1024 * 1024)));
    // concurrency is limited by the agent; whatever it admits must be byte exact, and nothing may corrupt silently
    const results = await Promise.allSettled(files.map((f, i) => rig!.client.push(`par-${i}.bin`, f)));
    let ok = 0;
    results.forEach((r, i) => {
      if (r.status !== "fulfilled") return;
      ok++;
      expect(sha(readFileSync(join(dest, r.value.savedAs)))).toBe(sha(files[i]!));
    });
    expect(ok).toBeGreaterThanOrEqual(1);
    for (const r of results) if (r.status === "rejected") expect((r.reason as AgentError).code).not.toBe("hash_mismatch");
    // sequential rounds, then pulls
    for (let i = 0; i < 4; i++) {
      const f = new Uint8Array(randomBytes(3 * 1024 * 1024));
      const r = await rig.client.push(`seq3-${i}.bin`, f);
      expect(sha(readFileSync(join(dest, r.savedAs)))).toBe(sha(f));
    }
    const pulls = await Promise.allSettled([0, 1, 2].map((i) => rig!.client.pull(join(dest, `seq3-${i}.bin`))));
    for (const [i, r] of pulls.entries()) if (r.status === "fulfilled") expect(sha(r.value.data)).toBe(sha(readFileSync(join(dest, `seq3-${i}.bin`))));
    else expect((r.reason as AgentError).code).not.toBe("hash_mismatch");
  }, 120_000);

  it("push with an unsafe name or too-large size is refused", async () => {
    rig = await startRig({ config: { maxFileBytes: 1000 } });
    expect((await rejects(rig.client.push("../evil", new Uint8Array(3)))).code).toBe("unsafe_path");
    expect((await rejects(rig.client.push("big.bin", new Uint8Array(2000)))).code).toBe("too_large");
    expect(existsSync(join(rig.home, "evil"))).toBe(false);
  });

  it("(d) pull approved: bytes and hash match; pull declined: declined_by_employee; own log dir refused", async () => {
    rig = await startRig();
    const data = randomBytes(300_000);
    writeFileSync(join(rig.home, "report.bin"), data);
    const r = await rig.client.pull(join(rig.home, "report.bin"));
    expect(Buffer.from(r.data).equals(data)).toBe(true);
    expect(r.sha256).toBe(sha(data));
    // The employee saw the real path and size
    // asked twice: first about the path as requested (no size, nothing looked up), then with the real path and size
    expect(rig.ui.fileRequests).toHaveLength(2);
    expect(rig.ui.fileRequests[0]?.size).toBeUndefined();
    expect(rig.ui.fileRequests[1]?.path.endsWith("report.bin")).toBe(true);
    expect(rig.ui.fileRequests[1]?.size).toBe(300_000);
    await until(() => ofType(rig!, "file_pull_finished").length === 1, 3000, "pull audit");
    expect(ofType(rig, "file_pull_authorized")[0]?.detail?.path).toMatch(/report\.bin$/);

    rig.ui.answers.file = (req) => req.size === undefined; // agree to a look, refuse the send
    writeFileSync(join(rig.home, "no.txt"), "secret");
    expect((await rejects(rig.client.pull(join(rig.home, "no.txt")))).code).toBe("declined_by_employee");
    await until(() => ofType(rig!, "file_pull_finished").length === 2, 3000, "declined audit");
    expect(ofType(rig, "file_pull_finished")[1]?.detail).toMatchObject({ outcome: "declined_by_employee" });

    // never offered: the agent's own log, directories
    rig.ui.answers.file = () => true;
    expect((await rejects(rig.client.pull(join(rig.logDir, "agent-log.jsonl")))).code).toBe("unsafe_path");
    mkdirSync(join(rig.home, "dir"));
    expect((await rejects(rig.client.pull(join(rig.home, "dir")))).code).toBe("unsafe_path");
    // every refusal after the first yes reads the same: missing, directory and agent-owned files are indistinguishable
    const missing = await rejects(rig.client.pull(join(rig.home, "missing")));
    expect(missing.code).toBe("unsafe_path");
    expect(missing.message).toBe("That file cannot be sent");
  });

  it("(M3) a pull touches nothing before the employee says yes, and gives one generic answer for missing, forbidden and absent files", async () => {
    rig = await startRig();
    writeFileSync(join(rig.home, "exists.txt"), "x");
    const asked: string[] = [];
    // The employee declines the first question: the technician must not be able to tell the two files apart.
    rig.ui.answers.file = (req) => (asked.push(String(req.size)), false);
    const a = await rejects(rig.client.pull(join(rig.home, "exists.txt")));
    const b = await rejects(rig.client.pull(join(rig.home, "does-not-exist.txt")));
    expect(a.code).toBe("declined_by_employee");
    expect(b.code).toBe("declined_by_employee");
    expect(a.message).toBe(b.message);
    expect(asked).toEqual(["undefined", "undefined"]);
    // and after approval of the first question the refusal is generic too
    rig.ui.answers.file = (req) => req.size === undefined;
    const c = await rejects(rig.client.pull(join(rig.home, "does-not-exist.txt")));
    expect([c.code, c.message]).toEqual(["unsafe_path", "That file cannot be sent"]);
  });

  it("(M3) UNC, device and drive-relative paths are refused before the employee is even asked", async () => {
    rig = await startRig();
    for (const p of ["\\\\attacker\\share\\x", "//attacker/share/x", "\\\\?\\UNC\\attacker\\s\\x", "\\\\.\\PhysicalDrive0", "C:secret.txt", "\\\\host@SSL\\x"]) {
      const e = await rejects(rig.client.pull(p));
      expect([e.code, e.message]).toEqual(["unsafe_path", "That file cannot be sent"]);
    }
    expect(rig.ui.fileRequests).toHaveLength(0);
  });

  it("(e) revoking shell while sleep 30 runs kills it; the next exec gets not_granted without reaching the server", async () => {
    rig = await startRig();
    let pidText = "";
    const h = rig.client.exec("sh", "echo $$; exec sleep 30", { onOutput: (_s, d) => (pidText += d) });
    await until(() => pidText.includes("\n"), 5000, "pid");
    const pid = Number(pidText.trim());
    expect(alive(pid)).toBe(true);
    rig.ui.type({ kind: "revoke", capability: "shell" });
    const exit = await h.done;
    expect(exit.exitCode === null || exit.exitCode !== 0).toBe(true);
    await until(() => !alive(pid), 3000, "process gone");
    const before = ofType(rig, "shell_command_authorized").length;
    const e = await rejects(rig.client.exec("sh", "echo no").done);
    expect(e.code).toBe("not_granted");
    expect(ofType(rig, "shell_command_authorized").length).toBe(before);
    // the server was told: consent no longer includes shell
    await until(() => ofType(rig!, "consent_changed").length >= 1, 3000, "consent_changed");
    expect(ofType(rig, "consent_changed")[0]?.detail?.after).not.toContain("shell");
    // other capabilities survive
    expect((await rig.client.sysinfo()).os).toBeDefined();
    expect(rig.client.effective).not.toContain("shell");
  });

  it("(f) the server may say ok, but without local consent the agent refuses", async () => {
    rig = await startRig();
    // Local consent diverges from what the server recorded (as if the employee had unticked it).
    rig.agent.policy.revoke(rig.participantId, ["files_push"]);
    const e = await rejects(rig.client.push("x.txt", new Uint8Array([1])));
    expect(e.code).toBe("not_granted");
    expect(ofType(rig, "file_push_authorized")).toHaveLength(0);
    expect(existsSync(join(rig.home, "Downloads", "T-Assistance", "x.txt"))).toBe(false);
  });

  it("(g) local consent allows but the server ceiling lacks it: not_authorized_by_server", async () => {
    rig = await startRig({ tech: "bob" });
    const alice = await TestTech.login(rig.w, "alice");
    const inv = await rig.tech.post(`/sessions/${rig.sessionId}/invitations`, { target: { kind: "user", userId: alice.user.id }, caps: ["chat"] });
    expect(inv.status).toBe(201);
    const acc = await alice.post(`/invitations/${inv.body.invitation.id}/accept`);
    const aliceId = acc.body.participantId as string;
    await until(() => rig!.agent.policy.consentOf(aliceId).length > 0, 5000, "alice approved");
    expect((await rig.tech.post(`/sessions/${rig.sessionId}/transfer`, { toParticipantId: aliceId })).status).toBe(200);
    // bob is now a guest under a technician owner: ceiling drops
    await until(() => !rig!.agent.policy.effective(rig!.participantId).includes("shell"), 5000, "ceiling recompute");
    expect(rig.agent.policy.consentOf(rig.participantId)).toContain("shell"); // local consent untouched
    expect((await rejects(rig.client.exec("sh", "echo x").done)).code).toBe("not_authorized_by_server");
    expect(ofType(rig, "shell_command_authorized")).toHaveLength(0);
  });

  it("(M1) a backgrounded child is gone after revoke and after the session ends", async () => {
    rig = await startRig();
    const pids: number[] = [];
    const start = (cmd: string) => {
      let out = "";
      const h = rig!.client.exec("sh", cmd, { onOutput: (_s, d) => (out += d) });
      h.done.catch(() => undefined);
      return { h, pid: async () => (await until(() => /^\d+/.test(out.trim()), 4000, "pid"), Number(out.trim().split("\n")[0])) };
    };
    const a = start("sleep 300 >/dev/null 2>&1 & echo $!; sleep 120");
    pids.push(await a.pid());
    expect(alive(pids[0]!)).toBe(true);
    rig.ui.type({ kind: "revoke", capability: "shell" });
    await until(() => !alive(pids[0]!), 5000, "background child killed by revoke");

    await a.h.done.catch(() => undefined);
    await new Promise((r) => setTimeout(r, 300)); // let the agent finish its own bookkeeping before the log directory goes
    // restore shell access with a fresh rig, start a job, then end the session
    await rig.cleanup();
    rig = await startRig();
    const b = start("sleep 301 >/dev/null 2>&1 & echo $!; sleep 120");
    pids.push(await b.pid());
    expect(alive(pids[1]!)).toBe(true);
    rig.ui.type({ kind: "end" });
    await rig.done;
    await until(() => !alive(pids[1]!), 5000, "background child killed at session end");
    await b.h.done.catch(() => undefined);
  });

  it("(h) SAS unconfirmed gives sas_required; confirming enables the operation", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    rig = await startRig({ answers: { sas: async () => (await gate, rig!.client.sas) }, waitSas: false });
    await until(() => rig!.ui.sasPrompts.length === 1, 5000, "SAS asked");
    expect((await rejects(rig.client.sysinfo())).code).toBe("sas_required");
    expect((await rejects(rig.client.exec("sh", "echo x").done)).code).toBe("sas_required");
    rig.client.chat("Your security code is 123 456"); // N2: held, not shown, until the code is confirmed
    await until(() => rig!.ui.notices.some((n) => /stays hidden until/.test(n.text)), 3000, "hold notice");
    await new Promise((r) => setTimeout(r, 300));
    expect(rig.ui.notices.some((n) => n.kind === "chat")).toBe(false);
    expect(ofType(rig, "chat_message")).toHaveLength(0);
    release();
    await until(() => rig!.agent.policy.sasOf(rig!.participantId), 3000, "SAS ok");
    await until(() => rig!.ui.notices.some((n) => n.kind === "chat" && /123 456/.test(n.text)), 3000, "held chat shown after confirmation");
    await until(() => rig!.client.sasConfirmedByAgent, 3000, "caps update");
    expect((await rig.client.sysinfo()).os).toBeDefined();
  });

  it("(h) a SAS mismatch closes that peer, warns the employee and is audited", async () => {
    // The employee takes a moment to compare the codes; by then the connection is up.
    rig = await startRig({ answers: { sas: async () => (await new Promise((r) => setTimeout(r, 800)), "000000") }, waitSas: false });
    await until(() => !rig!.client.isOpen, 8000, "peer closed");
    await until(() => ofType(rig!, "sas_mismatch").length === 1, 3000, "audit sas_mismatch");
    expect(rig.ui.notices.some((n) => n.kind === "warning" && /security check failed/.test(n.text))).toBe(true);
    expect(rig.agent.policy.sasOf(rig.participantId)).toBe(false);
  });

  it("(i) employee `end` closes everything; the session ends with reason endpoint", async () => {
    rig = await startRig();
    let closed = false;
    rig.client.onClose(() => (closed = true));
    rig.ui.type({ kind: "end" });
    const res = await rig.done;
    expect(res.reason).toBe("employee");
    await until(() => closed, 5000, "peer closed");
    const end = await rig.techWs.waitClose(5000);
    expect(end.code).toBe(4410);
    const ended = ofType(rig, "session_ended")[0];
    expect(ended?.detail?.reason).toBe("endpoint");
  });

  it("(i) ending kills a running command", async () => {
    rig = await startRig();
    let t = "";
    const h = rig.client.exec("sh", "echo $$; exec sleep 30", { onOutput: (_s, d) => (t += d) });
    h.done.catch(() => undefined);
    await until(() => t.includes("\n"), 5000, "pid");
    const pid = Number(t.trim());
    await rig.agent.end("employee");
    await until(() => !alive(pid), 4000, "process gone");
  });

  it("(j) losing the service ends the session locally (kills commands) after the configured wait", async () => {
    rig = await startRig({ proxy: true });
    let t = "";
    const h = rig.client.exec("sh", "echo $$; exec sleep 30", { onOutput: (_s, d) => (t += d) });
    h.done.catch(() => undefined);
    await until(() => t.includes("\n"), 5000, "pid");
    const pid = Number(t.trim());
    const t0 = Date.now();
    await rig.proxy!.cut();
    const res = await rig.done;
    expect(res.reason).toBe("signaling_lost");
    expect(Date.now() - t0).toBeLessThan(5000);
    await until(() => !alive(pid), 4000, "process gone");
    // Production default is 30 s (design 6.4 item 26)
    expect(LIMITS.agentSignalLossSeconds).toBe(30);
  });

  it("(j) while the service is unreachable no operation runs", async () => {
    rig = await startRig({ proxy: true, agent: { signalLossMs: 5000 } });
    await rig.proxy!.cut();
    await until(() => !rig!.agent.policy.signalingConnected, 3000, "loss noticed");
    expect((await rejects(rig.client.sysinfo())).code).toBe("not_authorized_by_server");
  });

  it("(k) chat with ANSI and bidi characters reaches the employee sanitized; the employee can reply", async () => {
    rig = await startRig();
    const ESC = String.fromCharCode(27);
    const RLO = String.fromCharCode(0x202e);
    rig.client.chat(`hi ${ESC}[31mred${ESC}[0m ${RLO}gnp.exe`);
    await until(() => rig!.ui.notices.some((n) => n.kind === "chat"), 3000, "chat");
    const n = rig.ui.notices.find((x) => x.kind === "chat")!;
    expect(n.kind === "chat" && n.text).toBe("hi red gnp.exe");
    expect(n.kind === "chat" && n.from).toBe("Bob (senior technician)");
    const got: string[] = [];
    rig.client.onChat((t) => got.push(t));
    rig.ui.type({ kind: "say", text: "thanks" });
    await until(() => got.length === 1, 3000, "reply");
    expect(got[0]).toBe("thanks");
    // chat is audited by length only
    expect(ofType(rig, "chat_message").every((e) => !JSON.stringify(e).includes("thanks"))).toBe(true);
  });

  it("an invalid ctl message gets error bad_request and does not end the session", async () => {
    rig = await startRig();
    const errors: AgentError[] = [];
    rig.client.onError((e) => errors.push(e));
    rig.client.sendRaw(JSON.stringify({ t: "rm.rf", id: "x" }));
    rig.client.sendRaw("not json");
    await until(() => errors.length === 2, 3000, "errors");
    expect(errors.every((e) => e.code === "bad_request")).toBe(true);
    expect((await rig.client.sysinfo()).os).toBeDefined();
  });

  it("ask-each-command: declined commands never run; approved ones do", async () => {
    rig = await startRig({ answers: { participant: (p) => ({ granted: p.requested, askEachCommand: true }), command: (r) => r.command.includes("ok") } });
    const e = await rejects(rig.client.exec("sh", "echo nope").done);
    expect(e.code).toBe("declined_by_employee");
    expect(rig.ui.commandRequests[0]?.command).toBe("echo nope");
    let out = "";
    await rig.client.exec("sh", "echo ok", { onOutput: (_s, d) => (out += d) }).done;
    expect(out).toBe("ok\n");
    await until(() => ofType(rig!, "shell_command_finished").length === 2, 3000, "audit");
    expect(ofType(rig, "shell_command_finished").map((x) => x.detail?.outcome)).toEqual(["declined_by_employee", "completed"]);
  });

  it("a capability the employee unticked is not granted even though it was requested", async () => {
    rig = await startRig({ answers: { participant: (p) => ({ granted: p.requested.filter((c) => c !== "shell" && c !== "files_push"), askEachCommand: false }) } });
    expect(rig.client.effective.sort()).toEqual(["chat", "files_pull", "sysinfo"]);
    expect((await rejects(rig.client.exec("sh", "echo x").done)).code).toBe("not_granted");
    await until(() => ofType(rig!, "consent_granted").length === 1, 3000, "consent");
    expect(ofType(rig, "consent_granted")[0]?.detail?.granted).not.toContain("shell");
  });

});

describe("agent end to end: Windows without a working helper (design D3, fail closed)", () => {
  it("a failed ta-helper self-check removes shell from hello.shells, the prompt and the effective caps; shell.exec answers helper_unavailable", async () => {
    rig = await startRig({ agent: { platform: "win32", helperPath: join(tmpdir(), "no-such-dir", "ta-helper.exe") } });
    expect(rig.client.hello?.shells).toEqual([]);
    expect(rig.ui.prompts[0]?.requested).not.toContain("shell");
    expect(rig.client.effective).not.toContain("shell");
    expect(rig.ui.noticeText()).toMatch(/helper did not start/);
    expect((await rejects(rig.client.exec("cmd", "echo x").done)).code).toBe("helper_unavailable");
    await until(() => readFileSync(join(rig!.logDir, "agent-log.jsonl"), "utf8").includes("helper_selfcheck_failed"), 3000, "local log");
  });
});

describe("agent end to end: declined and bad codes", () => {
  async function bareSession(prefix: string, ui: InstanceType<typeof import("../src/ui/scripted.js").ScriptedUi>) {
    const w = await startWorld();
    const { AgentSession } = await import("../src/session.js");
    const { LocalLog } = await import("../src/locallog.js");
    const { loadAgentConfig } = await import("../src/config.js");
    const { rtc } = await import("./helpers/e2e.js");
    const { mkdtempSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const dir = mkdtempSync(join(tmpdir(), prefix));
    const s = new AgentSession({ config: loadAgentConfig({ fileContents: { serverUrl: w.base }, env: { TASSIST_DEV: "1" }, home: dir }), ui, home: dir, log: new LocalLog(join(dir, "l")), rtc });
    return { w, s };
  }

  it("asks for the join code again after an empty or mistyped one, up to three times (audit L4)", async () => {
    const { ScriptedUi } = await import("../src/ui/scripted.js");
    const ui = new ScriptedUi({ participant: () => ({ granted: null, askEachCommand: false }) });
    const { w, s } = await bareSession("ta-code-", ui);
    const tech = await TestTech.login(w, "bob");
    const sess = await tech.createSession(["chat"]);
    ui.codes = ["", "12", sess.code];
    const r = await s.run();
    expect(ui.codePrompts).toBe(3);
    expect(ui.noticeText()).toMatch(/does not look like a join code/);
    expect(r.reason).toBe("server"); // joined; the scripted employee then declined
    await w.close();
  });

  it("gives up after three wrong codes, and also re-asks after a code the server does not know", async () => {
    const { ScriptedUi } = await import("../src/ui/scripted.js");
    const ui = new ScriptedUi();
    const { w, s } = await bareSession("ta-code3-", ui);
    ui.codes = ["", "12", "123456789", "999999999"];
    const r = await s.run();
    expect(ui.codePrompts).toBe(3);
    expect(r.reason).toBe("error");
    expect(ui.noticeText()).toMatch(/attempt 2 of 3/);
    await w.close();
  });

  it("prints a banner once per change, not twice in a row (audit L5)", async () => {
    rig = await startRig();
    await rig.client.sysinfo();
    expect(rig.ui.banners.length).toBeGreaterThan(1);
    for (let i = 1; i < rig.ui.banners.length; i++) {
      expect(JSON.stringify(rig.ui.banners[i]), `banner ${i} repeats the one before`).not.toBe(JSON.stringify(rig.ui.banners[i - 1]));
    }
  });

  it("the employee declining the technician ends the session as declined; nothing is granted", async () => {
    const w = await startWorld();
    const { AgentSession } = await import("../src/session.js");
    const { LocalLog } = await import("../src/locallog.js");
    const { ScriptedUi } = await import("../src/ui/scripted.js");
    const { loadAgentConfig } = await import("../src/config.js");
    const { rtc } = await import("./helpers/e2e.js");
    const { mkdtempSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const dir = mkdtempSync(join(tmpdir(), "ta-decl-"));
    const ui = new ScriptedUi({ participant: () => ({ granted: null, askEachCommand: false }) });
    const tech = await TestTech.login(w, "bob");
    const sess = await tech.createSession(["chat", "shell"]);
    const s = new AgentSession({ config: loadAgentConfig({ fileContents: { serverUrl: w.base }, env: { TASSIST_DEV: "1" }, home: dir }), ui, home: dir, log: new LocalLog(join(dir, "l")), rtc });
    const r = await s.run(sess.code);
    expect(r.reason).toBe("server");
    expect(w.h.audit.types()).toContain("consent_declined");
    expect((await tech.get(`/sessions/${sess.sessionId}`)).body.session.status).toBe("declined");
    expect(s.policy.participants()).toEqual([]);
    await w.close();
  });

  it("a bad join code ends the agent with an error and a clear message", async () => {
    const w = await startWorld();
    const { AgentSession } = await import("../src/session.js");
    const { LocalLog } = await import("../src/locallog.js");
    const { ScriptedUi } = await import("../src/ui/scripted.js");
    const { loadAgentConfig } = await import("../src/config.js");
    const { rtc } = await import("./helpers/e2e.js");
    const { mkdtempSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const dir = mkdtempSync(join(tmpdir(), "ta-bad-"));
    const ui = new ScriptedUi();
    const s = new AgentSession({ config: loadAgentConfig({ fileContents: { serverUrl: w.base }, env: { TASSIST_DEV: "1" }, home: dir }), ui, home: dir, log: new LocalLog(join(dir, "l")), rtc });
    const r = await s.run("123456789");
    expect(r.reason).toBe("error");
    expect(ui.noticeText()).toMatch(/not valid/);
    await w.close();
  });
});
