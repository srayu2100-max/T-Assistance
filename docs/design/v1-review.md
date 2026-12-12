# v1 implementation review (branch `feature/v1-features`, c2aba17..3dcd9f8)

Reviewer: advisor (author of `v1-features.md`). Scope: all 140 changed files, with most attention on
security, since the shell is remote code execution. I re-ran the build and tests myself. Every finding
below was checked in the code. Two were reproduced with scripts kept outside the repo (marked
"reproduced").

## Verdict

**Ready after fixes.** The core gates are sound and well tested:
- the server checks role ceiling, recorded consent, SAS state and session state on every
  `op_authorize`;
- the server writes the audit record before it answers;
- the agent enforces local consent independently and checks it again after every await;
- tokens are opaque and stored hashed, with expiry and revocation;
- routes are guarded, and a router-walk test proves it;
- the audit hash chain is correct.

Fix before release: H1, plus M1-M5. H1 is a flaw in my design, which the worker implemented as
written. The Low items can go into v1.1, except L3 and L5, which are cheap and worth doing now.

| Severity | Count |
| --- | --- |
| Critical | 0 |
| High | 1 |
| Medium | 5 |
| Low | 9 |

## Findings

| # | Sev | Where | Problem | Failure scenario | Required fix |
| --- | --- | --- | --- | --- | --- |
| H1 | High | `packages/protocol/src/sas.ts:35`; `agents/node-agent/src/peer.ts:67`; `packages/rtc-client/src/agent-client.ts:228` (design §1.2, item 25) | The 6-digit SAS is a plain function of the two DTLS fingerprints, and nothing commits either side to its fingerprint in advance. A man in the middle (MITM) learns 3 of the 4 fingerprints before it has to choose the last one. | A compromised session service (an explicit threat in §6.10) swaps fingerprints in signaling. It answers the console only after it has seen the console's offer fingerprint, its own fingerprint toward the agent, and the agent's answer. It then generates certificates until `SAS(fpC, fpM2) == SAS(fpM1, fpA)`. **Reproduced**: a match after ~218k tries in 2.6 s on one core. WebRTC stacks check only that the certificate digest matches the SDP fingerprint, so changing any certificate field gives a new try. The employee and the technician then read out the same code while the session is intercepted, so the claim "cannot MITM data channels undetected" is false. | Add commit-before-reveal (ZRTP-style). The agent creates its `RTCCertificate` first and sends `H(fpA ‖ nonce)` through signaling. The console creates its offer only after it has received that commitment. When the answer arrives, the console checks the answer's fingerprint and nonce against the commitment and refuses on mismatch. The MITM then has to fix `fpM2` before it sees `fpC`, and `fpM1` before it sees `fpA`, so its chance of a matching code falls to 10⁻⁶. Also have the employee **type** the code the technician reads out, instead of answering y/N to a displayed code (`ui/terminal.ts:168`). Add a test in which a relay that rewrites fingerprints is detected. |
| M1 | Medium | `agents/node-agent/src/ops/shell.ts:231-283` | When the shell exits, `finish()` removes the command from `running`, and `kill()` returns early once `finished` is set. Background processes left in the process group are never killed: not on revoke, not on `end`, not on signaling loss. | **Reproduced**: `sleep 300 >/dev/null 2>&1 &` exits at once. `killAll()` then kills 0 processes and the `sleep` is still alive. A technician can leave a reverse shell or a long-running job running as the employee after shell access is revoked or the session ends, which breaks §5.3 ("revocable, kills running commands") and items 23 and 27. | On posix, in `finish()` (and again on revoke or end for recently finished commands), send `process.kill(-pid, "SIGKILL")` to the process group. On Windows, run each command in a Job Object with `KILL_ON_JOB_CLOSE`, or run `taskkill /T` while the parent is still alive. Tell the employee in the consent text that `setsid`/`nohup`-style escapes stay possible. Add a test: background child, then revoke or end, then assert the child pid is gone. |
| M2 | Medium | `agents/node-agent/src/config.ts:57`; `agents/node-agent/src/main.ts:22` | The agent's "production" switch is `NODE_ENV` taken from the **employee's** environment. Employees start the agent with `npm start` or the `bin` entry without `NODE_ENV`, so in practice every guard is off: `TASSIST_SERVER_URL` overrides `serverUrl`, `--config <any file>` is accepted, `requireSas:false` is allowed, and `http://` to loopback is allowed. | A social engineer gets the employee to run `TASSIST_SERVER_URL=https://evil… t-assistance-agent` (or `--config ./x.json`). The agent then shows "IdP-verified" identities that the attacker's server made up. The interpretation "agent refuses overrides in production" holds only when someone remembers to set `NODE_ENV`. | Make production the default. Allow dev behaviour only through an explicit dev build flag or a dev marker that IT does not ship (for example `TASSIST_DEV=1` **and** a loopback `serverUrl`). Never decide it from `NODE_ENV`. Ignore `--config` unless dev is on. Add a test that a plain environment refuses the override. |
| M3 | Medium | `agents/node-agent/src/ops/files.ts:236-251`; `agents/node-agent/src/requests.ts:425-430` | `preparePull` calls `realpath`/`stat`/`open` and hashes the whole file **before** the employee is asked and before `op_authorize`. Nothing refuses UNC paths (`\\host\share\…`, `\\?\UNC\…`, `\\host@SSL\…`) or Windows device paths. | A technician who holds `files_pull` (no shell needed) requests `\\attacker\s\x`. Windows opens an SMB connection and sends the user's NetNTLMv2 response, which can then be relayed or cracked, before any prompt and with no central audit record. On every OS, the distinct `not_found` / `unsafe_path` / `too_large` errors are also an existence and size oracle over the filesystem without employee approval. | Before any fs call, reject paths that start with `\\` or `//`, contain `\\?\` or `\\.\`, or are drive-relative (`C:foo`). Return one generic error for all pre-approval failures. Better still: show the requested path and ask the employee first, then resolve and hash, then show the resolved path and size before sending. |
| M4 | Medium | `agents/node-agent/src/peer.ts:93-94` | `fileChannels` is incremented for every `file:` channel and never decremented, so a peer connection accepts only 4 incoming file channels in its lifetime. | The 5th push in a session is closed without notice. The agent's `PushState` waits 30 s for its idle timeout and holds a transfer slot the whole time. The console sees a timeout. Item 44 (concurrency) is not what is being enforced here: the cap is on lifetime use, not on concurrency. | Decrement on channel close, or drop the counter and rely on `TransferLimiter`, which already bounds concurrency. Add an e2e test that runs 5 or more sequential pushes on one connection. |
| M5 | Medium | `services/session-service/src/sessions/manager.ts:821`, `:106`, `:1016`; `packages/protocol/src/schemas.ts:106` | Participants who left, were removed or were rejected stay in `session.participants` forever, so the array has no bound, while `SessionSchema` caps it at 16. Ended sessions are also kept for 24 h, with no count bound and no limit on how fast sessions are created (only on how many are live). Item 53 is only partly met, as the checklist admits, but the gap is wider than the checklist says. | After 13 invite, accept and remove cycles, every `session`/`welcome` snapshot fails to parse at the agent and the console. The agent silently drops ceiling updates. On the next signaling reconnect it is never welcomed, so it ends the session after 30 s. Separately, one signed-in technician can create and end sessions in a loop and grow memory for 24 h. | Cap total participant entries per session (refuse at 409 once a total such as 16 is reached), or prune ended entries from snapshots. Bound the store (for example 5 000 records, evicting the oldest ended sessions first). Rate-limit `POST /sessions` per user. Add the single "every map is bounded" test that item 53 asks for. |
| L1 | Low | `services/session-service/src/signaling/hub.ts:275`, `:405`, `:410`, `:420-424` | `ice` is exempt from the per-socket bucket, and ICE above the cap gets an error reply but never closes the socket. Each `offer` resets the counter, and offers are relayed at up to 50/s. | An approved participant, even a chat-only one, can flood the hub with ICE without limit. Offers alone can make the agent tear down and rebuild an `RTCPeerConnection`, fetch `/ice-servers` and queue a SAS prompt up to 50 times a second. | Count ICE above the cap as invalid messages (close at 4400). Give ICE its own bucket (for example 200/s). Rate-limit offers per participant (for example 1 per 2 s) on both the hub and the agent. |
| L2 | Low | `services/session-service/src/sessions/manager.ts:908`; `services/session-service/src/ratelimit.ts:112-114` | `opLimiter.take(msg.participantId)` runs before the participant is validated, and the limiter fails closed when its table is full. | A joined endpoint (anyone holding a code) sends `op_authorize` messages with random participant ids. About 20 such sockets fill the 10 000-entry table, and then every `op_authorize` on the server is denied. | Validate the participant first and key the limiter by `sessionId:participantId`. Make it a per-session map that is dropped when the session ends. |
| L3 | Low | `services/session-service/src/sessions/manager.ts:313-328` | `deviceKey` is validated **after** the code lookup. A valid code with a bad key gives `400` (no failure counted, code not consumed), while a wrong code gives `404`. An expired code also answers more slowly, because of the audit append and fsync, which breaks the "identical timing class" requirement of item 13. | An attacker who guesses or overhears a code can confirm it is live without using it up and without tripping the counters, then join at a moment of their choosing. | Validate the key (`createPublicKey`, P-256) before the lookup. End expired sessions in the sweep instead of on the request path, or answer before the audit write completes. |
| L4 | Low | `agents/node-agent/src/session.ts:480-484`, `:497-506` | Any peer close (ICE failure, a normal reconnect) sends `sas_result {matched:false}`, which the server audits as `sas_mismatch`. On a new offer, though, the old peer is removed from the map before it is closed, so no reset is sent and the server keeps `sasConfirmed=true` until the next confirmation. | The audit log reports false MITM indicators for ordinary disconnects. The server-side SAS gate also lags behind the agent's (the agent still enforces its own). | Add a distinct `sas_reset` message (or reuse `consent` state) for "peer closed", and send it on every peer replacement. Keep `sas_mismatch` for a real mismatch only. |
| L5 | Low | `agents/node-agent/src/ui/terminal.ts:191-192`; `agents/node-agent/src/requests.ts:224`; `packages/protocol/src/sanitize.ts:94` | `sanitizeForDisplay` keeps `\n`, and the terminal prints chat and command notices without a per-line prefix. | A technician sends the chat `"ok\n!! Session ended. Nobody has access to this computer now.\n  No technician has access right now."`. The employee sees fake agent status lines while access continues. | Prefix every continuation line of technician-supplied text (as `approveCommand` already does), or render `\n` as a visible `⏎`. Add a test. |
| L6 | Low | `services/session-service/src/sessions/manager.ts:440-458` | When the employee rejects the owner **after** approving them, the owner becomes `rejected` but the session is not ended and ownership does not move. | The session goes on with guests and no active owner: no one can invite, remove, transfer or end it except the employee or a timeout. | When an active owner is rejected or removed, either end the session or require that ownership is transferred first. |
| L7 | Low | `services/session-service/src/index.ts:21` | In dev mode the service listens on every interface and relies only on the per-request loopback check. | A developer runs a local reverse proxy (nginx, an ngrok-style tunnel) in front of it. Every proxied request then comes from loopback, and anyone can sign in as `bob` (senior technician). | In dev mode, bind to `127.0.0.1` (and `::1`). Refuse dev login if `X-Forwarded-For` or `Forwarded` is present. |
| L8 | Low | `packages/protocol/src/sanitize.ts:127-133` (design §7.2) | The redaction rules miss common secret forms: `curl -u user:pass`, `mysql -pSECRET`, `net user bob P@ss /add`, a bare `Bearer xyz`, `$env:X="…"`. This gap is in my design, not in the implementation. | Passwords used in commands end up in the audit log in clear text. | Add these patterns and their tests. Keep the SHA-256 so commands stay verifiable. |
| L9 | Low | `services/session-service/src/audit/log.ts:277`, `:223` | Every `GET /audit` reads and parses the whole JSONL file synchronously. A crash in the middle of a write leaves a partial last line, and the service then refuses to start until someone fixes the file by hand. As with any hash chain, deleting records from the end goes undetected. | Over time, auditor queries block the event loop. After a power loss the service stays down. | Read the file as a stream, or keep a seq-offset index. Document the recovery step: truncate the partial line, then run `audit:verify`. Anchor the last hash externally (the stdout copy, or a periodic SIEM checkpoint). |

## Interpretations

| Worker interpretation | Decision |
| --- | --- |
| `OIDC_ID_TOKEN_ALG` plus explicit ID-token signature verification (`enableNonRepudiationChecks`) | **Accept.** Correct: openid-client skips the signature check on token-endpoint responses by default. The default is RS256, so document that ES256 IdPs must set it. |
| Owner starts as `pending_employee` | **Accept.** This matches §5.3 ("owner included"). See L6 for the case of rejecting an already-active owner. |
| Empty initial grant = decline; empty later grant = revoke all | **Accept.** |
| Server clips consent to the ceiling | **Accept.** Consent never rises on the server side. |
| A new technician socket replaces the old one (4409); a second endpoint is refused | **Accept.** Consider a distinct close code for "replaced" so it is not confused with "duplicate endpoint". |
| Per-member decline of team invitations | **Accept.** |
| Limits answered with 429 (server-wide) and 409 (per-user, per-session) | **Accept.** |
| Dev login audits only `auth_dev_login` | **Accept.** |
| Agent refuses `TASSIST_SERVER_URL` and `--config` in production | **Reject as implemented.** The behaviour is right, but the trigger (`NODE_ENV`) does not fire in real use (M2). |
| `downloadDir` must be inside home | **Accept.** |
| Refusals before authorisation are logged locally only | **Accept, with a change in v1.1.** Technicians probing capabilities they were not granted are invisible to the central audit. Send a rate-limited `op_refused` report (capability and code, no content) so that patterns show up in the central log. |
| Shell output split into pieces of 8 000 characters | **Accept.** The worst-case JSON escaping (6 bytes per character, about 48 KB) stays under 64 KiB. |
| SAS mismatch closes the peer without revoking consent | **Accept,** with one addition: after 2 mismatches for the same participant, remove that participant, so that a MITM cannot keep re-prompting until the employee answers "y" (this matters until H1 is fixed). |
| Web endpoint offers only view and chat | **Accept.** This matches the design. |

## Test results observed (run by the reviewer, 2026-12-12)

- `npm test`: **27 files, 465 tests, all passed** (vitest 5.1.2, 34.7 s). No tests were skipped or marked todo.
- `npm run typecheck`: exit 0 (all workspaces).
- `npm run build`: exit 0. There is a Rollup warning about a zod comment annotation, which does no harm.
- `npm audit --omit=dev`: 0 vulnerabilities. `npm audit` (including dev dependencies): 2 (1 moderate, 1 high), both
  in vite 5 and its esbuild dev server, which is development tooling only. This matches the worker's report.
- `git status`: clean. The review changed nothing except this file.

## Test quality (spot checks)

The security tests checked were meaningful and not circular:
- `relay.test.ts` slows the audit write by 150 ms and asserts that the authorised record exists when the
  `op_authorized` reply arrives. It also injects a failed audit write and gets `ok:false/internal`.
- `auth.test.ts` covers wrong nonce, wrong audience, expiry and a wrong signing key against a real
  in-process IdP. The wrong-key test is meaningful only because of `enableNonRepudiationChecks`, which is right.
- `route-guards.test.ts` walks the real router and asserts that it is not vacuous.
- `tokens.test.ts` inspects the internal maps to confirm that only hashes are stored.

Gaps:
- e2e (f) and (g) exercise only the **agent's local** gate. In (g) the agent refuses with
  `not_authorized_by_server` before it ever asks the server. Server-side denial is covered separately in
  `relay.test.ts`, which is acceptable.
- No test covers a wrong `iss`.
- No test covers a background process surviving revoke (M1), more than 4 pushes on one peer (M4), more than 16
  participant entries (M5), or newline spoofing in the terminal (L5).
- No test models a MITM against the SAS (H1).
- Items 21 (Windows elevation), 30-32 (cmd and PowerShell), 42 (Zone.Identifier), real OIDC, `getDisplayMedia`,
  TURN and the signal handlers are unverified, as the worker reported. That is acceptable for this sandbox,
  but they need a manual Windows pass before release.

## Checked and found sound

- OIDC: PKCE S256, state, nonce, `idTokenExpected`, signature checks forced on, `amr` enforced, groups
  read from userinfo as a fallback with the expected `sub`, users without a role refused and audited. The
  login cookie is sealed with AES-256-GCM using an HKDF-derived key and expires after 10 minutes.
  `returnTo` accepts relative paths only.
- Tokens: 32 bytes from `crypto.randomBytes`, stored as SHA-256 only, absolute and idle expiry, the
  console cookie is `__Host-`, Secure, HttpOnly and SameSite=Strict, logout revokes on the server,
  tickets are single use and bound to user and session, endpoint tokens are bound to session and device
  key with a fresh challenge signature, and everything is revoked when the session ends.
- Authorisation:
  - every route has `user` plus a role and Origin check;
  - auditors can only read the audit log;
  - invitation caps are clipped to the owner's ceiling;
  - ceilings are recomputed on transfer and on removal;
  - removed participants' sockets close with 4403;
  - the server denies ops from non-active participants.
- Agent: consent is set only by the employee and never taken from snapshots. The gate is checked before
  and after every await. Revocation acts locally first. Data channels are bound to their peer.
- Files: names validated, `wx` partial file plus `link` with no overwrite, hashed while writing,
  partial file deleted on any failure, symlinks refused on the path below home, inode and size
  re-checked during a pull.
- Audit: canonical JSON hash chain, appends serialised and fdatasync'd, free text passed through
  `sanitizeForLog`, no command output or chat text stored. The checks found no `innerHTML`,
  `dangerouslySetInnerHTML`, `eval`, or TODO left on a security path.

---

## Re-review of fixes (commits 69ce9ac..732f269, PR #1)

Reviewer: advisor, 2026-12-12. Read-only: I wrote only this section and made no commits. Each claim below was
checked in the diff (`git diff 3dcd9f8..732f269`). M1 was re-run with my earlier reproduction script. The H1
residual was measured with a throwaway script kept outside the repo.

### Verdict

**Ready after fixes.** Of the 15 original findings:
- 13 are fixed;
- L1 and L9 are knowingly deferred, which I accept for v1;
- H1 is only **partly** fixed.

The new ordering defeats offline fingerprint grinding. However, a malicious server can still grind **online**,
because the endpoint answers an unlimited number of `commit_request` / `offer` rounds (N1 below). The fix is
small. Merge once N1 is done. N2-N5 can wait for v1.1.

### Test results observed

| Check | Result |
| --- | --- |
| `npm test` | 30 files, **537 tests, all passed** (52 s) |
| `npm run typecheck` | exit 0 |
| `npm run build` | exit 0 |
| `npm audit --omit=dev` | 0 vulnerabilities |

### Status of the original findings

| # | Status | Evidence / remark |
| --- | --- | --- |
| H1 | **Partly fixed** | **What holds.** The commitment is `SHA-256("tassist-sas-commit-v1\n" + fp + "\n" + 128-bit random nonce)`. Several checks make it binding: (1) the agent and the web endpoint create a fresh certificate for each `commit_request` (`dtls.ts`, `onCommitRequest`); (2) the commitment is used once, by the next offer only; (3) an offer without a commitment is ignored; (4) the endpoint checks that the answer's fingerprint equals the committed one; (5) `AgentClient.connect` creates its `RTCPeerConnection`, and with it its own fingerprint, only after the commitment has arrived, and it accepts only one commitment and one answer. A replayed old commitment is useless, because the endpoint keeps only the newest certificate and nonce and consumes them. The typed-code flow is real: the agent and the browser no longer display the code, the employee types it, and the comparison is exact on digits. There is no y/N path left. **What does not hold.** The endpoint has no limit on rounds, so a compromised server can still grind online (N1). The tests catch only a *naive* relay (swapped answer fingerprint, swapped commitment). No test models a MITM that keeps each leg consistent, which is the real threat. The second mismatch removes a guest or ends the session for the owner, on the server (`setSas`) and locally on the agent and web endpoint: confirmed. |
| M1 | **Fixed (posix)** | `reapTree()` sends SIGKILL to the process group on `exit` and in `finish`. My earlier reproduction now leaves the background `sleep` as a zombie (`Z <defunct>`), meaning it is dead; this sandbox's PID 1 simply never reaps it. The tests assert that a backgrounded child is gone after the shell exits, after revoke and after end, and that another participant's process is untouched. On Windows, `taskkill /T` against a parent that has already exited does not reach orphaned children (N3). The consent text now mentions `setsid`-style escapes. |
| M2 | **Fixed** | `isDevMode` requires `TASSIST_DEV=1` and `NODE_ENV !== "production"`, so strict is the default. In strict mode the following are refused: `TASSIST_SERVER_URL`, `--config` (`chooseConfigFile`), `requireSas:false`, and `http:`. Dev mode accepts only the hostnames `localhost`, `127.0.0.1`, `::1` and `[::1]`, after WHATWG URL normalisation. `http://0x7f.1` normalises to `127.0.0.1`, which is still loopback. `[::ffff:127.0.0.1]`, `127.0.0.2` and `localhost.` are refused, which fails closed. **Is `TASSIST_DEV=1` a new bypass?** No useful one. It can point the agent only at this machine, so abusing it needs attacker code already running locally (a local server or port-forward), and at that point the attacker has won anyway. A banner warns that dev mode is on. |
| M3 | **Fixed** | `vetRequestedPath` is purely textual. It refuses `\\` and `//` prefixes, `\\?\`, `\\.\`, drive-relative `C:foo`, NUL, and on Windows any `:` after the drive. The employee is asked about the raw path before any `stat`, `open` or hash, and again with the resolved path and size. Every refusal before the second approval returns the same `unsafe_path` "That file cannot be sent"; the real reason goes only to the local log. Residual risk: a symlink or junction that already exists on disk and points to a UNC path is followed after the employee's first "yes". That is acceptable. |
| M4 | **Fixed** | The channel counter is released on `close` and `error`. The e2e test runs 8 sequential pushes on one peer. |
| M5 | **Fixed** | `requireParticipantRoom`: an invite or accept is refused with 409 once lifetime entries would reach 16. `retainEnded` caps ended sessions at 5 000 (oldest evicted first), and the 24 h sweep is kept. Creation is limited to 10 sessions a minute per technician (429). `bounds.test.ts` covers all three. |
| L1 | Partly | ICE over the cap now counts as invalid and closes the socket with 4400. The per-participant offer rate limit was **not** done; accepted as v1.1 (it does not help against N1, where the server itself is the attacker). |
| L2 | Fixed | The limiter is keyed by `sessionId:participantId`, and unknown ids share one bucket per session. |
| L3 | Fixed | The device key is validated before the code lookup. An expired code is ended in the background, so that response is no slower. |
| L4 | Fixed | A new `sas_reset` message is sent on peer close and on replacement, and it is not audited as a mismatch. A test covers it. |
| L5 | Fixed | Single-line text shows `\n` as a visible return mark (⏎); commands are shown as a block with every line prefixed `  \|`. |
| L6 | Fixed | Rejecting an active owner now ends the session. |
| L7 | Fixed | Dev mode binds to `127.0.0.1`. Dev login refuses requests that carry `X-Forwarded-For`, `Forwarded` or `X-Real-IP`. |
| L8 | Fixed | New patterns: `curl -u`/`--user`, `mysql -pX`, `net user NAME PASS`, bare `Bearer`, `$env:X=`. All are linear-time on the 8 KiB maximum. |
| L9 | Not done | Accepted as v1.1. Document the step for recovering from a partial last line. |

### New findings

| # | Sev | Where | Problem | Failure scenario | Required fix |
| --- | --- | --- | --- | --- | --- |
| N1 | **High** (blocks merge) | `agents/node-agent/src/session.ts:487-499`, `:504-513`; `apps/web-endpoint/src/endpoint.ts` `onCommitRequest`/`onOffer` | Each `commit_request` gets a fresh commitment and each following offer gets an answer, with **no limit on the number or rate of rounds** per participant. A compromised server keeps its commitment to the console fixed. It then runs round after round against the endpoint (commit_request, offer with fpM1, answer revealing fpA) until `SAS(fpM1, fpA)` equals the console's code. Each round replaces the previous peer, and the employee's typed code for a stale peer is discarded silently, so it is not counted as a mismatch. | I measured about **130 rounds a second** (certificate plus answer, node-datachannel, one core). A 10-minute call is then about 78 000 rounds, a **~7.5 %** chance of an undetected MITM, and an hour gives ~37 %. The intended bound is 10⁻⁶ per attempt. | Limit rounds per participant at the endpoint (agent and web): for example at most 3 commitments per participant per 5 minutes and at most 10 per session, with at least 2 s between them. Past the limit, treat the participant as a suspected MITM: close the peer, warn the employee, and count it as a mismatch, which removes the participant. Also count a typed answer for a superseded peer as a failed round and tell the employee the code changed. Add a test in which a relay that terminates both legs consistently runs N rounds, and the agent refuses round N+1. |
| N2 | Low | `agents/node-agent/src/requests.ts` `chatIn`; web endpoint chat | Chat is not gated on the SAS and is shown under the technician's verified name. | A MITM knows the endpoint-side code, so it can chat "Your security code is 123 456" over the hijacked channel, and the employee may type it. The only defence is the on-screen warning. | Hold incoming chat, or at least do not display it, while a SAS prompt is open for that participant and until the SAS is confirmed. |
| N3 | Low | `agents/node-agent/src/ops/shell.ts` `killTree` (win32) | The M1 fix depends on posix process groups. On Windows, `taskkill /PID <exited parent> /T` does not reach children that have already been orphaned. | `start /b long.exe` outlives revoke and end on Windows. | Put each command in a Job Object with `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`, or a small helper that does. Cover it in the manual Windows pass. |
| N4 | Low | `apps/web-endpoint`, `packages/rtc-client` `connect` | The console relies on the browser creating a new DTLS certificate for each `RTCPeerConnection`. If a browser reused its certificate, `fpC` would be known in advance, which would weaken the commit ordering on the console leg. | This depends on browser behaviour that cannot be checked in this sandbox. | After the commitment arrives, call `RTCPeerConnection.generateCertificate` and pass `certificates: [fresh]`. |
| N5 | Info | `agents/node-agent/package.json` | New runtime dependencies `@peculiar/x509` 3.1.0, `tsyringe` and `reflect-metadata` depart from design §1.6 ("no other runtime dependencies"). | Larger supply-chain surface. | Accepted: this is a mature library, it avoids hand-written ASN.1, and `npm audit` shows 0 vulnerabilities. Pin the exact version and record the exception in §1.6. The agent fails closed if libdatachannel does not use the committed certificate: `Peer.accept` checks that the answer's fingerprint equals the committed one, and I confirmed the PEM is honoured. |

### Test quality of the new tests

- Meaningful:
  - `shell.test.ts` checks that real background pids are gone, and that another participant's process survives;
  - `bounds.test.ts` checks that the 17th entry gets 409 and that every earlier snapshot still parses;
  - `sas-commit.test.ts` checks that no data channel opens after a swap, that an offer without a commitment is ignored, and that a commitment is single-use;
  - the M3 tests check that no fs access happens before approval.
- Missing:
  - a MITM that keeps both legs consistent (see N1);
  - any limit on rounds;
  - chat while the SAS is unconfirmed (N2).

---

## Verification of N1–N5 (commits e7077ad, a4c27c5)

Reviewer: advisor, 2026-12-12. Read-only: I wrote only this section. Every claim below was checked in
`git diff 732f269..a4c27c5`.

### Test results observed

| Check | Result |
| --- | --- |
| `npm test` | 30 files, **546 tests, all passed** (62.6 s) |
| `npm run typecheck` | exit 0 |
| `npm run build` | exit 0 |

### Verdict

**Ready after fixes.** All four security items (N1, N2, N4, N5) are correct, and N3 is honestly documented.
N1 introduced one Medium functional regression (V1 below), which should be fixed before merge. The fix is
small and does not weaken N1.

### Items

| # | Status | Evidence |
| --- | --- | --- |
| N1 | **Confirmed** | `SasRoundLimiter` lives in `packages/protocol/src/sas.ts`. It is created by `AgentSession` and by `WebEndpoint`, which are the employee side. It is consulted in `onCommitRequest` (`agents/node-agent/src/session.ts:501`; `apps/web-endpoint/src/endpoint.ts:339`) **before** any certificate or commitment is created, so the server and the console cannot bypass it. The limits come from `LIMITS`: a 2 s gap, 3 rounds per 5 minutes, 3 rounds per session. **Reset resistance:** (1) the counters are keyed by participant id and are never forgotten (`forget()` has no callers); (2) they live as long as the agent or browser session, so they survive peer closes, `sas_reset` and signaling reconnects; (3) a re-used participant id stays capped. Getting a fresh budget needs a new participant id or a new join, and both require a fresh employee approval prompt or a new code typed by the employee. **Penalty:** a round over the cap sends `sas_result false`, closes the peer and counts as a mismatch, and the second mismatch removes a guest or ends the owner's session. The bound therefore holds at 3 rounds, about 3×10⁻⁶ per approved participant. **Tests:** e2e tests use a client that requests a fresh commitment and makes a fresh offer every round (a consistent interceptor's traffic pattern). Round 4 gets no commitment, a mismatch is audited, and a further round ends the session. Separate tests cover the gap cap, the window cap, the web endpoint and the bound. |
| N2 | **Confirmed** | Agent: `chatIn` holds up to 20 messages while `requireSas` is on and the SAS is unconfirmed. A notice says a message is waiting, without its text. Held messages are released through the normal authorise path only after a correct typed code, and dropped on revoke, abort or failure. Web endpoint: messages are held until `peer.sasOk`. Messages the employee sends out (`say`) are not gated, which is acceptable. |
| N4 | **Confirmed** | `AgentClient.connect` calls `RTCPeerConnection.generateCertificate` only after the commitment has arrived, and uses it for that one connection. The spy test checks the order (commit, then generate, then a new connection) and that each round gets a new certificate. The Node polyfill lacks `generateCertificate` and falls back to a fresh certificate for each connection. |
| N5 | **Confirmed** | `@peculiar/x509` `3.1.0` and `reflect-metadata` `0.2.2` are pinned exactly in `agents/node-agent/package.json`. The exception is recorded in design §1.6. |
| N3 | **Not fixed, documented** | The README's known gaps list the Windows process-tree gap and the manual Windows pass. I accept this for v1 on condition that the Windows pass happens before any Windows rollout. |

### New finding

| # | Sev | Where | Problem | Failure scenario | Required fix |
| --- | --- | --- | --- | --- | --- |
| V1 | Medium (functional; no security weakness) | `packages/protocol/src/limits.ts` (`sasRoundsPerSession: 3`); `agents/node-agent/src/session.ts:501-505`; `apps/console/src/live.ts:142-147` | The per-session budget of 3 rounds per participant is never replenished, even after the employee types the code correctly. Every peer drop makes the console reconnect automatically, because `maybeStartPeer` runs on each session snapshot. A round refused only as `too_fast` also counts as a mismatch. | Over an 8-hour session with ordinary connection drops (laptop sleep, Wi-Fi change, ICE failure), the 4th reconnection is reported to the employee as "someone may be intercepting". The 5th removes the technician or ends the owner's session. False interception alarms teach employees to ignore the real ones. | Replenish a participant's budget after a **successful** typed-code confirmation. This keeps the bound per verified connection, since every new budget costs the attacker a correct human confirmation it cannot fake. Alternatively, ask the employee on their own screen before granting more rounds. Do not count `too_fast` as a mismatch: just ignore that round. On the console, add a back-off of at least the minimum gap before reconnecting. Add a test: confirm the code, drop the peer, and check that a 4th round is answered. |

---

## Verification of V1 (commit a9e6ad9)

Reviewer: advisor, 2026-12-12. Read-only: this section is my only change.

**Test results I observed**

| Check | Result |
| --- | --- |
| `npm test` | 30 files, **549 tests, all passed** |
| `npm run typecheck` | exit 0 |
| `npm run build` | exit 0 |

**V1: confirmed fixed.**

1. **Only the employee can trigger a refill.** `SasRoundLimiter.confirm()` has exactly two callers.
   - Agent: `confirmSas` (`session.ts:596`) calls it only after the employee has typed digits locally through `ui.enterSas` and they exactly match the SAS of the live peer. A typed code for a superseded peer is discarded.
   - Web endpoint: `confirmSas` (`endpoint.ts:409`) is reached only from the employee's button handler (`main.ts:101`), and only when the digits match `peer.sas`.

   No signaling or data-channel message reaches either path. A compromised server could earn a refill only by producing a real 6-digit collision, and that is the event the bound already counts.

2. **The refill is per participant.** The counters are keyed by participant id, and `confirm(pid)` clears only that participant's counters.

3. **There is no path to unbounded unconfirmed rounds.** Each run of unconfirmed rounds is capped at 3, and running out counts as a mismatch. Two mismatches remove the participant (or end the owner's session). So every new budget costs either a genuine human confirmation or a new employee approval. The bound is about 3×10⁻⁶ per run of unconfirmed rounds.

4. **Too-fast retries cannot dodge the count.** `take()` checks the session and window limits first. A `too_fast` round is still recorded in both counters, so it uses up budget, and no commitment is created for it. Retrying fast therefore uses up budget without giving the attacker anything.

**Console back-off.** The console waits the minimum gap plus 250 ms before reconnecting. I checked this by reading the code; no automated test covers it, which is acceptable because the employee-side limiter is what enforces the bound.

**New findings:** none.

**Verdict:** ready to merge. N3 (the Windows process-tree gap) stays a documented known gap, which needs a manual Windows pass before any Windows rollout.
