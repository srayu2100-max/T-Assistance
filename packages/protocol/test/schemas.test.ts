import { describe, expect, it } from "vitest";
import {
  AuditEventSchema,
  ClientToServerSchema,
  CtlEventSchema,
  CtlRequestSchema,
  JoinBodySchema,
  CreateSessionBodySchema,
  ServerToClientSchema,
  SystemInfoSchema,
  LIMITS,
} from "../src/index.js";

const sha = "a".repeat(64);
const tech = {
  id: "dev:alice",
  displayName: "Alice",
  teams: ["helpdesk"],
  roles: ["technician"],
};
const participant = {
  id: "p1",
  technician: tech,
  isOwner: true,
  ceiling: ["view", "chat"],
  consent: [],
  state: "active",
  sasConfirmed: false,
  joinedAt: "2026-01-01T00:00:00Z",
};
const session = {
  id: "s1",
  status: "connected",
  ownerParticipantId: "p1",
  participants: [participant],
  requested: ["view"],
  createdAt: "2026-01-01T00:00:00Z",
  expiresAt: "2026-01-01T08:00:00Z",
};
const sysinfo = {
  collectedAt: "2026-01-01T00:00:00Z",
  os: { platform: "linux", release: "6", version: "v", arch: "x64", name: null, build: null },
  host: { hostname: "h", manufacturer: null, model: null, serialNumber: null },
  cpu: { model: "cpu", logicalCores: 4, speedMHz: 3000, loadAvg: [0, 0, 0] },
  memory: { totalBytes: 10, freeBytes: 5 },
  disks: [{ mount: "/", fsType: "ext4", totalBytes: 10, freeBytes: 5 }],
  network: [{ name: "eth0", mac: null, addresses: [{ family: "IPv4", address: "10.0.0.1", cidr: null, internal: false }] }],
  uptimeSeconds: 10,
  currentUser: { username: "u", homedir: "/home/u" },
  loggedInUsers: null,
  agent: { version: "0.1.0", nodeVersion: "v22" },
  warnings: [],
};

type Case = { name: string; valid: unknown; invalid: Array<[string, unknown]> };
const extra = (o: object) => ({ ...o, surprise: 1 });
const big = (n: number) => "x".repeat(n);

function table(schema: { safeParse(v: unknown): { success: boolean } }, cases: Case[]) {
  for (const c of cases) {
    describe(c.name, () => {
      it("parses a valid sample", () => {
        expect(schema.safeParse(c.valid).success).toBe(true);
      });
      it("rejects an extra field", () => {
        expect(schema.safeParse(extra(c.valid as object)).success).toBe(false);
      });
      for (const [label, bad] of c.invalid) {
        it(`rejects ${label}`, () => {
          expect(schema.safeParse(bad).success).toBe(false);
        });
      }
    });
  }
}

const cts: Case[] = [
  {
    name: "hello technician",
    valid: { type: "hello", as: "technician", sessionId: "s1", ticket: "t" },
    invalid: [["oversize ticket", { type: "hello", as: "technician", sessionId: "s1", ticket: big(300) }], ["wrong as", { type: "hello", as: "admin", sessionId: "s1", ticket: "t" }]],
  },
  {
    name: "hello endpoint",
    valid: { type: "hello", as: "endpoint", sessionId: "s1", token: "t", proof: "p" },
    invalid: [["missing proof", { type: "hello", as: "endpoint", sessionId: "s1", token: "t" }]],
  },
  {
    name: "offer",
    valid: { type: "offer", to: "endpoint", sdp: "v=0" },
    invalid: [["oversize sdp", { type: "offer", to: "endpoint", sdp: big(LIMITS.sdpBytes + 1) }], ["wrong target", { type: "offer", to: "x", sdp: "v=0" }]],
  },
  {
    name: "answer",
    valid: { type: "answer", to: "p1", sdp: "v=0", nonce: "0123456789abcdef0123456789abcdef" },
    invalid: [
      ["oversize sdp", { type: "answer", to: "p1", sdp: big(LIMITS.sdpBytes + 1), nonce: "0123456789abcdef0123456789abcdef" }],
      ["missing nonce", { type: "answer", to: "p1", sdp: "v=0" }],
      ["short nonce", { type: "answer", to: "p1", sdp: "v=0", nonce: "abcd" }],
    ],
  },
  {
    name: "commit_request",
    valid: { type: "commit_request", to: "endpoint" },
    invalid: [["other target", { type: "commit_request", to: "p1" }]],
  },
  {
    name: "commit",
    valid: { type: "commit", to: "p1", commitment: sha },
    invalid: [["not a sha-256", { type: "commit", to: "p1", commitment: "abc" }]],
  },
  {
    name: "sas_reset",
    valid: { type: "sas_reset", participantId: "p1" },
    invalid: [["missing participant", { type: "sas_reset" }]],
  },
  {
    name: "ice",
    valid: { type: "ice", to: "p1", candidate: { candidate: "candidate:1", sdpMid: "0", sdpMLineIndex: 0 } },
    invalid: [["oversize candidate", { type: "ice", to: "p1", candidate: { candidate: big(3000) } }]],
  },
  {
    name: "consent",
    valid: { type: "consent", participantId: "p1", granted: ["chat"], askEachCommand: true },
    invalid: [["unknown capability", { type: "consent", participantId: "p1", granted: ["root"] }]],
  },
  {
    name: "sas_result",
    valid: { type: "sas_result", participantId: "p1", matched: true },
    invalid: [["non-boolean", { type: "sas_result", participantId: "p1", matched: "yes" }]],
  },
  {
    name: "op_authorize shell",
    valid: {
      type: "op_authorize", opId: "o1", participantId: "p1", capability: "shell", op: "shell.exec",
      summary: { op: "shell.exec", shell: "sh", commandRedacted: "ls", commandSha256: sha, commandLength: 2 },
    },
    invalid: [
      ["capability elevated", { type: "op_authorize", opId: "o1", participantId: "p1", capability: "elevated", op: "chat", summary: { op: "chat", direction: "to_endpoint", length: 1 } }],
      ["bad hash", { type: "op_authorize", opId: "o1", participantId: "p1", capability: "shell", op: "shell.exec", summary: { op: "shell.exec", shell: "sh", commandRedacted: "ls", commandSha256: "zz", commandLength: 2 } }],
    ],
  },
  {
    name: "op_authorize sysinfo",
    valid: { type: "op_authorize", opId: "o1", participantId: "p1", capability: "sysinfo", op: "sysinfo.get", summary: { op: "sysinfo.get" } },
    invalid: [["summary extra", { type: "op_authorize", opId: "o1", participantId: "p1", capability: "sysinfo", op: "sysinfo.get", summary: { op: "sysinfo.get", x: 1 } }]],
  },
  {
    name: "op_result",
    valid: { type: "op_result", opId: "o1", outcome: "completed", detail: { exitCode: 0, bytes: 3 } },
    invalid: [["bad outcome", { type: "op_result", opId: "o1", outcome: "nope", detail: {} }], ["detail extra", { type: "op_result", opId: "o1", outcome: "failed", detail: { stack: "x" } }]],
  },
  { name: "end", valid: { type: "end" }, invalid: [["unknown type", { type: "kill" }]] },
  { name: "pong", valid: { type: "pong" }, invalid: [["not an object", "pong"]] },
];
table(ClientToServerSchema, cts);

const stc: Case[] = [
  { name: "challenge", valid: { type: "challenge", nonce: "abc" }, invalid: [["oversize nonce", { type: "challenge", nonce: big(200) }]] },
  { name: "welcome", valid: { type: "welcome", you: { participantId: "p1" }, session }, invalid: [["bad state", { type: "welcome", you: {}, session: { ...session, status: "weird" } }]] },
  { name: "session", valid: { type: "session", session }, invalid: [["participants not array", { type: "session", session: { ...session, participants: {} } }]] },
  {
    name: "participant_request",
    valid: { type: "participant_request", participant, technician: { displayName: "A", teams: [] }, requested: ["view"] },
    invalid: [["bad requested", { type: "participant_request", participant, technician: { displayName: "A", teams: [] }, requested: ["x"] }]],
  },
  { name: "consent_request", valid: { type: "consent_request", participantId: "p1", requested: ["shell"] }, invalid: [["missing field", { type: "consent_request", requested: [] }]] },
  { name: "offer", valid: { type: "offer", from: "p1", sdp: "v=0" }, invalid: [["empty sdp", { type: "offer", from: "p1", sdp: "" }]] },
  { name: "answer", valid: { type: "answer", from: "endpoint", sdp: "v=0", nonce: "0123456789abcdef0123456789abcdef" }, invalid: [["wrong from", { type: "answer", from: "p1", sdp: "v=0", nonce: "0123456789abcdef0123456789abcdef" }], ["missing nonce", { type: "answer", from: "endpoint", sdp: "v=0" }]] },
  { name: "commit_request", valid: { type: "commit_request", from: "p1" }, invalid: [["missing from", { type: "commit_request" }]] },
  { name: "commit", valid: { type: "commit", from: "endpoint", commitment: sha }, invalid: [["wrong from", { type: "commit", from: "p1", commitment: sha }]] },
  { name: "ice", valid: { type: "ice", from: "p1", candidate: { candidate: "c" } }, invalid: [["bad candidate", { type: "ice", from: "p1", candidate: 3 }]] },
  { name: "op_authorized", valid: { type: "op_authorized", opId: "o", ok: false, reason: "not_granted" }, invalid: [["bad reason", { type: "op_authorized", opId: "o", ok: false, reason: "because" }]] },
  { name: "participant_gone", valid: { type: "participant_gone", participantId: "p1", reason: "removed" }, invalid: [["bad reason", { type: "participant_gone", participantId: "p1", reason: "died" }]] },
  { name: "end", valid: { type: "end", reason: "owner" }, invalid: [["bad reason", { type: "end", reason: "bored" }]] },
  { name: "error", valid: { type: "error", code: "bad_request", message: "no" }, invalid: [["bad code", { type: "error", code: "oops", message: "no" }]] },
  { name: "ping", valid: { type: "ping" }, invalid: [["unknown type", { type: "pingg" }]] },
];
table(ServerToClientSchema, stc);

const reqs: Case[] = [
  { name: "sysinfo.get", valid: { t: "sysinfo.get", id: "1" }, invalid: [["missing id", { t: "sysinfo.get" }]] },
  { name: "shell.exec", valid: { t: "shell.exec", id: "1", shell: "sh", command: "echo hi", timeoutMs: 1000 }, invalid: [["bad shell", { t: "shell.exec", id: "1", shell: "fish", command: "x" }], ["timeout too large", { t: "shell.exec", id: "1", shell: "sh", command: "x", timeoutMs: 999999 }]] },
  { name: "shell.cancel", valid: { t: "shell.cancel", id: "1" }, invalid: [["number id", { t: "shell.cancel", id: 1 }]] },
  { name: "file.push.offer", valid: { t: "file.push.offer", id: "1", transferId: "tr_1", name: "a.txt", size: 3, sha256: sha }, invalid: [["bad transfer id", { t: "file.push.offer", id: "1", transferId: "a/b", name: "a", size: 3, sha256: sha }], ["too big", { t: "file.push.offer", id: "1", transferId: "t", name: "a", size: LIMITS.hardMaxFileBytes + 1, sha256: sha }]] },
  { name: "file.pull.request", valid: { t: "file.pull.request", id: "1", path: "/etc/hosts" }, invalid: [["oversize path", { t: "file.pull.request", id: "1", path: big(LIMITS.pathChars + 1) }]] },
  { name: "file.cancel", valid: { t: "file.cancel", transferId: "t1" }, invalid: [["bad id", { t: "file.cancel", transferId: "../x" }]] },
  { name: "chat", valid: { t: "chat", id: "1", text: "hi" }, invalid: [["oversize text", { t: "chat", id: "1", text: big(LIMITS.chatChars + 1) }], ["unknown t", { t: "kill" }]] },
];
table(CtlRequestSchema, reqs);

const evs: Case[] = [
  { name: "hello", valid: { t: "hello", agentVersion: "1", platform: "linux", shells: ["sh"], effective: ["chat"], sasConfirmed: false, maxFileBytes: 10 }, invalid: [["bad platform", { t: "hello", agentVersion: "1", platform: "amiga", shells: [], effective: [], sasConfirmed: false, maxFileBytes: 1 }]] },
  { name: "caps", valid: { t: "caps", effective: [], sasConfirmed: true }, invalid: [["bad cap", { t: "caps", effective: ["x"], sasConfirmed: true }]] },
  { name: "sysinfo.result", valid: { t: "sysinfo.result", id: "1", info: sysinfo }, invalid: [["bad info", { t: "sysinfo.result", id: "1", info: { ...sysinfo, memory: { totalBytes: -1, freeBytes: 0 } } }]] },
  { name: "shell.started", valid: { t: "shell.started", id: "1" }, invalid: [["no id", { t: "shell.started" }]] },
  { name: "shell.output", valid: { t: "shell.output", id: "1", stream: "stdout", data: "hi", seq: 0 }, invalid: [["bad stream", { t: "shell.output", id: "1", stream: "tty", data: "x", seq: 0 }], ["oversize", { t: "shell.output", id: "1", stream: "stdout", data: big(LIMITS.shellOutputMessageBytes * 4 + 1), seq: 0 }]] },
  { name: "shell.exit", valid: { t: "shell.exit", id: "1", exitCode: 0, signal: null, timedOut: false, truncated: false, durationMs: 5 }, invalid: [["float exit", { t: "shell.exit", id: "1", exitCode: 0.5, signal: null, timedOut: false, truncated: false, durationMs: 5 }]] },
  { name: "file.push.ready", valid: { t: "file.push.ready", id: "1", transferId: "t", chunkBytes: 16384 }, invalid: [["neg chunk", { t: "file.push.ready", id: "1", transferId: "t", chunkBytes: -1 }]] },
  { name: "file.push.done", valid: { t: "file.push.done", transferId: "t", savedAs: "a.txt", sha256: sha }, invalid: [["bad hash", { t: "file.push.done", transferId: "t", savedAs: "a", sha256: "ABC" }]] },
  { name: "file.pull.offer", valid: { t: "file.pull.offer", id: "1", transferId: "t", name: "a", size: 1, sha256: sha }, invalid: [["no size", { t: "file.pull.offer", id: "1", transferId: "t", name: "a", sha256: sha }]] },
  { name: "file.pull.done", valid: { t: "file.pull.done", transferId: "t" }, invalid: [["no id", { t: "file.pull.done" }]] },
  { name: "chat", valid: { t: "chat", id: "1", text: "hello" }, invalid: [["empty", { t: "chat", id: "1", text: "" }]] },
  { name: "error", valid: { t: "error", code: "not_granted", message: "no" }, invalid: [["bad code", { t: "error", code: "x", message: "no" }]] },
];
table(CtlEventSchema, evs);

describe("other schemas", () => {
  it("SystemInfo valid and invalid", () => {
    expect(SystemInfoSchema.safeParse(sysinfo).success).toBe(true);
    expect(SystemInfoSchema.safeParse({ ...sysinfo, warnings: [big(501)] }).success).toBe(false);
  });
  it("AuditEvent valid and invalid", () => {
    const ev = { type: "session_created", at: "x", actor: { kind: "system" }, source: "server", detail: { a: ["b"] } };
    expect(AuditEventSchema.safeParse(ev).success).toBe(true);
    expect(AuditEventSchema.safeParse({ ...ev, type: "made_up" }).success).toBe(false);
    expect(AuditEventSchema.safeParse({ ...ev, extra: 1 }).success).toBe(false);
  });
  it("REST bodies", () => {
    expect(CreateSessionBodySchema.safeParse({ requested: ["view"] }).success).toBe(true);
    expect(CreateSessionBodySchema.safeParse({ requested: [] }).success).toBe(false);
    const jk = { kty: "EC", crv: "P-256", x: "a".repeat(43), y: "b".repeat(43) };
    const join = { code: "123456789", endpoint: { kind: "agent", platform: "linux" }, deviceKey: jk };
    expect(JoinBodySchema.safeParse(join).success).toBe(true);
    expect(JoinBodySchema.safeParse({ ...join, deviceKey: { ...jk, d: "private" } }).success).toBe(false);
    expect(JoinBodySchema.safeParse({ ...join, deviceKey: { ...jk, crv: "P-384" } }).success).toBe(false);
  });
});
