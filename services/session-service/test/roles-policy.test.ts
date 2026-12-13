import type { Capability, UserRole } from "@t-assistance/protocol";
import { describe, expect, it } from "vitest";
import { ROLE_CAPABILITIES, roleCaps, canCreateSession, canReadAudit, canInvite } from "../src/auth/roles.js";
import { ceilingFor, clipConsent, effectiveCaps, recomputeCeilings } from "../src/sessions/policy.js";

const T: UserRole[] = ["technician"];
const S: UserRole[] = ["senior_technician"];
const A: UserRole[] = ["auditor"];
const ALL: Capability[] = ["view", "chat", "sysinfo", "shell", "files_push", "files_pull"];

describe("roles", () => {
  it("matches the design table", () => {
    expect(ROLE_CAPABILITIES.technician).toEqual(["view", "chat"]);
    expect(ROLE_CAPABILITIES.senior_technician).toEqual(ALL);
    expect(ROLE_CAPABILITIES.auditor).toEqual([]);
  });
  it("roleCaps is the union", () => {
    expect(roleCaps([...T, ...S])).toEqual(ALL);
    expect(roleCaps(A)).toEqual([]);
    expect(roleCaps([...A, ...T])).toEqual(["view", "chat"]);
  });
  it("action predicates", () => {
    expect(canCreateSession(T) && canCreateSession(S) && !canCreateSession(A)).toBe(true);
    expect(canInvite(S) && !canInvite(A)).toBe(true);
    expect(canReadAudit(A) && !canReadAudit(T) && !canReadAudit(S)).toBe(true);
  });
});

describe("ceilingFor", () => {
  it("owner ceiling is the role caps", () => {
    expect(ceilingFor(S, true, S)).toEqual(ALL);
    expect(ceilingFor(T, true, T)).toEqual(["view", "chat"]);
    expect(ceilingFor(A, true, A)).toEqual([]);
  });
  it("senior owner invites technician with [shell]: ceiling excludes shell", () => {
    expect(ceilingFor(T, false, S, ["shell"])).not.toContain("shell");
    expect(ceilingFor(T, false, S, ["view", "chat", "shell"])).toEqual(["view", "chat"]);
  });
  it("technician owner invites senior: ceiling is view/chat only", () => {
    expect(ceilingFor(S, false, T, ALL)).toEqual(["view", "chat"]);
  });
  it("senior invites senior with a subset", () => {
    expect(ceilingFor(S, false, S, ["chat", "sysinfo"])).toEqual(["chat", "sysinfo"]);
    expect(ceilingFor(S, false, S)).toEqual(ALL);
  });
  it("an auditor never gets capabilities", () => {
    expect(ceilingFor(A, false, S, ALL)).toEqual([]);
  });
});

describe("effectiveCaps", () => {
  const p = (ceiling: Capability[], consent: Capability[], sasConfirmed: boolean) => ({ ceiling, consent, sasConfirmed });
  it("is ceiling ∩ consent ∩ endpoint caps", () => {
    expect(effectiveCaps(p(ALL, ALL, true), "agent")).toEqual(["chat", "sysinfo", "shell", "files_push", "files_pull"]);
    expect(effectiveCaps(p(ALL, ALL, true), "web")).toEqual(["view", "chat"]);
    expect(effectiveCaps(p(["view", "chat"], ALL, true), "agent")).toEqual(["chat"]);
    expect(effectiveCaps(p(ALL, ["chat"], true), "agent")).toEqual(["chat"]);
    // a protocol 3 agent can show the screen and take input; SAS gates both
    const v3 = { kind: "agent" as const, protocol: 3 };
    const all = ["view", "control", "chat", "sysinfo", "shell", "files_push", "files_pull"] as const;
    expect(effectiveCaps(p([...all], [...all], true), v3)).toEqual(["view", "control", "chat", "sysinfo", "shell", "files_push", "files_pull"]);
    expect(effectiveCaps(p([...all], [...all], false), v3)).toEqual(["chat"]);
    expect(effectiveCaps(p([...all], [...all], true), { kind: "agent", protocol: 2 })).toEqual(["chat", "sysinfo", "shell", "files_push", "files_pull"]);
    expect(effectiveCaps(p(ALL, [], true), "agent")).toEqual([]);
  });
  it("removes SAS-gated capabilities until the SAS is confirmed", () => {
    expect(effectiveCaps(p(ALL, ALL, false), "agent")).toEqual(["chat"]);
    expect(effectiveCaps(p(ALL, ["view", "chat"], false), "web")).toEqual(["view", "chat"]);
  });
});

describe("transfer recompute", () => {
  const inputs = [
    { participantId: "a", roles: S },
    { participantId: "b", roles: T, inviteCaps: ["view", "chat", "shell"] as Capability[] },
    { participantId: "c", roles: S, inviteCaps: ["chat", "sysinfo"] as Capability[] },
  ];
  it("computes against the current owner", () => {
    const m = recomputeCeilings(inputs, "a");
    expect(m.get("a")).toEqual(ALL);
    expect(m.get("b")).toEqual(["view", "chat"]);
    expect(m.get("c")).toEqual(["chat", "sysinfo"]);
  });
  it("transfer to a technician lowers everyone, the old owner included", () => {
    const m = recomputeCeilings(inputs, "b");
    expect(m.get("b")).toEqual(["view", "chat"]);
    expect(m.get("a")).toEqual(["view", "chat"]);
    expect(m.get("c")).toEqual(["chat"]);
  });
  it("transfer to a senior raises a technician owner's guests but invite caps still apply", () => {
    const m = recomputeCeilings(
      [
        { participantId: "t", roles: T },
        { participantId: "s", roles: S, inviteCaps: ["shell", "chat"] },
      ],
      "t",
    );
    expect(m.get("s")).toEqual(["chat"]);
    const m2 = recomputeCeilings(
      [
        { participantId: "t", roles: T },
        { participantId: "s", roles: S, inviteCaps: ["shell", "chat"] },
      ],
      "s",
    );
    expect(m2.get("s")).toEqual(ALL);
    expect(m2.get("t")).toEqual(["view", "chat"]);
  });
  it("consent is only ever clipped, never raised", () => {
    expect(clipConsent(["view", "shell"], ["view", "chat"])).toEqual(["view"]);
    expect(clipConsent([], ALL)).toEqual([]);
  });
});
