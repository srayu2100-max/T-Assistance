import { describe, expect, it } from "vitest";
import { AgentPolicy } from "../src/policy.js";

function ready(requireSas = true) {
  const p = new AgentPolicy(requireSas);
  p.signalingConnected = true;
  p.setConsent("p1", ["chat", "sysinfo", "shell", "files_push", "files_pull"]);
  p.setCeiling("p1", ["chat", "sysinfo", "shell", "files_push", "files_pull"]);
  p.setSas("p1", true);
  return p;
}

describe("AgentPolicy", () => {
  it("allows when consent, ceiling and SAS are all present", () => {
    const p = ready();
    for (const c of ["chat", "sysinfo", "shell", "files_push", "files_pull"] as const) expect(p.mayPerform("p1", c).ok).toBe(true);
  });

  it("denies without local consent, whatever the server says", () => {
    const p = ready();
    p.setConsent("p1", ["chat"]);
    const r = p.mayPerform("p1", "shell");
    expect(r).toMatchObject({ ok: false, code: "not_granted" });
  });

  it("denies unknown participants", () => {
    const p = ready();
    expect(p.mayPerform("nobody", "chat")).toMatchObject({ ok: false, code: "not_granted" });
  });

  it("denies without the server ceiling", () => {
    const p = ready();
    p.setCeiling("p1", ["chat"]);
    expect(p.mayPerform("p1", "shell")).toMatchObject({ ok: false, code: "not_authorized_by_server" });
  });

  it("denies SAS-gated capabilities until the SAS is confirmed, but not chat", () => {
    const p = ready();
    p.setSas("p1", false);
    expect(p.mayPerform("p1", "shell")).toMatchObject({ ok: false, code: "sas_required" });
    expect(p.mayPerform("p1", "files_push")).toMatchObject({ ok: false, code: "sas_required" });
    expect(p.mayPerform("p1", "files_pull")).toMatchObject({ ok: false, code: "sas_required" });
    expect(p.mayPerform("p1", "chat").ok).toBe(true);
    expect(p.mayPerform("p1", "sysinfo")).toMatchObject({ ok: false, code: "sas_required" });
  });

  it("denies when signaling is down", () => {
    const p = ready();
    p.signalingConnected = false;
    expect(p.mayPerform("p1", "chat")).toMatchObject({ ok: false, code: "not_authorized_by_server" });
  });

  it("denies after revoke and reports what was removed", () => {
    const p = ready();
    expect(p.revoke("p1", ["shell", "view"])).toEqual(["shell"]);
    expect(p.mayPerform("p1", "shell")).toMatchObject({ ok: false, code: "not_granted" });
    expect(p.mayPerform("p1", "chat").ok).toBe(true);
    expect(p.effective("p1")).not.toContain("shell");
  });

  it("an empty grant deactivates the participant", () => {
    const p = ready();
    p.setConsent("p1", []);
    expect(p.effective("p1")).toEqual([]);
  });

  it("view and control are agent capabilities (protocol 3), gated by the SAS", () => {
    const p = ready();
    p.setCeiling("p1", ["view", "control", "chat"]);
    p.setConsent("p1", ["view", "control", "chat"]);
    expect(p.consentOf("p1")).toEqual(["view", "control", "chat"]);
    expect(p.mayPerform("p1", "view").ok).toBe(true);
    p.setSas("p1", false);
    expect(p.mayPerform("p1", "view")).toMatchObject({ ok: false, code: "sas_required" });
    expect(p.mayPerform("p1", "control")).toMatchObject({ ok: false, code: "sas_required" });
    expect(p.mayPerform("p1", "chat").ok).toBe(true);
  });

  it("control is never effective without view, and revoking view takes control with it", () => {
    const p = ready();
    p.setCeiling("p1", ["view", "control"]);
    p.setConsent("p1", ["control"]);
    expect(p.mayPerform("p1", "control")).toMatchObject({ ok: false, code: "not_granted" });
    expect(p.effective("p1")).not.toContain("control");
    p.setConsent("p1", ["view", "control"]);
    expect(p.effective("p1")).toEqual(expect.arrayContaining(["view", "control"]));
    expect(p.revoke("p1", ["view"])).toEqual(["view", "control"]);
    expect(p.effective("p1")).toEqual([]);
    p.setConsent("p1", ["view", "control"]);
    expect(p.revoke("p1", ["control"])).toEqual(["control"]);
    expect(p.mayPerform("p1", "view").ok).toBe(true);
  });

  it("unavailable reasons are independent", () => {
    const p = ready();
    p.setCeiling("p1", ["view", "shell"]);
    p.setConsent("p1", ["view", "shell"]);
    p.setUnavailable(["shell"], "jobcheck");
    p.setUnavailable(["view", "control"], "screen");
    expect(p.isUnavailable("shell") && p.isUnavailable("view")).toBe(true);
    p.setUnavailable([], "screen");
    expect(p.isUnavailable("view")).toBe(false);
    expect(p.isUnavailable("shell")).toBe(true);
    expect(p.mayPerform("p1", "shell")).toMatchObject({ code: "helper_unavailable" });
  });

  it("requireSas=false skips the SAS gate", () => {
    const p = ready(false);
    p.setSas("p1", false);
    expect(p.mayPerform("p1", "shell").ok).toBe(true);
  });

  it("remove forgets the participant", () => {
    const p = ready();
    p.remove("p1");
    expect(p.mayPerform("p1", "chat").ok).toBe(false);
  });
});
