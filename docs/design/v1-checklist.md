# v1 security checklist (design section 6), answered item by item

"SS" = `services/session-service`, "AG" = `agents/node-agent`, "PR" = `packages/protocol`, "RC" = `packages/rtc-client`.
Test paths are relative to the package. Status: **Met**, **Met, not verifiable here** (code exists, cannot be exercised in the Linux CI sandbox), or **Partial** (with the gap named).

## 6.1 Authentication and tokens

| # | Status | Where | Test |
| --- | --- | --- | --- |
| 1 | Met | `SS/src/auth/oidc.ts` uses `openid-client` 6 with PKCE S256, state, nonce; ID token signature checking is switched on explicitly (`enableNonRepudiationChecks`; the library skips it by default for token-endpoint responses). No hand-written JWT code anywhere (jose is used only inside the test mock IdP) | `SS/test/auth.test.ts` (wrong nonce, wrong audience, expired token, token signed by an unknown key all fail) |
| 2 | Met | `oidc.ts` role mapping and `OIDC_REQUIRED_AMR`; failures audited as `auth_login_failed` | `auth.test.ts` (missing role, missing amr) |
| 3 | Met | `SS/src/config.ts`, `index.ts` | `config.test.ts`; `auth.test.ts` spawns `tsx src/index.ts` and asserts exit code 1 |
| 4 | Met | `SS/src/auth/dev.ts`, `routes/auth.ts` (route mounted only in dev mode, loopback only, banner at start and every 10 min, audited as `auth_dev_login`); red banner in `apps/console` | `auth.test.ts` (404 in oidc mode, refused from non-loopback); `route-guards.test.ts` (no dev route in oidc mode) |
| 5 | Met | `SS/src/auth/tokens.ts` (32 bytes from `crypto.randomBytes`, SHA-256 keys only); tokens are sent in bodies and headers, never URLs; no logger call receives a token | `tokens.test.ts` (inspects the internal maps) |
| 6 | Met | `auth/middleware.ts` cookie helpers: HttpOnly, SameSite=Strict, `__Host-` + Secure in production; 8 h absolute, 30 min idle; logout revokes | `auth.test.ts` (idle timeout, logout, cookie flags) |
| 7 | Met | `requireSameOrigin` on every state-changing cookie route (a missing Origin is refused) | `route-guards.test.ts` asserts every POST/DELETE has an Origin guard; `auth.test.ts` |
| 8 | Met | `TokenStore` tickets: single use, 30 s, bound to user and session | `tokens.test.ts`, `sessions.test.ts` (reused ticket, other session, wrong user) |
| 9 | Met | Endpoint token bound to session and device key; hello needs a fresh signature (`signaling/hub.ts`); revoked when the session ends; 8 h cap | `sessions.test.ts` (wrong proof, token of another session, revoked at end) |
| 10 | Met | `config.ts` | `config.test.ts` |

## 6.2 Join codes

| # | Status | Where | Test |
| --- | --- | --- | --- |
| 11 | Met | `sessions/codes.ts` (`crypto.randomInt`, uniqueness among live codes) | `codes-directory.test.ts` |
| 12 | Met | `sessions/manager.ts` (hash only, single use, TTL, invalidated at end) | `sessions.test.ts` (one use, expired code 404) |
| 13 | Met | `sessions/joinguard.ts`, `routes/sessions.ts` (identical 404 for wrong, expired, used) | `sessions.test.ts` (11th failure 429, global breaker, identical bodies) |
| 14 | Met | `JoinResponse.technician` is built from the IdP-derived record only | `sessions.test.ts`; agent and web endpoint show only that |

## 6.3 Authorisation and sessions

| # | Status | Where | Test |
| --- | --- | --- | --- |
| 15 | Met | role and participant checks in every route and in `hub.ts` per message type | `sessions.test.ts`, `sharing.test.ts`, `relay.test.ts` (each denial in matrix 5.2); `route-guards.test.ts` walks the router |
| 16 | Met | `sessions/policy.ts` (`ceilingFor`, `clipConsent`, `recomputeCeilings`) | `roles-policy.test.ts` (every row of 5.1), `sharing.test.ts` (transfer, removal) |
| 17 | Met | `hub.ts` relays only for active participants with non-empty consent | `relay.test.ts`, `sharing.test.ts` |
| 18 | Met | `manager.authorizeOp`: audit appended first, `ok:false internal` if it fails | `relay.test.ts` (order with a timestamped MemoryAuditLog, injected append failure) |
| 19 | Met | `manager.endSession`: idempotent, audited once, tokens revoked, sockets closed 4410 | `sessions.test.ts` |
| 20 | Met | `manager.sweep` | `sessions.test.ts` (absolute and idle timeout via the clock) |

## 6.4 Agent defence in depth

| # | Status | Where | Test |
| --- | --- | --- | --- |
| 21 | Met (root); **Met, not verifiable here** (Windows elevation) | `AG/src/privilege.ts` fails closed if `whoami` cannot be run | `AG/test/misc.test.ts` (injected uid and `whoami /groups` output) |
| 22 | Met | `AG/src/policy.ts` + `requests.ts` (gate checked before and again after every await) | `policy.test.ts`; `e2e.test.ts` (e), (f), (g), (h) |
| 23 | Met | `session.ts` `revoke`: policy first, then kill/abort, then tell the server | `e2e.test.ts` (e) |
| 24 | Met | `peer.ts`: one connection per participant, offer fingerprint recorded, channels accepted only on that connection | `e2e.test.ts` |
| 25 | Met (after review H1 and N1: commit/offer rounds are rationed to 3 unconfirmed rounds (3 per 5 minutes, 2 s apart); only a correctly typed code refills the budget, so honest reconnects work and an interceptor's chance is at most about 3e-6 per streak of unconfirmed rounds; a too-fast retry is ignored, not a mismatch instead of ~7.5 % in ten minutes; the typed-code chat is held until confirmed, N2) | `PR/src/sas.ts` (`computeSasCommitment`), `AG/src/dtls.ts`, `peer.ts`, `session.ts` (`onCommitRequest`, `onOffer`), `RC/src/agent-client.ts` (`connect`, `handleSignal`). The agent commits to its certificate before the offer exists; the console refuses an answer that does not match; the employee types the code. A second mismatch removes the participant (`manager.setSas`) | `PR/test/sas.test.ts`; `RC/test/client.test.ts` (swapped certificate, wrong nonce, no offer before commitment); `AG/test/sas-commit.test.ts`; `AG/test/e2e.test.ts` (a), (h); `SS/test/sharing.test.ts`; `apps/web-endpoint/test/peer.test.ts` |
| 26 | Met | `session.ts` loss timer (default 30 s, configurable for tests) | `e2e.test.ts` (j) |
| 27 | Met | `session.ts`, `ui/terminal.ts` (banner after every event and every 30 s); SIGINT/SIGHUP/SIGTERM in `main.ts` | `misc.test.ts` (banner timer), `e2e.test.ts` (i); the signal handlers themselves are only smoke-tested by hand |
| 28 | Met | `sanitizeForDisplay` in `session.ts`, `requests.ts`, `terminal.ts` | `e2e.test.ts` (k), `misc.test.ts` |
| 29 | Met | `AG/src/locallog.ts` (0700 dir, 0600 file, sanitised JSONL) | `misc.test.ts`; the Windows and macOS default folders are only unit-tested as paths |

## 6.5 Shell

| # | Status | Where | Test |
| --- | --- | --- | --- |
| 30 | Met; cmd.exe and PowerShell invocations **not verifiable here** | `AG/src/ops/shell.ts` | `shell.test.ts` (posix) |
| 31 | Met | `shell.ts` (`childEnv`, cwd home, stdin ignored) | `shell.test.ts` |
| 32 | Met posix (after review M1: the whole process group is killed as soon as the shell exits, and on timeout, revoke and end); **known Windows gap** (review N3): `taskkill /T` cannot reach children whose parent already exited, so `start /b` jobs can survive revoke and end; a Job Object helper was not added (native build risk) | `shell.ts` (`reapTree`) | `shell.test.ts` (background job after exit, after revoke, after end), `e2e.test.ts` (e) and (M1) |
| 33 | Met | `shell.ts`, `requests.ts` (pieces of 8 000 chars so JSON escaping stays under 64 KiB) | `shell.test.ts` (truncation) |
| 34 | Met | `shell.ts` | `shell.test.ts` (busy, rate_limited, too_large) |
| 35 | Met | single argument to a fixed shell | `shell.test.ts` (no second expansion) |

## 6.6 Files

| # | Status | Where | Test |
| --- | --- | --- | --- |
| 36 | Met | `ops/files.ts` (`PushWriter`), `requests.ts` | `files.test.ts`, `e2e.test.ts` |
| 37 | Met | 16 KiB chunks, 1 MiB high / 256 KiB low water in `RC/src/agent-client.ts` and `requests.ts` | `RC/test/client.test.ts` (5 MiB push, all frames at most 16 KiB) |
| 38 | Met | agent hashes while writing; client verifies pulls with WebCrypto | `files.test.ts`, `client.test.ts` (hash_mismatch), `e2e.test.ts` (c), (d) |
| 39 | Met | `prepareDestination` | `files.test.ts` (symlinked Downloads and T-Assistance refused) |
| 40 | Met | `validateFileName` | `files.test.ts` |
| 41 | Met | `wx` partial, `fs.link`, `name (n).ext` | `files.test.ts`, `e2e.test.ts` (c) |
| 42 | **Met, not verifiable here** | `PushWriter.finish` writes `:Zone.Identifier` on win32 | none (needs NTFS) |
| 43 | Met (after review M3: text-only vetting first, employee asked about the requested path before any stat, open or hash, then again with the real path and size; one generic error; UNC and device paths refused) | `vetRequestedPath`, `preparePull`, `readChunks` (re-checks dev/ino/size), `requests.ts` `pullRequest` | `files.test.ts`, `e2e.test.ts` (d) and (M3) |
| 44 | Met | `TransferLimiter`; partials deleted on failure, cancel, revoke, end | `files.test.ts`, `e2e.test.ts` |

## 6.7 to 6.9

| # | Status | Where | Test |
| --- | --- | --- | --- |
| 45 | Met | console always offers; ctl parsed with zod, 64 KiB, unknown `t` gives `error bad_request` | `e2e.test.ts` (invalid ctl message), `PR/test/schemas.test.ts` |
| 46 | Met | agent, console and web endpoint take ICE servers only from `/sessions/:id/ice-servers` | `sessions.test.ts` (ICE servers, TURN credentials) |
| 47 | Met | `SS/src/audit/log.ts` | `audit.test.ts` (chain, tampering, concurrency) |
| 48 | Met | redaction and hashes in `manager.authorizeOp`; chat and output never logged | `e2e.test.ts` (b), (k) |
| 49 | Met | `sanitizeEvent`, JSON-only lines | `audit.test.ts` |
| 50 | Met | no `dangerouslySetInnerHTML`; web endpoint uses `textContent` only | `apps/console/test/safety.test.ts` |
| 51 | Met | `limits.ts`; body, payload, SDP, ICE, field sizes enforced by schemas and hub | `schemas.test.ts`, `relay.test.ts` |
| 52 | Met | manager and hub limits | `sessions.test.ts`, `sharing.test.ts`, `relay.test.ts` |
| 53 | Partial | token store, rate limiters, directory and join guard have size bounds and sweeps; per-session maps (ops, ICE counters) are bounded per session and die with it; after review M5 participant entries (16), retained ended sessions (5000 plus the 24 h sweep) and session creation (10 per minute per technician) are bounded too | `tokens.test.ts`, `ratelimit.test.ts`, `bounds.test.ts`; no single test asserts every map |
