# T-Assistance v1: sign-in, sharing, shell, system information, file transfer

Status: design, ready to implement. Audience: the implementing engineer and the security reviewer.
Words in **MUST** / **MUST NOT** are requirements the reviewer checks (section 6 lists them all).

## 0. Summary

v1 adds technician sign-in (generic OIDC plus a dev-only login), sessions joined by a one-time
code with per-capability employee consent, session sharing (invite, remove, transfer ownership),
and three agent capabilities: command shell, system information and file transfer. The browser
web endpoint stays view-only. A new cross-platform **Node.js / TypeScript desktop agent** carries
shell, sysinfo and files over **WebRTC data channels, end to end**. The session service never sees
command text or file bytes on the wire, yet it authorises and audits every operation, because the
agent must ask it before executing anything ("authorise-and-audit", section 1.2).

Every operation passes **two independent gates**: the server's role ceiling (in the server) and the
employee's consent (in the agent, on the employee's device). Both must say yes.

---

## 1. Decisions

### 1.1 First working agent: Node.js / TypeScript desktop agent (`agents/node-agent`)

A Node.js 22 agent in a new workspace package `@t-assistance/agent`, running on Windows, macOS
and Linux, launched by the signed-in employee in a terminal window. It reuses the protocol types
and zod schemas, the same test runner, and the same language as the rest of the stack, so one
engineer can build and test the whole path in one pass. `child_process`, `fs` and `os` cover shell,
files and sysinfo without native code; the only native dependency is `node-datachannel`
(libdatachannel bindings, prebuilt for win/mac/linux x64/arm64, with a W3C `RTCPeerConnection`
polyfill). The employee UI is a terminal UI behind an `EmployeeUi` interface, so a GUI (Electron
or the native Rust agents) can replace it later without touching policy code. Rejected: Electron
now (150 MB, larger attack surface, packaging work, no gain for policy); finishing the Rust core
first (no WebRTC stack chosen, much longer to first working path); the browser (cannot run commands
or touch files by design). The Node agent has **no screen view or input control** in v1; it is the
reference implementation of the capability protocol that the native agents will implement later.

### 1.2 Transport: WebRTC data channels end to end, with server authorise-and-audit

Shell, sysinfo, file and chat traffic flows console <-> agent on WebRTC data channels (DTLS,
end-to-end encrypted). The session service only relays signaling. This keeps the original promise
(the server never sees session content), avoids building the service into a high-value data
relay, and reuses the WebRTC/TURN path the screen view needs anyway. To keep the server in the
loop for enforcement and audit, the agent sends `op_authorize` (capability, participant, redacted
summary) over its signaling WebSocket and executes **only after** the server answers
`op_authorized { ok: true }`; the server checks the participant's role ceiling and appends the
audit record first. A compromised server could try to MITM DTLS by swapping fingerprints in
signaling, so both ends display a 6-digit **short authentication string (SAS)** derived from both
DTLS fingerprints, and the employee confirms it matches what the technician reads out before any
shell, file or sysinfo operation for that participant. Corporate networks: UDP may be blocked, so
production **MUST** provide TURN over TLS on 443 (`turns:`), with short-lived coturn REST
credentials (already in `infra/coturn`). Risk accepted: some networks also block TURN/TLS; v1.1
may add a WebSocket relay mode in which the same `ctl` messages are wrapped in application-layer
encryption (X25519 + AES-GCM, keys authenticated by the same SAS). The ctl protocol is written
against a small `DataChannelLike` interface so that change is a transport swap only.

### 1.3 Persistence: in-memory stores behind interfaces, append-only JSONL audit file

Sessions, invitations, tokens and the user directory stay in memory behind the existing
`SessionStore` style interfaces (all live state is short-lived; a restart ends all sessions and
signs everyone out, which fails closed). The audit log **MUST** survive restarts, so it becomes a
`FileAuditLog`: append-only JSONL with a SHA-256 hash chain (`prevHash`, `hash`) and an
`npm run audit:verify` command, plus a copy to stdout for log shipping. No external services: `npm
install && npm test` and `npm run dev:*` work on a laptop. PostgreSQL (sessions, audit table with
INSERT-only grants) and SIEM forwarding are v1.1, implemented behind the same interfaces.

### 1.4 Authentication and tokens

Technicians sign in with OIDC authorization code + PKCE through **`openid-client` 6.x** in the
session service (backend-for-frontend; the console never holds IdP tokens). Discovery, ID token
signature, `iss`, `aud`, `exp`, `nonce` and `state` are validated by the library; groups are mapped
to roles by configuration because the IdP is not chosen. The service then issues its own **opaque
random tokens** (32 bytes, stored only as SHA-256 hashes in memory) instead of JWTs: every token is
checked server-side anyway, revocation is instant, and no signing key needs managing. Console
token: HttpOnly cookie. WebSocket: single-use 30-second ticket. Endpoint token: bound to the
session and to a device key (ECDSA P-256) with proof of possession at WebSocket hello. A dev-only
login (`AUTH_MODE=dev`) with fixed users refuses to start under `NODE_ENV=production`, accepts only
loopback clients and logs loudly.

### 1.5 Node version and test runner

Node 20 is end of life (April 2026). Raise `engines.node` to `>=22.12` and CI to Node 22. Tests use
**`vitest` 5** at the root (`npm test` -> `vitest run`), `supertest` for REST, `ws` clients for the
hub, and real in-process `node-datachannel` peers on loopback for end-to-end tests. No network or
external service is needed at test time.

### 1.6 Dependencies (exact)

| Package | Version | Where | Why |
| --- | --- | --- | --- |
| `openid-client` | `^6.9.1` | session-service | OIDC discovery, PKCE, code exchange, ID token validation |
| `cookie` | `^1.1.1` | session-service | Cookie parse/serialize (`parse`, `serialize`) |
| `zod` | `^4.6.7` | protocol | Strict runtime validation of every REST body, WS and data-channel message |
| `node-datachannel` | `~0.33.7` | agent (dep); rtc-client, agent (devDep for tests) | WebRTC data channels in Node; `node-datachannel/polyfill` |
| `ws` | `^8.18.0` | agent (dep) | Signaling client (already used by the service) |
| `tsx` | `^4.19.0` | agent | Run TS directly, same as the service |
| `vitest` | `^5.1.2` | root devDep | Tests |
| `supertest`, `@types/supertest` | `^7.3.2`, `^7.2.1` | session-service devDep | REST tests |
| `jose` | `^6.3.1` | session-service devDep only | Sign ID tokens for the in-process mock IdP in tests |
| `@peculiar/x509` | `3.1.0` (exact) | agent (dep) | Exception, added after review H1: the agent must fix its DTLS certificate before the offer arrives to commit to its fingerprint. This library builds the self-signed X.509 certificate with WebCrypto, so no ASN.1 is written by hand. Its runtime dependencies (`tsyringe`, `asn1js`, `pvtsutils`, `tslib`) come with it |
| `reflect-metadata` | `0.2.2` (exact) | agent (dep) | Required by `tsyringe` (a dependency of `@peculiar/x509`); imported once in `dtls.ts` |

No other runtime dependencies (apart from the two exact-pinned agent entries above). Rate limiting, the token store, sanitising and the audit chain are
small hand-written modules with tests. Do not add `helmet`, `express-rate-limit`, `systeminformation`
or `node-pty`.

---

## 2. Component map

Root: add `"agents/node-agent"` to `workspaces`; scripts `test` (`vitest run`), `dev:agent`,
`audit:verify`; `engines.node >=22.12`; CI uses Node 22 and runs `npm test`. Add `vitest.workspace`
config or a root `vitest.config.ts` with `projects` covering each package.

| Path | New/changed | Responsibility |
| --- | --- | --- |
| `packages/protocol/src/index.ts` | changed | Types from section 3 (replaces `Permissions` with `Capability[]`) |
| `packages/protocol/src/schemas.ts` | new | zod schemas mirroring every message type, `.strict()`, with size limits; `parseX()` helpers |
| `packages/protocol/src/limits.ts` | new | All numeric limits in one place (section 6.9) |
| `packages/protocol/src/sas.ts` | new | `computeSas(fpA, fpB)` and `extractFingerprint(sdp)` using `globalThis.crypto.subtle` (browser + Node) |
| `packages/protocol/src/sanitize.ts` | new | `sanitizeForDisplay`, `sanitizeForLog`, `redactCommand` |
| `packages/rtc-client` | new package `@t-assistance/rtc-client` | Technician side of the ctl protocol: `AgentClient` (sysinfo, shell, push/pull with SHA-256, chat, SAS). Takes an injected `RTCPeerConnection` constructor so it runs in the browser and, in tests, with `node-datachannel/polyfill` |
| `services/session-service/src/app.ts` | new | `createApp(deps)` returns `{ app, server, hub, close() }`; `index.ts` only wires config and listens. Export via `"exports": { "./app": "./src/app.ts" }` for tests |
| `.../src/config.ts` | changed | Parse and validate all env (section 4.6); production guards |
| `.../src/auth/oidc.ts` | changed | openid-client login/callback, group->role mapping |
| `.../src/auth/dev.ts` | new | Dev login (guarded) |
| `.../src/auth/tokens.ts` | new | `TokenStore` (console tokens, WS tickets, endpoint tokens), hashing, expiry, revocation |
| `.../src/auth/middleware.ts` | new | `requireUser`, `requireRole`, `requireSameOrigin`; sets `req.user` |
| `.../src/auth/roles.ts` | new | `ROLE_CAPABILITIES`, `ceilingFor()`, `canInvite()` etc. Pure, unit-tested |
| `.../src/directory.ts` | new | In-memory directory of users seen at sign-in (for invites) |
| `.../src/sessions/store.ts` | changed | Participants, invitations, codes by hash, consent per participant |
| `.../src/sessions/codes.ts` | new | 9-digit code generation, normalisation |
| `.../src/sessions/policy.ts` | new | `effectiveCaps(session, participantId)`, ceiling recomputation on transfer. Pure |
| `.../src/routes/auth.ts`, `routes/sessions.ts`, `routes/invitations.ts`, `routes/audit.ts` | new/changed | REST from section 4 |
| `.../src/signaling/hub.ts` | changed | WS auth, routing, gating, op authorisation, heartbeats |
| `.../src/ratelimit.ts` | new | Token-bucket and fixed-window limiter keyed by string |
| `.../src/audit/log.ts` | changed | `AuditLog` interface, `FileAuditLog` (hash chain), `MemoryAuditLog` (tests) |
| `.../src/audit/verify.ts` | new | CLI for `npm run audit:verify` |
| `.../src/turn.ts` | new | coturn REST credentials (`username = expiry:participantId`, HMAC-SHA1) |
| `agents/node-agent/` | new package `@t-assistance/agent` | The desktop agent, below |
| `agents/node-agent/src/main.ts` | new | CLI entry: load config, refuse root/admin, prompt for code, run |
| `.../src/config.ts` | new | `agent.config.json` next to the install or `TASSIST_SERVER_URL` (dev only); https/wss required unless dev+loopback |
| `.../src/session.ts` | new | Agent state machine: join, hello+proof, consent, participants, end |
| `.../src/policy.ts` | new | Local enforcement: `mayPerform(participantId, capability)`; pure |
| `.../src/peer.ts` | new | One `RTCPeerConnection` per participant (polyfill), ctl channel, file channels, SAS |
| `.../src/ops/shell.ts` | new | Command execution, timeouts, caps, kill tree |
| `.../src/ops/sysinfo.ts` | new | System information collection |
| `.../src/ops/files.ts` | new | Push receive, pull send, path safety, hashing |
| `.../src/ui/terminal.ts` | new | `EmployeeUi` terminal implementation (readline) |
| `.../src/ui/types.ts` | new | `EmployeeUi` interface; `ScriptedUi` for tests |
| `.../src/locallog.ts` | new | Local append-only log of every operation in the user's app-data dir |
| `apps/console/src/**` | changed | Sign-in, sessions, live session tools (Shell, System info, Files, Chat, Participants, SAS), invitations inbox, audit page |
| `apps/web-endpoint/src/main.ts` | changed | Join, consent (view, chat), screen share, banner with Stop |
| `agents/core/src/lib.rs` | unchanged in v1 | Add a TODO noting `Permissions` is superseded by `Capability` sets |

---

## 3. Protocol additions (`packages/protocol/src/index.ts`)

Replace the existing `Permissions`, `Role`, `SignalMessage`, `AuditEvent*` and
`DEFAULT_REQUESTED_PERMISSIONS` with the following. Keep `Platform` and `InputEvent`.

```ts
// ---------- identities, roles, capabilities ----------
export type UserRole = "technician" | "senior_technician" | "auditor";

/** What can happen in a session. "view" = screen view (web endpoint only in v1). */
export type Capability = "view" | "chat" | "sysinfo" | "shell" | "files_push" | "files_pull";
export const ALL_CAPABILITIES: readonly Capability[] =
  ["view", "chat", "sysinfo", "shell", "files_push", "files_pull"];
/** Capabilities that need the SAS confirmed before use (data-channel operations). */
export const SAS_GATED: readonly Capability[] = ["sysinfo", "shell", "files_push", "files_pull"];

export interface Technician {
  id: string;            // stable IdP subject, prefixed: "oidc:<sub>" or "dev:<name>"
  displayName: string;
  email?: string;
  department?: string;
  teams: string[];
  roles: UserRole[];
}

export type EndpointKind = "agent" | "web";
export interface EndpointInfo {
  kind: EndpointKind;
  platform: Platform | "linux";
  hostname?: string;     // agent only, self-reported
  osUser?: string;       // agent only, self-reported
  agentVersion?: string;
}

// ---------- sessions ----------
export type SessionStatus =
  | "waiting_for_endpoint" | "waiting_for_consent" | "connected"
  | "ended" | "declined" | "expired";

export type ParticipantState = "pending_employee" | "active" | "left" | "removed" | "rejected";

export interface Participant {
  id: string;                    // random UUID, per session
  technician: Technician;
  isOwner: boolean;
  ceiling: Capability[];         // server-computed maximum (section 5.1)
  consent: Capability[];         // what the employee granted to THIS participant
  state: ParticipantState;
  sasConfirmed: boolean;         // reported by the endpoint
  joinedAt: string;
  leftAt?: string;
}

export type EndReason = "owner" | "endpoint" | "timeout" | "expired" | "error" | "server_shutdown";

export interface Session {
  id: string;
  status: SessionStatus;
  ownerParticipantId: string;
  participants: Participant[];
  endpoint?: EndpointInfo;
  requested: Capability[];       // what the owner asked for at creation or later
  createdAt: string;
  expiresAt: string;             // code expiry while waiting_for_endpoint; then max duration
  endedAt?: string;
  endReason?: EndReason;
}

export type InvitationTarget = { kind: "user"; userId: string } | { kind: "team"; team: string };
export interface Invitation {
  id: string;
  sessionId: string;
  invitedBy: Technician;
  target: InvitationTarget;
  caps: Capability[];            // owner-chosen subset, clipped by the ceiling rules
  status: "pending" | "accepted" | "declined" | "revoked" | "expired";
  createdAt: string;
  expiresAt: string;             // createdAt + 15 min
}

/** What the employee sees about a technician; every field comes from the IdP, never from input. */
export interface VerifiedTechnician {
  displayName: string; email?: string; department?: string; teams: string[];
}

// ---------- errors ----------
export type ErrorCode =
  | "bad_request" | "unauthenticated" | "forbidden" | "not_found" | "conflict"
  | "rate_limited" | "expired" | "not_granted" | "not_authorized_by_server"
  | "sas_required" | "busy" | "too_large" | "timeout" | "unsafe_path" | "hash_mismatch"
  | "exists" | "declined_by_employee" | "session_ended" | "internal" | "not_implemented";
export interface ApiError { error: ErrorCode; message: string; retryAfterSeconds?: number }

// ---------- signaling WebSocket (/signal) ----------
export type ClientHello =
  | { type: "hello"; as: "technician"; sessionId: string; ticket: string }
  | { type: "hello"; as: "endpoint"; sessionId: string; token: string; proof: string };
        // proof = base64url ECDSA P-256 SHA-256 signature (IEEE P1363) over
        // UTF-8 "tassist-hello-v1\n" + sessionId + "\n" + nonce

export interface ConsentDecision {       // endpoint -> server
  type: "consent";
  participantId: string;
  granted: Capability[] | null;          // null = declined / rejected this participant
  askEachCommand?: boolean;              // employee chose per-command shell approval
}

export interface OpAuthorize {           // endpoint -> server, BEFORE executing anything
  type: "op_authorize";
  opId: string;                          // UUID chosen by the agent
  participantId: string;
  capability: Exclude<Capability, "view">;
  op: "sysinfo.get" | "shell.exec" | "file.push" | "file.pull" | "chat";
  summary: OpSummary;
}
export type OpSummary =
  | { op: "sysinfo.get" }
  | { op: "shell.exec"; shell: ShellKind; commandRedacted: string; commandSha256: string; commandLength: number }
  | { op: "file.push"; name: string; size: number; sha256: string }
  | { op: "file.pull"; path: string; size: number; sha256: string }
  | { op: "chat"; direction: "to_endpoint" | "to_technician"; length: number };

export interface OpResult {              // endpoint -> server, after completion
  type: "op_result";
  opId: string;
  outcome: "completed" | "failed" | "cancelled" | "timed_out" | "declined_by_employee";
  detail: {
    exitCode?: number | null; signal?: string | null; durationMs?: number;
    stdoutBytes?: number; stderrBytes?: number; truncated?: boolean;
    savedAs?: string; sha256?: string; bytes?: number; errorCode?: ErrorCode;
  };
}

export type ClientToServer =
  | ClientHello
  | { type: "offer"; to: "endpoint"; sdp: string }                     // technician only
  | { type: "answer"; to: string; sdp: string }                        // endpoint only, to = participantId
  | { type: "ice"; to: string; candidate: IceCandidateInit }           // to = participantId or "endpoint"
  | ConsentDecision
  | { type: "sas_result"; participantId: string; matched: boolean }    // endpoint only
  | OpAuthorize
  | OpResult
  | { type: "end" }                                                    // endpoint: employee ended
  | { type: "pong" };

export interface IceCandidateInit { candidate: string; sdpMid?: string | null; sdpMLineIndex?: number | null }

export type ServerToClient =
  | { type: "challenge"; nonce: string }                               // first message on every socket
  | { type: "welcome"; you: { participantId?: string; endpoint?: true }; session: Session }
  | { type: "session"; session: Session }                              // full snapshot after any change
  | { type: "participant_request"; participant: Participant; technician: VerifiedTechnician;
      requested: Capability[] }                                        // to endpoint: employee must approve
  | { type: "consent_request"; participantId: string; requested: Capability[] } // to endpoint
  | { type: "offer"; from: string; sdp: string }                       // to endpoint, from = participantId
  | { type: "answer"; from: "endpoint"; sdp: string }
  | { type: "ice"; from: string; candidate: IceCandidateInit }
  | { type: "op_authorized"; opId: string; ok: boolean; reason?: ErrorCode }
  | { type: "participant_gone"; participantId: string; reason: "left" | "removed" | "rejected" }
  | { type: "end"; reason: EndReason }
  | { type: "error"; code: ErrorCode; message: string }
  | { type: "ping" };

// ---------- data channels (console <-> endpoint), label "ctl", JSON text frames ----------
export type ShellKind = "cmd" | "powershell" | "sh" | "bash" | "zsh";

export type CtlRequest =                                             // technician -> agent
  | { t: "sysinfo.get"; id: string }
  | { t: "shell.exec"; id: string; shell: ShellKind; command: string; timeoutMs?: number }
  | { t: "shell.cancel"; id: string }
  | { t: "file.push.offer"; id: string; transferId: string; name: string; size: number; sha256: string }
  | { t: "file.pull.request"; id: string; path: string }
  | { t: "file.cancel"; transferId: string }
  | { t: "chat"; id: string; text: string };

export type CtlEvent =                                               // agent -> technician
  | { t: "hello"; agentVersion: string; platform: EndpointInfo["platform"]; shells: ShellKind[];
      effective: Capability[]; sasConfirmed: boolean; maxFileBytes: number }
  | { t: "caps"; effective: Capability[]; sasConfirmed: boolean }   // after any consent/SAS change
  | { t: "sysinfo.result"; id: string; info: SystemInfo }
  | { t: "shell.started"; id: string }
  | { t: "shell.output"; id: string; stream: "stdout" | "stderr"; data: string; seq: number }
  | { t: "shell.exit"; id: string; exitCode: number | null; signal: string | null;
      timedOut: boolean; truncated: boolean; durationMs: number }
  | { t: "file.push.ready"; id: string; transferId: string; chunkBytes: number }
  | { t: "file.push.done"; transferId: string; savedAs: string; sha256: string }
  | { t: "file.pull.offer"; id: string; transferId: string; name: string; size: number; sha256: string }
  | { t: "file.pull.done"; transferId: string }
  | { t: "chat"; id: string; text: string }                          // from the employee
  | { t: "error"; id?: string; transferId?: string; code: ErrorCode; message: string };
// File bytes travel on a separate reliable ordered channel labelled "file:<transferId>",
// binary frames of at most LIMITS.fileChunkBytes. Push: console creates it after file.push.ready.
// Pull: agent creates it after the employee approves and file.pull.offer is sent.

export interface SystemInfo {
  collectedAt: string;
  os: { platform: string; release: string; version: string; arch: string;
        name: string | null; build: string | null };
  host: { hostname: string; manufacturer: string | null; model: string | null; serialNumber: string | null };
  cpu: { model: string; logicalCores: number; speedMHz: number; loadAvg: [number, number, number] | null };
  memory: { totalBytes: number; freeBytes: number };
  disks: Array<{ mount: string; fsType: string | null; totalBytes: number; freeBytes: number }>;
  network: Array<{ name: string; mac: string | null;
    addresses: Array<{ family: "IPv4" | "IPv6"; address: string; cidr: string | null; internal: boolean }> }>;
  uptimeSeconds: number;
  currentUser: { username: string; homedir: string };
  loggedInUsers: string[] | null;     // null when it could not be collected
  agent: { version: string; nodeVersion: string };
  warnings: string[];                 // what could not be collected and why (no stack traces)
}

// ---------- audit ----------
export type AuditActor =
  | { kind: "technician"; userId: string; displayName: string; participantId?: string }
  | { kind: "endpoint"; endpointId: string; hostname?: string }
  | { kind: "auditor"; userId: string }
  | { kind: "system" }
  | { kind: "anonymous"; ip: string };

export type AuditEventType = /* exactly the names in section 7 */ string & { __brand?: "AuditEventType" };

export interface AuditEvent {
  type: AuditEventType;
  at: string;
  sessionId?: string;
  actor: AuditActor;
  source: "server" | "endpoint" | "console";   // who reported it
  outcome?: "success" | "denied" | "failure";
  detail?: Record<string, string | number | boolean | null | string[]>;
}
export interface AuditRecord { seq: number; prevHash: string; hash: string; event: AuditEvent }
```

Implementation note: make `AuditEventType` a real string-literal union of the names in section 7
(the brand above is shorthand for this document). Every type above has a zod schema in
`schemas.ts` with `.strict()` objects, string `max()` lengths from `limits.ts`, and integer/range
checks; receivers **MUST** parse with the schema and drop (and count) anything that fails.

---

## 4. REST and WebSocket API (session service)

Conventions: JSON only; errors are `ApiError`. All responses carry `Cache-Control: no-store`. All
state-changing technician routes require the console cookie **and** an `Origin` header in
`ALLOWED_ORIGINS` (CSRF defence in addition to `SameSite=Strict`). "user" = any signed-in user;
"tech" = role technician or senior_technician; "owner" = owner participant of that session.

### 4.1 Auth

| Method, path | Caller | Request | Response |
| --- | --- | --- | --- |
| `GET /auth/config` | anyone | - | `{ mode: "oidc" \| "dev", devUsers?: {id, displayName, roles}[] }` |
| `GET /auth/login` | anyone | `?returnTo=/path` (relative paths only) | 302 to IdP; sets `tassist_oidc` cookie (HttpOnly, 10 min) holding state, nonce, PKCE verifier, returnTo, sealed with AES-256-GCM using `SESSION_SECRET` |
| `GET /auth/callback` | IdP redirect | code, state | 302 to console; sets console cookie. Failure: 302 to `/?login_error=1`, audit `auth_login_failed` |
| `POST /auth/dev-login` | loopback only, dev mode only | `{ userId: "alice" }` | `200 { user: Technician }` + console cookie. 404 when not in dev mode |
| `POST /auth/logout` | user | - | 204, token revoked, cookie cleared |
| `GET /auth/me` | user | - | `{ user: Technician, capabilityCeiling: Capability[] }` |
| `POST /auth/ws-ticket` | user | `{ sessionId }` | `{ ticket, expiresAt }` single use, 30 s, bound to user + session |

Console cookie: name `__Host-tassist` (production) or `tassist` (dev over http); HttpOnly,
`SameSite=Strict`, `Secure` in production, `Path=/`. Value: 32 random bytes base64url. Server
stores SHA-256 of it with user, issuedAt, lastSeenAt. Absolute lifetime 8 h, idle timeout 30 min.

OIDC details: `client.discovery(new URL(OIDC_ISSUER_URL), OIDC_CLIENT_ID, OIDC_CLIENT_SECRET)` once
at startup (retry with backoff; `/auth/login` answers 503 until ready). `buildAuthorizationUrl`
with `scope=openid profile email` (+ `OIDC_EXTRA_SCOPES`), `code_challenge_method=S256`, `state`,
`nonce`. Callback: `authorizationCodeGrant(config, currentUrl, { pkceCodeVerifier, expectedState,
expectedNonce, idTokenExpected: true })`, then `tokens.claims()`. Groups from the claim named
`OIDC_GROUPS_CLAIM` (default `groups`); if absent, call `fetchUserInfo`. If `OIDC_REQUIRED_AMR` is
set (e.g. `mfa`), the `amr` claim must contain it, else reject. Roles from `OIDC_ROLE_MAP` (JSON
`{ "<group>": "<role>" }`); teams are groups starting with `OIDC_TEAM_PREFIX` (default
`tassist-team-`), prefix stripped. A user with no role is rejected (403 page, audited).

Dev login: enabled only when `AUTH_MODE=dev`. At startup, if `AUTH_MODE=dev` and
`NODE_ENV=production`, the process logs a fatal error and exits with code 1 before listening.
In dev mode it prints a multi-line `WARNING: DEV LOGIN ENABLED - NOT FOR PRODUCTION` banner to
stderr at startup and every 10 minutes, logs each dev login at warn level, audits
`auth_dev_login`, rejects non-loopback `req.socket.remoteAddress` (no `trust proxy` consideration),
and `/auth/config` returns `mode: "dev"` so the console shows a red banner. Fixed dev users:
`alice` (technician, team helpdesk), `bob` (senior_technician, team helpdesk), `carol`
(senior_technician, team infra), `dave` (auditor), `erin` (technician, team infra).

### 4.2 Sessions

| Method, path | Caller | Request | Response |
| --- | --- | --- | --- |
| `POST /sessions` | tech | `{ requested: Capability[] }` (must be subset of caller ceiling, else 403) | `201 { session: Session, code: "123456789" }` (code shown only here) |
| `GET /sessions` | user | `?state=active\|recent` | `{ sessions: Session[] }` where caller is/was a participant |
| `GET /sessions/:id` | participant (any state), auditor | - | `{ session }` |
| `POST /sessions/join` | public, rate limited | `{ code, endpoint: EndpointInfo, deviceKey: JsonWebKey }` (EC P-256 public JWK) | `200 { sessionId, endpointToken, technician: VerifiedTechnician, requested, signalUrl }`. Wrong/expired/used code: `404 { error: "not_found" }` (identical for all three) |
| `POST /sessions/:id/consent-requests` | active participant | `{ add: Capability[] }` within own ceiling | `202`; endpoint gets `consent_request` |
| `POST /sessions/:id/leave` | active non-owner participant | - | 204 |
| `POST /sessions/:id/end` | owner | - | 204, session ended for all |
| `GET /sessions/:id/ice-servers` | active participant; endpoint (Bearer endpoint token) | - | `{ iceServers: RTCIceServer[], expiresAt }` TURN creds TTL 10 min |
| `DELETE /sessions/:id/participants/:pid` | owner (not self) | - | 204; `participant_gone` to all, socket closed, endpoint closes that peer |
| `POST /sessions/:id/transfer` | owner | `{ toParticipantId }` target active and a tech | `200 { session }`; ceilings recomputed (5.1) |

### 4.3 Invitations and directory

| Method, path | Caller | Request | Response |
| --- | --- | --- | --- |
| `GET /directory/technicians` | tech | `?q=` (min 2 chars) | `{ users: {id, displayName, email?, teams}[], teams: string[] }` users seen since start with a tech role; max 20 |
| `POST /sessions/:id/invitations` | owner | `{ target: InvitationTarget, caps: Capability[] }` | `201 { invitation }`; caps clipped to owner ceiling; 409 at limit |
| `DELETE /sessions/:id/invitations/:invId` | owner | - | 204 (revoked) |
| `GET /invitations` | tech | - | `{ invitations: Invitation[] }` pending for me or my teams |
| `POST /invitations/:id/accept` | tech target (user, or member of team) | - | `200 { session, participantId }` participant in `pending_employee`; endpoint gets `participant_request`. Team invitation is consumed by the first acceptor |
| `POST /invitations/:id/decline` | tech target | - | 204 |

### 4.4 Audit

| Method, path | Caller | Request | Response |
| --- | --- | --- | --- |
| `GET /audit` | auditor | `?sessionId&userId&type&from&to&limit<=500&afterSeq` | `{ records: AuditRecord[], nextAfterSeq? }`; the query itself is audited (`audit_read`) |
| `GET /audit/verify` | auditor | - | `{ ok: boolean, records: number, firstBadSeq?: number }` |

### 4.5 WebSocket `/signal`

1. Upgrade: if an `Origin` header is present it **MUST** be in `ALLOWED_ORIGINS` (console and web
   endpoint origins); no `Origin` is allowed only for endpoint hellos (the Node agent). `maxPayload`
   64 KiB. Server immediately sends `challenge { nonce }` (32 random bytes, base64url).
2. Client must send `hello` within 10 s or the socket is closed (4401).
   - technician: ticket valid, unused, bound to this user and `sessionId`; user is an active or
     `pending_employee` participant; else close 4403.
   - endpoint: token valid for `sessionId`; `proof` verifies with the device key registered at join
     (`crypto.verify("sha256", data, { key: createPublicKey({ key: jwk, format: "jwk" }),
     dsaEncoding: "ieee-p1363" }, proof)`); at most one endpoint socket per session (a second hello
     closes the new socket with 4409, never the old one).
3. Server replies `welcome`. Then routing rules:
   - `offer` only from an **active** participant whose `consent` is non-empty, after the endpoint's
     consent for that participant; relayed to the endpoint as `offer { from }`.
   - `answer`/`ice` relayed only between that participant and the endpoint; `to` must name an active
     participant. ICE candidates per peer pair capped (50); SDP max 16 KiB.
   - `consent`, `sas_result`, `op_authorize`, `op_result`, `end` accepted only from the endpoint.
   - `op_authorize`: server checks session `connected`, participant `active`, `capability` in the
     participant's **ceiling** and in its server-recorded **consent**, `sasConfirmed` for SAS-gated
     capabilities, per-participant op rate limit; appends the audit record (`*_authorized` or
     `*_denied`), and only after the append succeeds replies `op_authorized { ok }`. If the audit
     append fails, reply `ok: false, reason: "internal"`.
   - Any unknown/invalid message: `error { code: "bad_request" }`, counted; 10 invalid messages
     close the socket (4400).
4. Heartbeat: `ping` every 15 s; two missed `pong`s close the socket. Per-socket limit 50 msgs/s
   (burst 100) except `ice`.
5. Endpoint socket closed for more than 30 s, or `end` from endpoint: session ends (`endpoint`).
   Technician socket closed: that participant is marked disconnected; the endpoint keeps its peer
   until the participant leaves, is removed, or the session ends.

Close codes: 4400 bad messages, 4401 no hello, 4403 forbidden, 4409 duplicate endpoint, 4410
session ended, 4429 rate limited.

### 4.6 Configuration (env, validated at startup)

`NODE_ENV`, `PORT`, `PUBLIC_URL`, `ALLOWED_ORIGINS` (comma list), `AUTH_MODE` (`oidc` default |
`dev`), `OIDC_ISSUER_URL`, `OIDC_CLIENT_ID`, `OIDC_CLIENT_SECRET`, `OIDC_REDIRECT_URI`,
`OIDC_GROUPS_CLAIM`, `OIDC_ROLE_MAP`, `OIDC_TEAM_PREFIX`, `OIDC_REQUIRED_AMR`, `OIDC_EXTRA_SCOPES`,
`SESSION_SECRET` (>= 32 bytes; production refuses `change-me` or short values),
`SESSION_CODE_TTL_SECONDS` (default 600, max 900), `SESSION_MAX_HOURS` (default 8),
`AUDIT_LOG_PATH` (default `./data/audit.jsonl`), `TURN_URLS`, `TURN_SHARED_SECRET`,
`TRUST_PROXY` (default off; when set, `app.set("trust proxy", <hop count>)` for client IPs).
Production also requires `PUBLIC_URL` to be https. Update `.env.example` accordingly.

### 4.7 Agent configuration

`agent.config.json` (installed by IT next to the agent, not writable by the user in production
deployments): `{ "serverUrl": "https://support.example.internal", "requireSas": true,
"maxFileBytes": 104857600, "downloadDir": null }`. `TASSIST_SERVER_URL` env overrides only when
`NODE_ENV !== "production"`. `http:`/`ws:` allowed only for `localhost`/`127.0.0.1`/`::1` hosts in
non-production. The agent connects only to `serverUrl` and never listens on a port.

---

## 5. Permissions

### 5.1 Role ceilings and effective capabilities

```
ROLE_CAPABILITIES = {
  technician:        [view, chat],
  senior_technician: [view, chat, sysinfo, shell, files_push, files_pull],
  auditor:           [],
}
roleCaps(user)          = union of ROLE_CAPABILITIES over user.roles
ceiling(owner)          = roleCaps(owner)
ceiling(guest)          = roleCaps(guest) ∩ roleCaps(currentOwner) ∩ invitation.caps
endpointCaps(web)       = [view, chat];  endpointCaps(agent) = [chat, sysinfo, shell, files_push, files_pull]
effective(participant)  = ceiling ∩ consent ∩ endpointCaps
                          minus SAS_GATED unless sasConfirmed (agent enforces; server checks too)
```

On ownership transfer, every ceiling is recomputed against the new owner. A ceiling may rise for
the new owner, but **consent never rises without a new employee prompt**: `consent` is only ever
set by the endpoint. If a recomputed ceiling falls below current consent, consent is clipped and
the endpoint is told in the next `session` snapshot (the agent clips locally too).

### 5.2 Permission matrix (server-enforced; the console only mirrors it)

| Action | technician | senior_technician | auditor | Extra condition |
| --- | --- | --- | --- | --- |
| Sign in to console | yes | yes | yes | role mapped |
| Create session | yes | yes | no | max 5 active sessions per user |
| Request capabilities | view, chat | all | - | subset of own ceiling |
| View screen (web endpoint) | yes | yes | no | effective cap |
| Chat | yes | yes | no | effective cap |
| Read system information | no | yes | no | effective cap + SAS |
| Run shell commands | no | yes | no | effective cap + SAS |
| Send file to PC | no | yes | no | effective cap + SAS |
| Receive file from PC | no | yes | no | effective cap + SAS + per-file employee approval |
| Invite user or team | owner only | owner only | no | max 3 pending, participants max 4 |
| Receive / accept invitation | yes | yes | no | target matches; employee approves |
| Remove participant | owner only | owner only | no | not self |
| Transfer ownership | owner only | owner only | no | target active tech participant |
| End session | owner only | owner only | no | anyone may `leave`; employee may always end |
| Request more consent | yes (within ceiling) | yes | no | active participant |
| Read audit log | no | no | yes | queries are audited |
| Look up directory | yes | yes | no | |

### 5.3 Consent matrix (employee side, enforced by the agent and recorded by the server)

| Capability | Prompt text (agent / web endpoint) | Granularity | Revocable mid-session | Extra per-use confirmation |
| --- | --- | --- | --- | --- |
| view (web) | "Show your screen to <name>" + browser picker | per participant | yes (Stop) | browser picker |
| chat | "Chat with <name>" | per participant | yes | no |
| sysinfo | "Let <name> read this PC's system information (hardware, OS, disks, network, users)" | per participant | yes | no |
| shell | "Let <name> run commands **as you**. They can run any program and read or change any of your files." + option "Ask me before each command" | per participant | yes, kills running commands | only if "ask each" chosen |
| files_push | "Let <name> send files to Downloads/T-Assistance" | per participant | yes, aborts transfers, deletes partials | no (notice shown per file) |
| files_pull | "Let <name> ask for files from this PC (you approve each file)" | per participant | yes, aborts transfers | **yes, every file** |

Every new participant (owner included) requires an employee decision showing the verified name,
email, department and teams, and the list of capabilities; the employee can untick any of them.
SAS confirmation per participant is required before any SAS-gated capability works.

---

## 6. Security requirements (checklist)

### 6.1 Authentication and tokens
1. OIDC uses `openid-client` 6.x with PKCE S256, `state` and `nonce`; no hand-written JWT parsing
   or signature verification anywhere in the repo.
2. Users without a mapped role are rejected and audited; `OIDC_REQUIRED_AMR` enforced when set.
3. `AUTH_MODE=dev` with `NODE_ENV=production` exits with code 1 before listening (tested).
4. Dev login: loopback only, warn banner at startup and every 10 minutes, every use audited, console
   shows a red banner; routes are not mounted at all outside dev mode (404).
5. All tokens are 32 random bytes from `crypto.randomBytes`, stored only as SHA-256 hashes, compared
   by hash lookup; never logged; never put in URLs.
6. Console cookie: HttpOnly, SameSite=Strict, Secure + `__Host-` in production; 8 h absolute,
   30 min idle; logout revokes server-side.
7. State-changing routes require an allowed `Origin`; GET routes have no side effects.
8. WS tickets: single use, 30 s, bound to user and session.
9. Endpoint tokens: bound to session id and device public key; every hello needs a fresh signed
   challenge; revoked when the session ends; lifetime ends at session end or 8 h.
10. Production refuses to start with a missing/short/`change-me` `SESSION_SECRET` or `TURN_SHARED_SECRET`, or a non-https `PUBLIC_URL`.

### 6.2 Join codes
11. Codes are 9 digits from `crypto.randomInt`, displayed `123 456 789`, normalised by stripping
    spaces/dashes, unique among live codes (~30 bits).
12. Code expires after `SESSION_CODE_TTL_SECONDS` (default 10 min), redeemable exactly once, and is
    invalidated when the session ends; stored as SHA-256 hash.
13. `/sessions/join` limits: 10 failures per IP per 15 min (then 429 with `retryAfterSeconds`),
    200 failures globally per minute (then all joins 429 for 60 s and `join_bruteforce_suspected`
    audited). Responses for wrong, expired and used codes are identical in body and timing
    class.
14. The join response gives the employee only verified technician identity from the IdP.

### 6.3 Authorisation and sessions
15. Every REST route and WS message type checks role and participant state server-side; tests
    exist for each denial in the matrix (5.2).
16. Session creation and consent requests cannot exceed the caller's ceiling; invitation caps are
    clipped; ceilings are recomputed on transfer and on removal.
17. Signaling is relayed only between an active, employee-approved participant and the endpoint;
    nothing is relayed before consent.
18. `op_authorize` is checked against ceiling, recorded consent, SAS state, session state and rate
    limits, and answered only after the audit append succeeds.
19. Ending a session (any path) revokes tokens, closes all sockets with 4410, rejects pending
    invitations and is audited once.
20. Max session duration `SESSION_MAX_HOURS`; idle (no op, no chat) 60 min -> ended `timeout`.

### 6.4 Agent defence in depth
21. The agent refuses to start as root (`process.getuid() === 0`) or elevated on Windows (output of
    `%SystemRoot%\System32\whoami.exe /groups` contains `S-1-16-12288` or `S-1-16-16384`).
22. The agent executes an operation only if **all** hold: local consent for that participant
    includes the capability; the server-sent ceiling includes it; SAS confirmed (if gated and
    `requireSas`); signaling socket connected; `op_authorized { ok: true }` received within 5 s.
    Otherwise it replies `error` (`not_granted`, `sas_required`, `not_authorized_by_server`) and
    does nothing. Server-claimed consent is never trusted; only the employee's local decision is.
23. Revocation is local-first: the agent applies it immediately (kills commands, aborts transfers,
    deletes partial files), then informs the server.
24. Peer binding: the agent records the DTLS fingerprint from each participant's offer SDP and
    accepts ctl requests only on the data channels of that participant's peer connection.
25. SAS = `computeSas(localFp, remoteFp)`: SHA-256 over `"tassist-sas-v1\n"` + the two
    `sha-256` fingerprints (upper-case hex with colons) sorted and joined by `\n`; first 4 bytes as
    big-endian uint32 mod 1 000 000, zero-padded, shown `482 913`. Mismatch: close that peer,
    report `sas_result { matched: false }`, show a warning to the employee.
26. Signaling socket lost for 30 s: agent ends the session locally (kills commands, closes peers).
27. Employee can end at any time: Ctrl+C, typing `end`, or closing the window; all three kill
    child processes and close peers. A status banner (technicians, effective capabilities, "type
    `end` to stop, `revoke <cap>` to revoke") is reprinted after every event and every 30 s.
28. Every operation and every technician-supplied string (name, chat, file name, command) is shown
    to the employee through `sanitizeForDisplay` (strip C0/C1 controls except `\n`, ESC sequences,
    bidi overrides U+202A-202E and U+2066-2069; cap length).
29. The agent keeps a local append-only log in the user's app-data folder
    (`%LOCALAPPDATA%\T-Assistance\logs`, `~/Library/Logs/T-Assistance`, `~/.local/state/t-assistance`)
    with the same fields as the server audit.

### 6.5 Shell
30. Shell binaries are absolute and fixed: Windows `%SystemRoot%\System32\cmd.exe` (`/d /s /c`,
    `windowsVerbatimArguments: true`, command prefixed `chcp 65001>nul & `) and
    `%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe` (`-NoLogo -NoProfile
    -NonInteractive -Command`, prefixed `[Console]::OutputEncoding=[Text.Encoding]::UTF8;`);
    posix `/bin/sh -c`, `/bin/bash -c`, `/bin/zsh -c` (only those that exist). No `PATH` lookup,
    no `shell: true`, one `spawn` with an argument array.
31. Runs as the agent's user; `cwd` = home dir; `stdin` ignored; env = agent env minus `TASSIST_*`
    and `NODE_OPTIONS`.
32. Timeout default 60 s, max 300 s; on timeout or cancel: posix `process.kill(-pid, "SIGTERM")`
    (spawned `detached: true`), SIGKILL after 5 s; Windows `%SystemRoot%\System32\taskkill.exe
    /PID <pid> /T /F`.
33. Output cap 1 MiB per command (stdout + stderr combined); beyond it output is drained and
    dropped and `truncated: true`; output streamed in messages of at most 16 KiB, decoded as UTF-8
    with replacement.
34. Concurrency: 1 running command per participant, 2 per agent; 30 commands per minute per
    participant; command length max 8 KiB; else `busy` / `rate_limited` / `too_large`.
35. Commands are data, never interpolated into anything except the single argument passed to the
    fixed shell.

### 6.6 Files
36. Max file size `maxFileBytes` (default 100 MiB, hard max 1 GiB); declared size enforced while
    receiving (more bytes than declared -> abort `too_large`).
37. Chunks of 16 KiB on a dedicated `file:<transferId>` channel; sender pauses while
    `bufferedAmount > 1 MiB` and resumes on `bufferedamountlow` (threshold 256 KiB).
38. SHA-256: push - console hashes with WebCrypto before offering, agent hashes while writing,
    mismatch deletes the file (`hash_mismatch`); pull - agent hashes before offering, console
    verifies after receiving and discards on mismatch.
39. Push destination is only `~/Downloads/T-Assistance` (created with mode 0700 if missing). The
    agent `lstat`s each path component from home down and refuses if any is a symlink/junction or
    if `realpath(dest)` is not inside `realpath(home)`.
40. File name validation: NFC-normalise; reject empty, `.`/`..`, any `/`, `\`, `:`, NUL, control
    chars, leading/trailing space or trailing dot, Windows reserved names (`CON PRN AUX NUL COM1-9
    LPT1-9`, with any extension), length > 200 UTF-8 bytes. Rejected names fail with `unsafe_path`
    (no silent rewriting except the collision suffix).
41. Writes go to `<dest>/.partial/<transferId>.part` opened with flag `wx`; on success the final name
    is claimed with `fs.link(part, final)` (fails on `EEXIST`, so never overwrites), trying `name
    (1).ext` ... `name (99).ext`, then the part is unlinked. Never overwrite existing files in v1.
42. Windows: after saving, write `final:Zone.Identifier` with `[ZoneTransfer]\r\nZoneId=3`
    (best effort) so SmartScreen treats it as downloaded. The agent never opens or executes
    received files.
43. Pull: path resolved with `realpath`; must be a regular file (not directory, device, FIFO,
    socket), readable, within size cap, and not inside the agent's own config or log directory.
    The employee approves each file seeing the full resolved path and size; decline ->
    `declined_by_employee`.
44. Max 2 concurrent transfers per agent, 1 per participant per direction; partial files deleted on
    any failure, cancel, revoke or session end.

### 6.7 Transport
45. Console always creates the offer; data channels are reliable and ordered; ctl JSON messages
    max 64 KiB, parsed with zod; unknown `t` -> `error bad_request`.
46. Production `iceServers` come only from `/ice-servers` (TURN REST creds, 10-minute TTL,
    username `expiry:participantId`); `turns:` on 443 must be configured for corporate networks.

### 6.8 Audit and logging
47. Every event in section 7 is written; `FileAuditLog` appends `{ seq, prevHash, hash, event }`
    with `hash = sha256(prevHash + "\n" + canonicalJSON(event))` (keys sorted), genesis
    `prevHash = "0".repeat(64)`, `fs.appendFile` + `fdatasync`, serialised through a promise queue.
48. Commands are logged as `commandRedacted` (see 7.2) plus `commandSha256` and length; command
    output and chat text are never logged (byte counts only). File events log name, size, SHA-256,
    direction, saved name or source path.
49. All free-text audit fields pass `sanitizeForLog` (control chars and bidi escaped as `\u....`,
    max length), and log lines are always `JSON.stringify` output, never string concatenation.
50. The console renders audit and chat text as text (React escaping); no `dangerouslySetInnerHTML`.

### 6.9 Resource limits (all in `packages/protocol/src/limits.ts`)
51. Express JSON body 64 KiB; WS `maxPayload` 64 KiB; SDP 16 KiB; 50 ICE candidates per pair;
    chat 2 000 chars; display names 200 chars; paths 4 096 chars.
52. 500 live sessions per server; 5 active per technician; 4 participants per session; 3
    pending invitations per session; WS 50 msg/s per socket; 20 `op_authorize` per 10 s per
    participant; sysinfo 1 per 5 s per participant.
53. Every in-memory map has an expiry sweep (every 60 s) and a size bound; exceeding a bound
    returns `busy`/429, never unbounded growth.

### 6.10 Threats addressed

| Threat | Mitigations (requirement numbers) |
| --- | --- |
| Fake technician / social engineering | Only IdP-authenticated techs can create codes (1-2); employee sees IdP-verified name/email/dept, never free text (14); agent warning "IT will never ask you to install other remote tools; only continue if you contacted IT or expected this call"; per-capability consent with plain-language risk (5.3); everything audited |
| Stolen session code | 30-bit codes, 10-min expiry, single use, rate limits (11-13); device-bound endpoint token (9); console shows endpoint hostname/user; SAS check before data ops (25) |
| Malicious invitee | Only owner invites; ceiling ≤ owner role ∩ invite caps (5.1, 16); employee approves each participant and caps; owner can remove; employee sees all participants and can revoke per participant; per-file pull approval (43) |
| Compromised session service | Cannot exceed local employee consent (22); cannot MITM data channels undetected (25); never sees command text/file bytes on the wire, only redacted summaries; agent local log (29); v1.1: Postgres + SIEM forwarding |
| Path traversal | Fixed destination, symlink checks, name validation, `wx` + `link` (39-41); pull realpath + type checks (43) |
| Command injection into audit/log/terminal | Redaction + `sanitizeForLog`, JSON-only log lines (48-49); `sanitizeForDisplay` on the employee terminal (28); React escaping (50); fixed shells with argument arrays (30, 35) |
| Resource exhaustion | Limits 33-34, 36-37, 44, 51-53; heartbeats; rate limits (13) |
| Stolen console cookie / CSRF / WS hijack | 6-8, Origin checks on WS upgrade (4.5) |

---

## 7. Audit events

All events carry `at`, `actor`, `source`, `sessionId` where applicable, and `outcome`. Detail
fields are listed; "sanitized" means passed through `sanitizeForLog`.

### 7.1 Event list

| Type | Source | Detail |
| --- | --- | --- |
| `auth_login_succeeded` | server | userId, roles, teams, amr |
| `auth_login_failed` | server | reason (`no_role`, `amr_missing`, `oidc_error`), ip |
| `auth_dev_login` | server | userId, ip (outcome success) |
| `auth_logout` | server | userId |
| `session_created` | server | requested caps |
| `join_code_failed` | server | ip, reason (not stored: the code) |
| `join_rate_limited` / `join_bruteforce_suspected` | server | ip / failure count |
| `endpoint_joined` | server | kind, platform, hostname, osUser, agentVersion, deviceKeyThumbprint |
| `ws_auth_failed` | server | as, reason, ip |
| `participant_approval_requested` | server | participantId, userId, requested |
| `consent_granted` / `consent_declined` | server (from endpoint) | participantId, granted, askEachCommand |
| `consent_requested` | server | participantId, add |
| `consent_changed` | server (from endpoint) | participantId, before, after, by (`employee` \| `ceiling_clip`) |
| `sas_confirmed` / `sas_mismatch` | server (from endpoint) | participantId |
| `participant_invited` | server | invitationId, target, caps |
| `invitation_accepted` / `invitation_declined` / `invitation_revoked` / `invitation_expired` | server | invitationId, userId |
| `participant_joined` | server | participantId, userId, ceiling, consent |
| `participant_left` / `participant_removed` | server | participantId, by |
| `ownership_transferred` | server | fromParticipantId, toParticipantId, newCeilings |
| `sysinfo_read_authorized` / `sysinfo_read_denied` | server | opId, participantId, reason |
| `shell_command_authorized` / `shell_command_denied` | server | opId, participantId, shell, commandRedacted, commandSha256, commandLength, reason |
| `shell_command_finished` | endpoint | opId, outcome, exitCode, signal, durationMs, stdoutBytes, stderrBytes, truncated |
| `file_push_authorized` / `file_push_denied` | server | opId, name, size, sha256 |
| `file_push_finished` | endpoint | opId, outcome, savedAs, sha256, bytes |
| `file_pull_authorized` / `file_pull_denied` | server | opId, path, size, sha256 |
| `file_pull_finished` | endpoint | opId, outcome (`completed`, `declined_by_employee`, ...), bytes |
| `chat_message` | server (from `op_authorize`) | direction, length (no text) |
| `session_ended` | server | reason, durationSeconds, participants |
| `session_expired` | server | - |
| `audit_read` | server | auditor userId, query |
| `server_started` | server | authMode, version (in dev mode also `devLoginEnabled: true`) |

Note that file pull authorisation happens after employee approval, so `file_pull_authorized`
includes the approved path; a declined pull is recorded as `file_pull_finished` with
`declined_by_employee` (agent sends `op_authorize` then `op_result`; see milestone M8).

### 7.2 Command redaction (privacy decision)

Full command text is logged because a remote shell is remote code execution and accountability
outweighs privacy here; employees are told so in the consent prompt. To avoid storing secrets,
`redactCommand` replaces values matching (case-insensitive) `(password|passwd|pwd|secret|token|apikey|api_key|key)\s*[=:]\s*\S+`,
`-(p|password|pass)\s+\S+`, `ConvertTo-SecureString\s+.*-AsPlainText`, `Authorization:\s*\S+(\s+\S+)?`
and URLs with `user:pass@` with `[REDACTED]`, then truncates to 2 000 chars. `commandSha256` of the
unredacted text lets an investigator confirm a claimed command without the log holding secrets.

---

## 8. Build order

Rules: each milestone ends with `npm run typecheck` and `npm test` green from a clean `npm ci`.
Tests use only in-process servers, temp directories (`fs.mkdtemp`) and loopback. Do not start the
next milestone with failing tests. Do not commit secrets; use `.env.example`.

**M0. Tooling.** Root `vitest` 5 with projects per package; root `npm test`; `engines.node >=22.12`;
CI on Node 22 runs typecheck, test, build; add `agents/node-agent` and `packages/rtc-client` to
workspaces (empty `src/index.ts`).
Accept: `npm test` runs one smoke test per package and passes; CI file updated.

**M1. Protocol.** Types (section 3), `limits.ts`, zod `schemas.ts`, `sanitize.ts`, `sas.ts`.
Accept (unit): every message type has a valid sample that parses and an invalid sample (extra
field, oversize string, wrong enum) that fails; `sanitizeForDisplay` strips `\x1b[31m`, `\r`,
U+202E; `sanitizeForLog` escapes them; `redactCommand` cases from 7.2 including no-op on a plain
`ipconfig /all`; `computeSas` is symmetric (`sas(a,b) === sas(b,a)`), 6 digits, stable test
vector; `extractFingerprint` reads `a=fingerprint:sha-256 ...` from a sample SDP.

**M2. Service foundations.** `createApp(deps)`, config validation, `FileAuditLog` + `MemoryAuditLog`
+ `audit:verify`, `ratelimit.ts`, `TokenStore`, `roles.ts`, `policy.ts`.
Accept (unit): config throws for `AUTH_MODE=dev` + `NODE_ENV=production`, short `SESSION_SECRET`
in production, http `PUBLIC_URL` in production; audit chain verifies, and editing any byte of a
middle line makes verify report that `seq`; concurrent appends keep order; token store: expiry,
single-use tickets, revoke, only hashes stored (inspect internal map); rate limiter windows;
`ceiling()`/`effective()` table tests for every row of 5.1 including transfer recompute.

**M3. Auth.** OIDC routes, dev login, middleware, `/auth/me`, `/auth/ws-ticket`, directory.
Accept (integration, supertest): an in-process mock IdP (express on port 0 serving discovery,
JWKS from `jose.generateKeyPair("ES256")`, `/authorize` redirecting with a code, `/token` returning
an ID token signed with `jose.SignJWT`) completes login and `/auth/me` returns mapped roles/teams;
login fails for wrong nonce, wrong audience, expired token, missing role, missing required amr;
dev login works from loopback and returns 404 when `AUTH_MODE=oidc`; startup with dev mode in
production exits non-zero (spawn `tsx src/index.ts` with env, assert exit code 1 and stderr);
POST without allowed `Origin` -> 403; logout revokes cookie; idle timeout (fake timers).

**M4. Sessions, join, consent, hub core.** Create, list, get, join with codes and device keys, WS
challenge/hello/proof, welcome, owner `participant_request` + endpoint consent, end (owner and
endpoint), expiry sweep, ICE servers.
Accept (integration, `ws` clients + WebCrypto keys): full happy path to `connected`; a technician
role cannot request `shell` (403); a code works once; expired code 404; 11th failure from one IP
-> 429; global breaker trips; hello with wrong proof, reused ticket, ticket for another session,
or wrong user -> close 4401/4403; second endpoint socket -> 4409; consent `null` -> `declined`;
end revokes tokens and closes all sockets 4410; audit contains the expected sequence of types.

**M5. Sharing.** Invitations (user and team), accept/decline/revoke/expire, employee approval of
guests, remove, leave, transfer with ceiling recompute and consent clipping, consent requests.
Accept (integration): senior owner invites technician with `[shell]` -> guest ceiling excludes
shell; technician owner invites senior -> ceiling view/chat; non-owner cannot invite, remove,
transfer or end (403 each); team invite accepted by first member only; auditor cannot accept;
guest is `pending_employee` until endpoint consent, gets no relayed signaling before that;
removed guest's socket closes and endpoint gets `participant_gone`; after transfer, old owner's
ceiling is recomputed and clipped consent is audited; 5th participant -> 409.

**M6. Relay and authorise-and-audit.** `offer`/`answer`/`ice` routing rules, limits, `op_authorize`
/ `op_result`, `sas_result`, heartbeats, per-socket rate limits.
Accept (integration): offer from unapproved participant is not relayed; offer from approved is
relayed with correct `from`; `ice` to a non-participant is rejected; `op_authorize` for `shell` is
denied when ceiling lacks it, when consent lacks it, when SAS not confirmed, when participant
removed, when rate exceeded; allowed case produces the audit record **before** the
`op_authorized` message (assert order with a `MemoryAuditLog` that records timestamps); audit
append failure yields `ok:false`; 11 invalid messages close 4400; missed pongs close the socket.

**M7. Agent core (no network).** `config.ts`, root/admin refusal, `policy.ts`, `ops/shell.ts`,
`ops/sysinfo.ts`, `ops/files.ts`, `locallog.ts`, `EmployeeUi` + `ScriptedUi`.
Accept (unit, real processes and temp dirs): policy table: denies without consent, without
ceiling, without SAS, after revoke; shell runs `echo hello` with the platform default shell and
returns exit 0 and output; non-zero exit propagates; timeout kills a `sleep 30` child and its
grandchild (assert grandchild pid gone); output over 1 MiB is truncated; third concurrent command
-> `busy`; env lacks `TASSIST_TEST_SECRET`; sysinfo returns a schema-valid `SystemInfo` on the CI OS;
files: names `../x`, `a/b`, `CON.txt`, `x.`, `‮exe.txt`, 201-byte names rejected; push writes
into a temp "home", never overwrites (`a.txt` -> `a (1).txt`), hash mismatch deletes, oversize
aborts, symlinked `Downloads` refused; pull refuses directories, FIFOs (posix), agent's own log dir
and oversize files; config refuses `http://` non-loopback and env override in production.

**M8. Agent networking and rtc-client, end to end.** `session.ts`, `peer.ts`, terminal UI,
`@t-assistance/rtc-client` `AgentClient`; console offers, agent answers; ctl protocol; SAS;
authorise-and-audit before every op; local-first revoke; 30 s signaling loss ends session.
Accept (integration in `agents/node-agent/test/e2e.test.ts`, service via `createApp` on port 0,
agent with `ScriptedUi`, technician side = `AgentClient` with `node-datachannel/polyfill`):
(a) join + consent + SAS -> `sysinfo.get` returns valid info and audit has
`sysinfo_read_authorized`; (b) `shell.exec` `echo hi` streams output and exit 0, audit has
authorized + finished with redacted text; (c) push 3 MiB random file -> saved under temp home
`Downloads/T-Assistance` with matching SHA-256 and audit records; (d) pull approved by ScriptedUi ->
bytes and hash match; pull declined -> `declined_by_employee`; (e) employee revokes `shell` while
`sleep 30` runs -> child killed, next exec gets `not_granted` even though the server ceiling allows
it; (f) server says ok but local consent lacks `files_push` -> refused; (g) local consent allows
but server ceiling lacks it (technician role guest) -> `not_authorized_by_server`; (h) SAS
unconfirmed -> `sas_required`; SAS mismatch closes that peer; (i) employee `end` -> all sockets
closed, session `ended` with reason `endpoint`; (j) stopping the service -> agent ends within
31 s (fake timers allowed); (k) chat text with ANSI escapes reaches ScriptedUi sanitized.

**M9. Console.** Sign-in page (OIDC button or dev user picker with red banner), sessions list and
"New session" (capability checkboxes limited by `/auth/me`), code display, live session page with
panels: Participants (invite user/team, remove, transfer, pending approvals), Endpoint info, SAS
display, Shell (shell picker, command input, streaming output rendered as text, cancel, history),
System information (grouped tables, refresh), Files (send with progress and hash, request path,
download received file via Blob URL after hash check), Chat; Invitations inbox; Audit page for
auditors (filters, verify button). UI hides what the server would deny but relies on server errors.
Accept (unit, vitest in `apps/console` without DOM): pure helpers tested (capability labels,
byte formatting, sysinfo grouping, file chunking against `AgentClient`); `npm run build` succeeds;
grep test asserts no `dangerouslySetInnerHTML` in `apps/console/src`.

**M10. Web endpoint.** Join with code (P-256 non-extractable WebCrypto key), show verified
technician, approve view/chat per participant, `getDisplayMedia` only after approval, answer the
console offer (`replaceTrack` + `sendonly`), SAS display, full-width fixed banner "Your screen is
shared with <names>" with Stop, stop all tracks on end.
Accept (unit): consent model and banner text helpers; join request builder; `npm run build`
succeeds. Manual check listed in README.

**M11. Hardening and docs.** README: run instructions for dev mode, agent usage, OIDC settings for
common IdPs (generic), TURN for corporate networks; `.env.example` updated; `audit:verify`
documented; a test that walks every route in the router stack and asserts each has an auth
middleware except the public allowlist (`/health`, `/auth/config`, `/auth/login`,
`/auth/callback`, `/auth/dev-login` in dev, `/sessions/join`).
Accept: all previous tests green; route-guard test passes; reviewer checklist (section 6) answered
item by item in the PR description.

---

## 9. Out of scope for v1

- Screen view and remote input from the Node agent; combining a web endpoint and an agent in one
  session; the Rust core and native Windows/macOS/Android/iOS agents (they will implement the same
  ctl protocol and consent rules).
- Interactive terminals (PTY, `node-pty`), stdin to commands, running as SYSTEM/root, UAC
  elevation, unattended access, Wake-on-LAN.
- Directory browsing on the PC, file pull of directories, overwriting existing files, transfers
  above 1 GiB, resumable transfers.
- WebSocket relay mode for networks that block TURN/TLS (planned v1.1 with app-layer E2E crypto).
- PostgreSQL, Redis, multi-instance deployment, SIEM forwarding (v1.1 behind existing interfaces).
- Agent packaging, code signing, notarisation, MDM deployment, auto-update, persistent device
  certificates (v1 device keys are per run).
- Session recording, clipboard sync, audio, chat history persistence.
- Admin UI for role mapping (configured by env), SCIM user provisioning, per-employee policy
  exceptions.
