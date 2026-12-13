import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  ALL_CAPABILITIES,
  AUDIT_EVENT_TYPES,
  CapabilitySchema,
  ClientToServerSchema,
  CreateSessionBodySchema,
  CtlEventSchema,
  CtlRequestSchema,
  ErrorCodeSchema,
  LIMITS,
  DeviceKeySchema,
  DevicePolicySchema,
  ScreenAssembler,
  checkOpShape,
  decodeScreenChunk,
  encodeScreenChunk,
  MFA_GATED,
  OP_CAPABILITY,
  OpAuthorizeSchema,
  PROTOCOL_V3,
  PROTOCOL_VERSION,
  SAS_GATED,
  SAS_GATED_V2,
  sasGatedFor,
  ServerToClientSchema,
  SessionSchema,
  V2_CAPABILITIES,
  capsForProtocol,
  requiredCapabilities,
  type Capability,
  type OpName,
} from "../src/index.js";

const sha = "b".repeat(64);
const sig = "A".repeat(86);

describe("capabilities and compatibility (D13)", () => {
  it("the schema enum lists exactly ALL_CAPABILITIES", () => {
    expect([...CapabilitySchema.options].sort()).toEqual([...ALL_CAPABILITIES].sort());
    expect(ALL_CAPABILITIES).toHaveLength(10);
  });

  it("capsForProtocol clips protocol 1 and 2 to the v1 six and keeps order", () => {
    const all = [...ALL_CAPABILITIES];
    expect(capsForProtocol(all, 2)).toEqual(["view", "chat", "sysinfo", "shell", "files_push", "files_pull"]);
    expect(capsForProtocol(all, 1)).toEqual(capsForProtocol(all, 2));
    expect(capsForProtocol(all, 3)).toEqual(all);
    expect(capsForProtocol(["control", "elevated", "chat"], 2)).toEqual(["chat"]);
    expect(capsForProtocol([], 2)).toEqual([]);
    // never mutates the input
    const input: Capability[] = ["control", "chat"];
    capsForProtocol(input, 2);
    expect(input).toEqual(["control", "chat"]);
  });

  it("an old (protocol 2) agent never receives a capability its strict schema would refuse", () => {
    const old = [...V2_CAPABILITIES];
    for (const c of ALL_CAPABILITIES) {
      const clipped = capsForProtocol([c], 2);
      for (const x of clipped) expect(old).toContain(x);
    }
    // what the clipped list of a full v3 session looks like to the v1 enum
    const v1Enum = new Set(["view", "chat", "sysinfo", "shell", "files_push", "files_pull"]);
    expect(capsForProtocol([...ALL_CAPABILITIES], 2).every((c) => v1Enum.has(c))).toBe(true);
  });

  it("SAS gating: v3 gates view, control and the new write capabilities; chat never", () => {
    for (const c of ["view", "control", "sysinfo", "shell", "files_push", "files_pull", "files_manage", "registry_write", "elevated"] as Capability[]) {
      expect(SAS_GATED).toContain(c);
    }
    expect(SAS_GATED).not.toContain("chat");
    // protocol 2 servers keep their v1 behaviour: the web endpoint's view needs no SAS
    expect([...SAS_GATED_V2]).toEqual(["sysinfo", "shell", "files_push", "files_pull"]);
  });

  it("the version constants", () => {
    expect(PROTOCOL_VERSION).toBe(2);
    expect(PROTOCOL_V3).toBe(3);
  });

  it("new error codes are valid", () => {
    for (const c of ["permission_missing", "helper_unavailable", "unsupported", "policy_denied", "nobody_present", "outside_hours"]) {
      expect(ErrorCodeSchema.safeParse(c).success).toBe(true);
    }
  });
});

describe("OP_CAPABILITY (the single source)", () => {
  const ops = OpAuthorizeSchema.shape.op.options as OpName[];

  it("has a row for each of the 15 ops the schema accepts, and no more", () => {
    expect(ops).toHaveLength(15);
    expect(Object.keys(OP_CAPABILITY).sort()).toEqual([...ops].sort());
  });

  it("maps every op to a capability the schema accepts for op_authorize", () => {
    const allowed = new Set(OpAuthorizeSchema.shape.capability.options);
    for (const op of ops) expect(allowed.has(OP_CAPABILITY[op] as never)).toBe(true);
  });

  it("matches the table in the design", () => {
    expect(OP_CAPABILITY).toEqual({
      "sysinfo.get": "sysinfo",
      "sysinfo.section": "sysinfo",
      "registry.read": "sysinfo",
      "shell.exec": "shell",
      "file.push": "files_push",
      "file.pull": "files_pull",
      "fs.list": "files_pull",
      "fs.rename": "files_manage",
      "fs.mkdir": "files_manage",
      "fs.delete": "files_manage",
      "registry.write": "registry_write",
      "registry.import": "registry_write",
      "screen.view": "view",
      "input.control": "control",
      chat: "chat",
    });
  });

  it("requiredCapabilities adds view for control and elevated when asked", () => {
    expect(requiredCapabilities("shell.exec")).toEqual(["shell"]);
    expect(requiredCapabilities("shell.exec", true)).toEqual(["shell", "elevated"]);
    expect(requiredCapabilities("input.control")).toEqual(["control", "view"]);
    expect(requiredCapabilities("fs.delete", false)).toEqual(["files_manage"]);
  });

  it("every op summary variant parses and its op is a known OpName", () => {
    const summaries: Array<[OpName, unknown]> = [
      ["sysinfo.section", { op: "sysinfo.section", section: "events" }],
      ["screen.view", { op: "screen.view", display: 0 }],
      ["input.control", { op: "input.control" }],
      ["fs.list", { op: "fs.list", path: "/home" }],
      ["fs.rename", { op: "fs.rename", from: "/a", to: "/b" }],
      ["fs.mkdir", { op: "fs.mkdir", path: "/a" }],
      ["fs.delete", { op: "fs.delete", path: "/a", kind: "folder", size: null }],
      ["registry.read", { op: "registry.read", key: "HKCU\\Software" }],
      [
        "registry.write",
        { op: "registry.write", action: "set_value", key: "HKCU\\Software\\X", name: "N", type: "REG_DWORD", oldSha256: null, newSha256: sha, oldShown: null, newShown: "1", backup: "x.reg" },
      ],
      ["registry.import", { op: "registry.import", changes: 3, sha256: sha, backup: "x.reg" }],
    ];
    for (const [op, summary] of summaries) {
      const msg = { type: "op_authorize", opId: "o1", participantId: "p1", capability: OP_CAPABILITY[op], op, summary };
      expect(ClientToServerSchema.safeParse(msg).success, op).toBe(true);
    }
  });

  it("op_authorize: elevated flag is a boolean; 'elevated' is never a capability here", () => {
    const base = { type: "op_authorize", opId: "o1", participantId: "p1", capability: "shell", op: "shell.exec", summary: { op: "shell.exec", shell: "sh", commandRedacted: "ls", commandSha256: sha, commandLength: 2 } };
    expect(ClientToServerSchema.safeParse({ ...base, elevated: true }).success).toBe(true);
    expect(ClientToServerSchema.safeParse({ ...base, elevated: "yes" }).success).toBe(false);
    expect(ClientToServerSchema.safeParse({ ...base, capability: "elevated" }).success).toBe(false);
  });

  it("registry audit fields are length limited", () => {
    const w = { op: "registry.write", action: "set_value", key: "k", name: "n", type: "REG_SZ", oldSha256: null, newSha256: null, oldShown: "x".repeat(201), newShown: null, backup: "b" };
    const msg = { type: "op_authorize", opId: "o", participantId: "p", capability: "registry_write", op: "registry.write", summary: w };
    expect(ClientToServerSchema.safeParse(msg).success).toBe(false);
    expect(ClientToServerSchema.safeParse({ ...msg, summary: { ...w, oldShown: "x".repeat(200) } }).success).toBe(true);
    expect(ClientToServerSchema.safeParse({ ...msg, summary: { ...w, key: "k".repeat(LIMITS.regPathChars + 1) } }).success).toBe(false);
    expect(ClientToServerSchema.safeParse({ ...msg, summary: { ...w, backup: "b".repeat(261) } }).success).toBe(false);
  });
});

describe("signalling additions", () => {
  it("commit carries an optional deviceSig of exactly 86 base64url characters, both directions", () => {
    const c = { type: "commit", to: "p1", commitment: sha };
    expect(ClientToServerSchema.safeParse(c).success).toBe(true);
    expect(ClientToServerSchema.safeParse({ ...c, deviceSig: sig }).success).toBe(true);
    expect(ClientToServerSchema.safeParse({ ...c, deviceSig: sig + "A" }).success).toBe(false);
    expect(ClientToServerSchema.safeParse({ ...c, deviceSig: "+".repeat(86) }).success).toBe(false);
    const s = { type: "commit", from: "endpoint", commitment: sha };
    expect(ServerToClientSchema.safeParse(s).success).toBe(true);
    expect(ServerToClientSchema.safeParse({ ...s, deviceSig: sig }).success).toBe(true);
    expect(ServerToClientSchema.safeParse({ ...s, deviceSig: "short" }).success).toBe(false);
  });

  it("sas_result accepts via typed or device_key only", () => {
    const m = { type: "sas_result", participantId: "p1", matched: true };
    expect(ClientToServerSchema.safeParse({ ...m, via: "device_key" }).success).toBe(true);
    expect(ClientToServerSchema.safeParse({ ...m, via: "typed" }).success).toBe(true);
    expect(ClientToServerSchema.safeParse({ ...m, via: "magic" }).success).toBe(false);
  });

  it("session snapshots gain kind, assetId and presence; old snapshots still parse", () => {
    const base = {
      id: "s1", status: "connected", ownerParticipantId: "p1", participants: [], requested: ["view"],
      createdAt: "2026-01-01T00:00:00Z", expiresAt: "2026-01-01T08:00:00Z",
    };
    expect(SessionSchema.safeParse(base).success).toBe(true);
    expect(SessionSchema.safeParse({ ...base, kind: "unattended", assetId: "a1", presence: "nobody", requested: ["view", "control", "elevated"] }).success).toBe(true);
    expect(SessionSchema.safeParse({ ...base, kind: "hidden" }).success).toBe(false);
    expect(SessionSchema.safeParse({ ...base, presence: "maybe" }).success).toBe(false);
    expect(SessionSchema.safeParse({ ...base, endReason: "policy" }).success).toBe(true);
  });

  it("capability lists may hold ten entries and no more", () => {
    expect(CreateSessionBodySchema.safeParse({ requested: [...ALL_CAPABILITIES] }).success).toBe(true);
    expect(CreateSessionBodySchema.safeParse({ requested: [...ALL_CAPABILITIES, "chat"] }).success).toBe(false);
  });
});

describe("ctl requests (technician to agent)", () => {
  const ok: Array<[string, unknown]> = [
    ["screen.displays", { t: "screen.displays", id: "1" }],
    ["screen.start", { t: "screen.start", id: "1", display: 0, maxFps: 15, maxWidth: 1920, codecs: ["h264", "jpeg"] }],
    ["screen.stop", { t: "screen.stop", id: "1" }],
    ["screen.keyframe", { t: "screen.keyframe" }],
    ["screen.quality", { t: "screen.quality", maxFps: 30, maxWidth: 3840 }],
    ["control.start", { t: "control.start", id: "1" }],
    ["control.stop", { t: "control.stop", id: "1" }],
    ["sysinfo.section", { t: "sysinfo.section", id: "1", section: "processes" }],
    ["fs.roots", { t: "fs.roots", id: "1" }],
    ["fs.list", { t: "fs.list", id: "1", path: "C:\\Users", elevated: false }],
    ["fs.rename", { t: "fs.rename", id: "1", from: "/a", to: "/b" }],
    ["fs.mkdir", { t: "fs.mkdir", id: "1", path: "/a" }],
    ["fs.delete", { t: "fs.delete", id: "1", path: "/a" }],
    ["file.pull.request elevated", { t: "file.pull.request", id: "1", path: "/a", elevated: true }],
    ["file.push.offer onExists", { t: "file.push.offer", id: "1", transferId: "t1", name: "a.txt", size: 1, sha256: sha, onExists: "skip" }],
    ["shell.exec elevated", { t: "shell.exec", id: "1", shell: "sh", command: "ls", elevated: true }],
    ["reg.list", { t: "reg.list", id: "1", hive: "HKCU", path: "Software" }],
    ["reg.search", { t: "reg.search", id: "1", hive: "HKLM", path: "", query: "x", maxResults: 500 }],
    ["reg.write dword", { t: "reg.write", id: "1", action: "set_value", hive: "HKCU", path: "Software\\X", name: "N", type: "REG_DWORD", data: 1 }],
    ["reg.write multi", { t: "reg.write", id: "1", action: "set_value", hive: "HKCU", path: "S", name: "N", type: "REG_MULTI_SZ", data: ["a", "b"] }],
    ["reg.write delete key", { t: "reg.write", id: "1", action: "delete_key", hive: "HKCU", path: "S\\Empty" }],
    ["reg.export", { t: "reg.export", id: "1", transferId: "t2", hive: "HKCU", path: "S" }],
    ["reg.import", { t: "reg.import", id: "1", transferId: "t3", size: 100, sha256: sha }],
    ["device_verified", { t: "device_verified" }],
  ];
  it.each(ok)("accepts %s", (_n, msg) => {
    expect(CtlRequestSchema.safeParse(msg).success).toBe(true);
  });

  const bad: Array<[string, unknown]> = [
    ["fps 0", { t: "screen.start", id: "1", display: 0, maxFps: 0, maxWidth: 1920, codecs: ["jpeg"] }],
    ["fps 31", { t: "screen.start", id: "1", display: 0, maxFps: 31, maxWidth: 1920, codecs: ["jpeg"] }],
    ["width 319", { t: "screen.start", id: "1", display: 0, maxFps: 5, maxWidth: 319, codecs: ["jpeg"] }],
    ["width 3841", { t: "screen.quality", maxFps: 5, maxWidth: 3841 }],
    ["no codec", { t: "screen.start", id: "1", display: 0, maxFps: 5, maxWidth: 800, codecs: [] }],
    ["bad codec", { t: "screen.start", id: "1", display: 0, maxFps: 5, maxWidth: 800, codecs: ["vp9"] }],
    ["unknown key", { t: "screen.keyframe", extra: 1 }],
    ["unknown section", { t: "sysinfo.section", id: "1", section: "passwords" }],
    ["search query 201", { t: "reg.search", id: "1", hive: "HKCU", path: "", query: "x".repeat(201), maxResults: 5 }],
    ["maxResults 501", { t: "reg.search", id: "1", hive: "HKCU", path: "", query: "x", maxResults: 501 }],
    ["bad hive", { t: "reg.list", id: "1", hive: "HKXX", path: "" }],
    ["reg path too long", { t: "reg.list", id: "1", hive: "HKCU", path: "x".repeat(LIMITS.regPathChars + 1) }],
    ["reg data too long", { t: "reg.write", id: "1", action: "set_value", hive: "HKCU", path: "S", name: "N", type: "REG_SZ", data: "x".repeat(LIMITS.regDataChars + 1) }],
    ["multi_sz 257 items", { t: "reg.write", id: "1", action: "set_value", hive: "HKCU", path: "S", name: "N", type: "REG_MULTI_SZ", data: Array(257).fill("a") }],
    ["negative dword", { t: "reg.write", id: "1", action: "set_value", hive: "HKCU", path: "S", name: "N", type: "REG_DWORD", data: -1 }],
    ["bad reg action", { t: "reg.write", id: "1", action: "format", hive: "HKCU", path: "S" }],
    ["import too big", { t: "reg.import", id: "1", transferId: "t3", size: LIMITS.regImportMaxBytes + 1, sha256: sha }],
    ["transferId with slash", { t: "reg.export", id: "1", transferId: "a/b", hive: "HKCU", path: "S" }],
    ["onExists overwrite", { t: "file.push.offer", id: "1", transferId: "t1", name: "a", size: 1, sha256: sha, onExists: "overwrite" }],
    ["empty path", { t: "fs.list", id: "1", path: "" }],
  ];
  it.each(bad)("refuses %s", (_n, msg) => {
    expect(CtlRequestSchema.safeParse(msg).success).toBe(false);
  });
});

describe("ctl events (agent to technician)", () => {
  const entry = { name: "a", path: "/a", kind: "file", size: 1, mtime: null, hidden: false, readOnly: false };
  const ok: Array<[string, unknown]> = [
    ["hello v3", { t: "hello", agentVersion: "1", platform: "windows", shells: ["cmd"], effective: ["chat", "control"], sasConfirmed: false, maxFileBytes: 1, protocol: 3, mode: "unattended", runsAs: "system", features: ["screen", "registry"] }],
    ["hello v2 (old agent)", { t: "hello", agentVersion: "1", platform: "linux", shells: ["sh"], effective: ["chat"], sasConfirmed: false, maxFileBytes: 1 }],
    ["screen.displays", { t: "screen.displays", id: "1", displays: [{ id: 0, name: "Display 1", width: 1920, height: 1080, primary: true }] }],
    ["screen.started", { t: "screen.started", id: "1", display: 0, width: 1920, height: 1080, codec: "h264" }],
    ["screen.stopped", { t: "screen.stopped", reason: "secure_desktop" }],
    ["screen.state", { t: "screen.state", secureDesktop: true, locked: false }],
    ["permission", { t: "permission", kind: "accessibility", state: "asking" }],
    ["control.started", { t: "control.started", id: "1" }],
    ["control.stopped", { t: "control.stopped", reason: "revoked" }],
    ["sysinfo.part", { t: "sysinfo.part", id: "1", section: "disks", seq: 0, last: true, rows: [{ a: "x", b: 1, c: true, d: null }], warnings: ["w"] }],
    ["fs.roots", { t: "fs.roots", id: "1", roots: [{ ...entry, kind: "drive" }] }],
    ["fs.list", { t: "fs.list", id: "1", path: "/", seq: 0, last: true, entries: [entry], truncated: false }],
    ["fs.done", { t: "fs.done", id: "1", op: "delete", path: "/a", trashed: true }],
    ["reg.list", { t: "reg.list", id: "1", hive: "HKCU", path: "S", seq: 0, last: true, keys: ["a"], values: [{ name: "n", type: "REG_SZ", data: "x", truncated: false }], truncated: false }],
    ["reg.search", { t: "reg.search", id: "1", seq: 0, last: true, hits: [{ path: "S", name: null }], truncated: true }],
    ["reg.done", { t: "reg.done", id: "1", backup: "x.reg" }],
    ["error with new code", { t: "error", id: "1", code: "helper_unavailable", message: "no helper" }],
  ];
  it.each(ok)("accepts %s", (_n, msg) => {
    expect(CtlEventSchema.safeParse(msg).success).toBe(true);
  });

  const bad: Array<[string, unknown]> = [
    ["501 rows", { t: "sysinfo.part", id: "1", section: "disks", seq: 0, last: true, rows: Array(501).fill({ a: 1 }) }],
    ["row with 33 keys", { t: "sysinfo.part", id: "1", section: "disks", seq: 0, last: true, rows: [Object.fromEntries(Array.from({ length: 33 }, (_, i) => ["k" + i, 1]))] }],
    ["row value 1001 chars", { t: "sysinfo.part", id: "1", section: "disks", seq: 0, last: true, rows: [{ a: "x".repeat(1001) }] }],
    ["row nested object", { t: "sysinfo.part", id: "1", section: "disks", seq: 0, last: true, rows: [{ a: { b: 1 } }] }],
    ["501 entries", { t: "fs.list", id: "1", path: "/", seq: 0, last: true, entries: Array(501).fill(entry), truncated: true }],
    ["2001 keys", { t: "reg.list", id: "1", hive: "HKCU", path: "S", seq: 0, last: true, keys: Array(2001).fill("a"), values: [], truncated: true }],
    ["1001 values", { t: "reg.list", id: "1", hive: "HKCU", path: "S", seq: 0, last: true, keys: [], values: Array(1001).fill({ name: "n", type: "REG_SZ", data: "x", truncated: false }), truncated: true }],
    ["17 displays", { t: "screen.displays", id: "1", displays: Array(17).fill({ id: 0, name: "d", width: 1, height: 1, primary: false }) }],
    ["display 0 wide", { t: "screen.displays", id: "1", displays: [{ id: 0, name: "d", width: 0, height: 1, primary: false }] }],
    ["screen.stopped bad reason", { t: "screen.stopped", reason: "because" }],
    ["fs kind link2", { t: "fs.roots", id: "1", roots: [{ ...entry, kind: "device" }] }],
    ["hello bad feature", { t: "hello", agentVersion: "1", platform: "windows", shells: [], effective: [], sasConfirmed: false, maxFileBytes: 1, features: ["root"] }],
    ["extra key", { t: "control.started", id: "1", x: 1 }],
  ];
  it.each(bad)("refuses %s", (_n, msg) => {
    expect(CtlEventSchema.safeParse(msg).success).toBe(false);
  });
});

describe("limits and audit names", () => {
  it("has every key of design 3.3 with the stated values", () => {
    expect(LIMITS).toMatchObject({
      screenMaxFps: 30, screenDefaultFps: 15, screenMaxWidth: 3840, screenDefaultWidth: 1920,
      screenChunkBytes: 60 * 1024, screenBufferHighWater: 2 * 1024 * 1024, screenBufferLowWater: 512 * 1024,
      screenKeyframeIntervalS: 5, screenMaxFrameBytes: 4 * 1024 * 1024,
      inputEventsPerSecond: 250, inputBurst: 500, inputTextChars: 64,
      helperStartTimeoutMs: 10_000, helperRestartsPerSession: 3, bannerConfirmTimeoutMs: 3_000,
      fsListMaxEntries: 5_000, fsListPartEntries: 500, fsOpsPerMinute: 60,
      sysinfoSectionMaxRows: 5_000, sysinfoPartRows: 500, sysinfoSectionMinIntervalS: 2, sysinfoCollectorTimeoutMs: 30_000,
      eventMessageChars: 300,
      regPathChars: 1024, regDataChars: 16_384, regListMaxKeys: 2_000, regListMaxValues: 1_000, regWritesPerMinute: 30,
      regImportMaxBytes: 1024 * 1024, regImportMaxChanges: 2_000, regBackupDays: 90,
      unattendedAskTimeoutS: 60, presenceIdleMinutes: 10,
      deviceHeartbeatMinutes: 15, deviceOnlineGraceMinutes: 16, enrolmentMaxDays: 7,
      helpRequestChars: 500, queueItemTtlHours: 8,
    });
  });

  it("the v1 limits are unchanged", () => {
    expect(LIMITS.fileChunkBytes).toBe(16 * 1024);
    expect(LIMITS.ctlMessageBytes).toBe(64 * 1024);
    expect(LIMITS.codeDigits).toBe(9);
  });

  it("every audit event of design section 8 exists once, and none is duplicated", () => {
    const names = [
      "screen_view_authorized", "screen_view_denied", "screen_view_finished", "control_authorized", "control_denied", "control_finished",
      "sysinfo_section_authorized", "sysinfo_section_denied", "file_list_authorized", "file_list_denied",
      "file_rename_authorized", "file_mkdir_authorized", "file_delete_authorized", "file_rename_finished", "file_mkdir_finished", "file_delete_finished",
      "file_rename_denied", "file_mkdir_denied", "file_delete_denied",
      "registry_read_authorized", "registry_read_denied", "registry_write_authorized", "registry_write_denied", "registry_write_finished",
      "registry_import_authorized", "registry_import_finished", "elevated_op", "device_enrolled", "device_enrol_failed",
      "asset_approved", "asset_disabled", "asset_enabled", "asset_removed", "asset_removed_offline", "asset_updated", "device_proof_failed",
      "asset_jump_requested", "unattended_session_started", "unattended_session_refused", "ended_by_person",
      "device_key_verified", "device_key_pin_changed", "installer_created", "installer_revoked",
      "group_saved", "group_deleted", "grants_changed", "policy_changed",
      "help_requested", "queue_accepted", "queue_declined", "queue_transferred", "queue_expired",
      "invitation_emailed", "invitation_copied", "audit_exported", "seal_test_sent", "help_lookup",
    ];
    for (const n of names) expect(AUDIT_EVENT_TYPES as readonly string[], n).toContain(n);
    expect(new Set(AUDIT_EVENT_TYPES).size).toBe(AUDIT_EVENT_TYPES.length);
    // v1 names are all still there
    for (const n of ["session_created", "sysinfo_read_authorized", "shell_command_finished", "file_pull_finished", "server_started"]) {
      expect(AUDIT_EVENT_TYPES as readonly string[]).toContain(n);
    }
  });
});

describe("protocol 2 compatibility with the old strict schema (checklist 45)", () => {
  // A copy of the protocol 2 definition, kept here on purpose: it must never follow the new enum.
  const OldCapabilityListSchema = z
    .array(z.enum(["view", "chat", "sysinfo", "shell", "files_push", "files_pull"]))
    .max(6);

  it("every list the server clips for a protocol 2 endpoint parses with the old schema", () => {
    const samples: Capability[][] = [
      [...ALL_CAPABILITIES],
      [...ALL_CAPABILITIES].reverse(),
      ["control", "elevated", "registry_write", "files_manage"],
      ["chat", "control"],
      [],
    ];
    for (const s of samples) expect(OldCapabilityListSchema.safeParse(capsForProtocol(s, 2)).success).toBe(true);
    for (const p of [0, 1, 2]) expect(OldCapabilityListSchema.safeParse(capsForProtocol([...ALL_CAPABILITIES], p)).success).toBe(true);
  });

  it("the unclipped list is refused by the old schema (so the clipping is what protects old agents)", () => {
    expect(OldCapabilityListSchema.safeParse([...ALL_CAPABILITIES]).success).toBe(false);
    expect(OldCapabilityListSchema.safeParse(["control"]).success).toBe(false);
  });
});

describe("two-step and SAS lists are separate (review M2)", () => {
  it("MFA_GATED excludes view and chat and holds the senior capabilities", () => {
    expect(MFA_GATED).not.toContain("view");
    expect(MFA_GATED).not.toContain("chat");
    for (const c of ["control", "sysinfo", "shell", "files_push", "files_pull", "files_manage", "registry_write", "elevated"] as const) {
      expect(MFA_GATED).toContain(c);
    }
  });
  it("sasGatedFor: web and protocol 2 keep the v2 list; protocol 3 agents gate view and control", () => {
    expect(sasGatedFor("web", 3)).not.toContain("view");
    expect(sasGatedFor("web", 3)).toEqual(SAS_GATED_V2);
    expect(sasGatedFor("agent", 2)).toEqual(SAS_GATED_V2);
    expect(sasGatedFor("agent", 3)).toContain("view");
    expect(sasGatedFor("agent", 3)).toContain("control");
    expect(sasGatedFor("agent", 3)).toEqual(SAS_GATED);
  });
  it("the v2 list is exactly what Talio gates today", () => {
    expect([...SAS_GATED_V2]).toEqual(["sysinfo", "shell", "files_push", "files_pull"]);
  });
});

describe("review L1 to L4 and info items", () => {
  const sum = (op: string) => ({ op }) as { op: string };
  it("checkOpShape accepts matching ops and names every failure", () => {
    expect(checkOpShape({ op: "screen.view", capability: "view", summary: sum("screen.view") })).toEqual({ ok: true, required: ["view"] });
    expect(checkOpShape({ op: "input.control", capability: "control", summary: sum("input.control"), elevated: true })).toEqual({
      ok: true,
      required: ["control", "view", "elevated"],
    });
    expect(checkOpShape({ op: "nope", capability: "view", summary: sum("nope") })).toMatchObject({ ok: false, reason: "unknown_op" });
    expect(checkOpShape({ op: "toString", capability: "view", summary: sum("toString") })).toMatchObject({ ok: false, reason: "unknown_op" });
    expect(checkOpShape({ op: "screen.view", capability: "view", summary: sum("fs.list") })).toMatchObject({ ok: false, reason: "summary_mismatch" });
    expect(checkOpShape({ op: "fs.delete", capability: "files_pull", summary: sum("fs.delete") })).toMatchObject({ ok: false, reason: "capability_mismatch" });
    expect(checkOpShape({ op: "shell.exec", capability: "elevated", summary: sum("shell.exec") })).toMatchObject({ ok: false, reason: "elevated_is_a_flag" });
  });

  it("L2: device key coordinates are exactly 43 base64url characters, so the thumbprint cannot be ambiguous", () => {
    const ok = { kty: "EC", crv: "P-256", x: "A".repeat(43), y: "B".repeat(43) };
    expect(DeviceKeySchema.safeParse(ok).success).toBe(true);
    expect(DeviceKeySchema.safeParse({ ...ok, x: 'A","y":"B' }).success).toBe(false);
    expect(DeviceKeySchema.safeParse({ ...ok, y: "B".repeat(42) }).success).toBe(false);
    expect(DeviceKeySchema.safeParse({ ...ok, x: "A".repeat(44) }).success).toBe(false);
  });

  it("L3: DWORD is a number up to 2^32-1; QWORD is a decimal string up to 2^64-1", () => {
    const w = (type: string, data: unknown) =>
      CtlRequestSchema.safeParse({ t: "reg.write", id: "1", action: "set_value", hive: "HKCU", path: "S", name: "N", type, data }).success;
    expect(w("REG_DWORD", 4294967295)).toBe(true);
    expect(w("REG_DWORD", 4294967296)).toBe(false);
    expect(w("REG_QWORD", "18446744073709551615")).toBe(true);
    expect(w("REG_QWORD", "18446744073709551616")).toBe(false);
    expect(w("REG_QWORD", 5)).toBe(false);
    expect(w("REG_QWORD", "-1")).toBe(false);
    expect(w("REG_SZ", 5)).toBe(false);
    expect(w("REG_MULTI_SZ", ["a", "b"])).toBe(true);
    expect(w("REG_BINARY", "0aFF")).toBe(true);
    expect(w("REG_BINARY", "xyz")).toBe(false);
    const value = (type: string, data: unknown) =>
      CtlEventSchema.safeParse({ t: "reg.list", id: "1", hive: "HKCU", path: "S", seq: 0, last: true, keys: [], values: [{ name: "n", type, data, truncated: false }], truncated: false }).success;
    expect(value("REG_QWORD", "9007199254740993")).toBe(true);
    expect(value("REG_QWORD", 9007199254740993)).toBe(false);
  });

  it("L4: needKeyframe is reported once per loss, not once per delta frame", () => {
    const asm = new ScreenAssembler();
    const delta = (seq: number) =>
      encodeScreenChunk({ keyframe: false, last: true, codec: "h264", display: 0, width: 64, height: 64, seq, chunkIndex: 0, ts: 0 }, new Uint8Array([1]));
    const key = (seq: number) =>
      encodeScreenChunk({ keyframe: true, last: true, codec: "h264", display: 0, width: 64, height: 64, seq, chunkIndex: 0, ts: 0 }, new Uint8Array([1]));
    const flags = [1, 2, 3, 4].map((s) => asm.push(delta(s)).needKeyframe);
    expect(flags).toEqual([true, false, false, false]);
    expect(asm.push(key(5)).frame).toBeDefined();
    expect(asm.push(delta(6)).frame).toBeDefined();
    asm.reset();
    expect(asm.push(delta(7)).needKeyframe).toBe(true);
  });

  it("info: the screen header display is 0..63, like the ctl schemas", () => {
    const h = { keyframe: true, last: true, codec: "jpeg" as const, width: 8, height: 8, seq: 1, chunkIndex: 0, ts: 0 };
    expect(() => encodeScreenChunk({ ...h, display: 64 }, new Uint8Array(1))).toThrow(RangeError);
    const bytes = encodeScreenChunk({ ...h, display: 63 }, new Uint8Array(1));
    expect(decodeScreenChunk(bytes).ok).toBe(true);
    bytes[5] = 64;
    expect(decodeScreenChunk(bytes).ok).toBe(false);
  });

  it("info: policy hours need from before to", () => {
    const base = { whenPresent: "ask", whenNobody: "nobody", caps: ["view"], maxMinutes: 30, requireReason: false };
    const hours = (from: string, to: string) => DevicePolicySchema.safeParse({ ...base, hours: [{ day: 1, from, to }] }).success;
    expect(hours("08:00", "17:00")).toBe(true);
    expect(hours("17:00", "08:00")).toBe(false);
    expect(hours("08:00", "08:00")).toBe(false);
  });
});

describe("help.lookup schemas (way 1)", () => {
  it("accepts a code and a plain answer; refuses extra keys", async () => {
    const { HelpLookupRequestSchema, HelpLookupResponseSchema } = await import("../src/index.js");
    expect(HelpLookupRequestSchema.safeParse({ code: "482915736" }).success).toBe(true);
    expect(HelpLookupRequestSchema.safeParse({ code: "482915736", tenant: "AAAAAAAAAAAAAAAA" }).success).toBe(false);
    expect(HelpLookupRequestSchema.safeParse({ code: "" }).success).toBe(false);
    const ok = { tenant: "AAAAAAAAAAAAAAAA", company: "Riverside Hotel", technician: { displayName: "Somchai P.", account: "somchai.p" }, link: "k".repeat(43), linkExpiresAt: "2026-12-14T08:15:00.000Z" };
    expect(HelpLookupResponseSchema.safeParse(ok).success).toBe(true);
    expect(HelpLookupResponseSchema.safeParse({ ...ok, link: "short" }).success).toBe(false);
    expect(HelpLookupResponseSchema.safeParse({ ...ok, token: "x" }).success).toBe(false);
    expect(HelpLookupResponseSchema.safeParse({ ...ok, tenant: "short" }).success).toBe(false);
  });
  it("join: exactly one of code+tenant or link; the link answer and the link.status schemas", async () => {
    const { TaJoinRequestSchema, TaJoinResponseSchema, LinkStatusResponseSchema, LinkStatusRequestSchema, SessionSchema } = await import("../src/index.js");
    const common = { endpoint: { kind: "agent", platform: "windows" }, deviceKey: { kty: "EC", crv: "P-256", x: "x".repeat(43), y: "y".repeat(43) } };
    const L = "k".repeat(43);
    expect(TaJoinRequestSchema.safeParse({ ...common, code: "482915736", tenant: "AAAAAAAAAAAAAAAA", protocol: 2 }).success).toBe(true);
    expect(TaJoinRequestSchema.safeParse({ ...common, link: L, protocol: 2 }).success).toBe(true);
    expect(TaJoinRequestSchema.safeParse({ ...common, link: L, protocol: 3 }).success).toBe(true);
    expect(TaJoinRequestSchema.safeParse({ ...common, link: L, protocol: 4 }).success).toBe(false);
    expect(TaJoinRequestSchema.safeParse({ ...common, link: L, tenant: "AAAAAAAAAAAAAAAA", protocol: 2 }).success).toBe(false);   // no tenant with a link
    expect(TaJoinRequestSchema.safeParse({ ...common, link: L, code: "482915736", protocol: 2 }).success).toBe(false);              // not both
    expect(TaJoinRequestSchema.safeParse({ ...common, code: "482915736", protocol: 2 }).success).toBe(false);                         // a code needs its tenant
    expect(TaJoinRequestSchema.safeParse({ ...common, link: L.slice(1), protocol: 2 }).success).toBe(false);
    const res = { sessionId: "s1", endpointToken: "t", technician: { displayName: "Somchai P.", teams: [] }, requested: ["view"], protocol: 2, pollUrl: "https://x.example/f" };
    expect(TaJoinResponseSchema.safeParse({ ...res, tenant: "AAAAAAAAAAAAAAAA", company: "Riverside Hotel", awaitingStart: true }).success).toBe(true);
    expect(TaJoinResponseSchema.safeParse(res).success).toBe(true);
    expect(LinkStatusRequestSchema.safeParse({ link: L }).success).toBe(true);
    expect(LinkStatusResponseSchema.safeParse({ valid: true, company: "Riverside Hotel", technicianName: "Somchai P.", expiresAt: "2026-12-14T09:00:00.000Z" }).success).toBe(true);
    expect(LinkStatusResponseSchema.safeParse({ valid: false, company: "x", technicianName: "y", expiresAt: "z" }).success).toBe(false);
    const sess = { id: "s", status: "waiting_for_consent", ownerParticipantId: "p", participants: [], requested: ["view"], createdAt: "2026-12-14T08:00:00.000Z", expiresAt: "2026-12-14T09:00:00.000Z" };
    expect(SessionSchema.safeParse(sess).success).toBe(true);   // old snapshots still parse
    expect(SessionSchema.safeParse({ ...sess, joinedVia: "link", awaitingStart: true, link: { state: "used", expiresAt: "2026-12-14T09:00:00.000Z", count: 2 } }).success).toBe(true);
    expect(SessionSchema.safeParse({ ...sess, link: { state: "sent", expiresAt: "x", count: 6 } }).success).toBe(false);
  });
});
