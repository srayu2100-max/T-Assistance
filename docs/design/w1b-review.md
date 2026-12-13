# W1b review (advisor)

Scope: T-Assistance `feature/w1b-links` (5169373..b0ba95f) and Talio `claude/tassist-w1b` (546d327..2be4589), against
`v2-ways-to-help.md` W1b and `w1a-review.md`.

## Reruns (by the reviewer)

| What | Result |
|---|---|
| T-Assistance `npm test` | 43 files, 801 tests pass |
| T-Assistance `npm run typecheck` | Fails only in `services/session-service` (and `web-endpoint`, which imports it): TS7016 for `cookie`. **This is the environment, not W1b.** This worktree has no nested `services/session-service/node_modules/cookie@1`, so it resolves the hoisted `cookie@0.7.2`, which has no types. The main checkout passes. No other TS error in any workspace (protocol, agent, console, web-endpoint, e2e). |
| `agents/launcher`: `cargo test` / `cargo check --target x86_64-pc-windows-gnu` | 15 pass / clean. A release build is not possible here: there is no mingw linker. |
| Talio `tests/tassist*.mjs` (18 files, CHROME and TASSIST_SRC set) | All PASS. `tassist-agent` skips its agent part ("no agent"). |
| `tassist-pg` on a private scratch Postgres 16 (stub + 12-12 + 12-13 + 12-14 SQL; links SQL applied twice) | 55 checks pass. `2026-12-14_tassist_links_checks.sql` passes. |
| Reviewer's own reproductions | `/tmp/w1brev/bypass.mjs` (MemStore) and `/tmp/w1brev/race.mjs` (Postgres): see H1 and H2 |

## High

**H1. The endpoint can skip Start: consent and SAS are accepted while `awaitingStart`.**
- Where: `supabase/functions/talio-tassist/core/sessions.ts:306` (`applyConsent`) and `:340` (`setSas`), reached through
  `relayFromEndpoint` `:649-650`. Neither function checks `r.session.awaitingStart`.
- How it fails: after a link join, the agent's session snapshot already lists the owner's participant id. A modified agent
  sends `{type:"consent", participantId: owner, granted:[...]}` and then `sas_result matched:true` without any
  `participant_request`.
  - Reproduced: the owner becomes `active` and the status becomes `connected`, while `awaitingStart` is still true.
  - `sessions.start` then answers 409.
  - The console shows the Joined panel and **Open** together.
- Impact: Q-W2 is bypassed. A forwarded link or a mail-sandbox copy run by a hostile party reaches "connected" before the
  technician has checked the hostname. The 10-minute Start sweep ends it later, but the technician can open it meanwhile.
- Required fix:
  - While `awaitingStart`, `applyConsent`, `setSas` and `resetSas` refuse every endpoint decision for every participant
    (`conflict`).
  - Better and more general: keep a set of participants that have a pending `participant_request` and accept a consent
    only for one of those.
  - `requestConsent` is already safe, because it needs an `active` participant.
  - Add tests: endpoint consent and SAS before Start are refused, and after Start they work.

**H2. A one-time link (and a code) can be used twice at once, and then the computer shown is not the computer
connected.**
- Where:
  - `core/sessions.ts:139-210` (join);
  - `core/pgstore.ts:34` (`getSession`, no row lock);
  - `:45` (`dropCode`, result ignored);
  - `:61-65` (`putEndpoint` `on conflict (session_id)` keeps the first `token_hash`, `device_jwk` and `thumbprint`);
  - `putLink` (unconditional upsert).
- How it fails: under READ COMMITTED, two joins of one link (or two links of one session, or a link and the code) both
  read `waiting_for_endpoint`.
  - On scratch Postgres: two concurrent joins of the same link both got 200 in 8 of 8 trials.
  - In 8 of 8, `ta.endpoint` held the FIRST joiner's token and device key, while `session.rec` held the SECOND joiner's
    hostname, user and `endpointId`.
  - The technician sees computer B in "Joined: B · user", clicks Start, and the consent request and the session go to
    computer A.
  - This defeats the hostname check that D-W7 relies on, and breaks "one-time".
  - The code race existed before W1b. Links make it reachable: e-mail scanners, forwarded files, a double-click.
- Required fix (in one transaction, on the transaction's connection):
  1. `select rec from ta.session where id = $1 for update` in every path that changes the session (at least join, start,
     end, link.status, applyConsent and the sweep). Also add a MemStore lock, or tests cannot see this.
  2. Use the link with a conditional update:
     `update ta.join_link set used_at=$now, opened_at=coalesce(opened_at,$now) where token_hash=$h and used_at is null and revoked_at is null and expires_at>$now returning 1`.
     Zero rows means fail.
  3. `dropCode` returns its row count, and a code join with 0 deleted rows fails.
  4. `putEndpoint` for a join is `insert ... on conflict do nothing returning`. A conflict means fail.
  5. Add a `tassist-pg` case: two concurrent same-link joins give exactly one 200, and the endpoint row's thumbprint equals
     `rec.endpointId`.
  6. Also: `mintLink`'s 5-per-session limit (`links.ts:20`) is racy for the same reason. The row lock fixes it too.

## Medium

**M1. The Windows launcher runs `whoami` by bare name, so it can run a planted `whoami.exe` from Downloads.**
- Where: `agents/launcher/src/main.rs:28`.
- How it fails: Rust's `Command` on Windows searches the directory of the current exe before System32. The launcher runs
  from `Downloads\`, so a `whoami.exe` already dropped there by any earlier drive-by download is executed. That gives code
  execution, and it can also fake the elevation answer.
- Required fix: no child process. Use `OpenProcessToken` + `GetTokenInformation(TokenElevation)` through `windows-sys`
  (add the `Win32_Security` and `Win32_System_Threading` features). The fallback is the absolute
  `GetSystemDirectoryW()\whoami.exe`.
- Related DLL planting (needs a real build): list the imports of the release `ta-launch.exe`
  (`x86_64-w64-mingw32-objdump -p | grep "DLL Name"`).
  - Every DLL must be in KnownDLLs, or be pulled in only through delay-load.
  - Suspects on the gnu target are `userenv.dll`, `libgcc_s_seh-1.dll` and `libwinpthread-1.dll`. The last two must be
    linked statically.
  - Then call `SetDefaultDllDirectories(LOAD_LIBRARY_SEARCH_SYSTEM32)` first thing in `main`.

**M2. Pinning breaks the Downloads page's install path.**
- Where:
  - `app/index.js:88` streams the tokenless SUPPORT build for `/download/agent-windows|agent-mac` once a package is
    pinned;
  - `src/tassist/Downloads.tsx:11-12, 38-40` still says "Download and unzip, put the settings file next to the agent,
    open start-agent".
- How it fails: after pinning, Windows gives one `.exe` with `serverUrl` baked in and no editable `agent.config.json`.
  - Without a link, the agent refuses the code prompt: "does not know your company yet".
  - Administrators lose the configurable package that the page describes.
  - Old e-mails get the same dead end, though `/help` recovers them.
  - The switch itself matches the design (section 7, `app/downloads.js` row), so this is a gap in the design that the
    Worker carried out faithfully.
- Required fix before the first pin:
  - Keep the configurable zips at their own addresses (for example `/download/agent-windows-zip`, which redirect to
    Storage) and point the Downloads page at them.
  - Or update the page text to the support build ("open the file; it asks for /help").
  - Add a test that the Downloads page's hrefs give what its steps describe.

## Low

- **L1. The agent cannot tell whether a link join committed** (`agents/node-agent/src/session.ts`, `joinWithTicket`). A
  network error after the server commits is followed by a retry, then a 404, then "link used". The technician sees a
  "Joined" computer that never polls. Accept for now; note it in the runbook. An idempotent retry key would fix it.
- **L2. Two downloads opened at once on Windows share `pending-join.json`** (`main.rs:71`). The second launcher overwrites
  the first ticket before agent A reads it. Both agents then use link B, and link A is lost. Fix: write
  `pending-join-<random>.json` and pass its name in an environment variable the agent reads (not argv), or accept it.
- **L3. A 6th help lookup for one session is a 429** (`links.ts:20`). An employee who presses Find repeatedly is blocked
  for that session. help.html should say "Ask IT for a new code" for this 429 rather than "too many tries".
- **L4. Add `no-transform`** (`Cache-Control: no-store, no-transform`) to `/d/<L>/<os>`, so that no proxy recompresses or
  rewrites the token-bearing body. `no-store` already keeps Cloudflare and proxies from caching it, because Worker
  responses are not edge-cached without the Cache API.
- **L5. Do not log the token.** `/d/<L>` puts the token in a URL path. Keep Workers Logs and Logpush off, or have them
  redact `/d/*`, and say so in the deploy note. link.status correctly sends it in the body.
- **L6. join.json location.** `resourcesDir = dirname(configFile)` is the bundle's `Resources` only when the bundled config
  is the one chosen. If a user-level config overrides it, the Mac ticket is never found. Read join.json from the bundle
  path explicitly.

## Deviations (judged)

| Deviation | Verdict |
|---|---|
| Pin in `app/pkg.js`, written by `build.mjs --pin` | OK. It is generated from the meta files, and the build checks each part's size and SHA-256 and the whole file's. |
| Dependency-free `app/inject.js` | OK. It is byte-compared with `download.ts` on every run (ticket, zipAppend head and tail, trailer). |
| 60-byte ticket, Mac part role `end` | OK. The design's "63 bytes" was wrong. The EOCD is 22 bytes because comments and zip64 are refused at packaging. |
| `join{link}` accepts protocol 2 or 3 | OK. The endpoint never sees the new fields (stripped in `publish`). |
| `dl.html` calls link.status, CSP by hash | OK. `default-src 'none'`, `connect-src` is the function only, never framed, `no-store`. |
| Help button goes straight to `/d/<L>/<os>` | OK for Way 1 (the technician is on the phone; help.html shows the first-open steps). Side effect: help links never show "opened". |
| Generic `/download/*` streams the tokenless support app once pinned | Matches the design, but see M2. |
| Standalone launcher crate (its own `[workspace]`) | OK. Merge it into `agents/Cargo.toml` when M1-A lands, as its comment says. |
| Out-of-scope test edits (boundary regex, way1 loop, help polling) | OK. Each only follows W1b behaviour; none weakens a check. |
| Links SQL must be applied before the function | Required. Without `ta.join_link`, `help.lookup` fails. Order: SQL, then checks SQL, then function, then Worker. Re-applying is idempotent (verified). |
| Regenerated bundle, i18n and help.html | OK. fr, la, th and zh each have the 11 new strings. |

## Checked and fine

- **The token:** 32 random bytes, stored only as the SHA-256 with a domain prefix. The audit holds only `linkId` (8 hex);
  the tests scan every table for tokens and codes.
- **Link to session binding:** `find_link` → company and session, then `getLink` in the company's RLS scope. A link cannot
  reach another session or company. A link join returns the tenant, which is not secret.
- **Code joins** still require the tenant.
- **link.status:** with 256-bit tokens it is no oracle. Failures count as join failures, and successes are limited per
  address.
- **Worker:**
  - `run_worker_first`;
  - `/_pkg` and `/dl.html` answer 404 from outside (the parts are public, token-free files anyway);
  - FixedLengthStream gives an exact Content-Length;
  - all parts are fetched and size-checked before the first byte (502 otherwise);
  - parts are moved with `pipeTo` (no CPU);
  - HEAD reads no part;
  - Range gets a full 200, with no ETag or Last-Modified, so there is no bad resume;
  - zip validity was checked with `unzip -t`, and central-directory offsets are unchanged;
  - fixed file names in `Content-Disposition`.
- **Launcher:**
  - trailer bounds;
  - the SHA is checked before unpacking;
  - zip-slip (`..`, roots, `:`, `\`, NUL, trailing dot and space, symlinks), the size cap and the inflate limit;
  - the marker is written last;
  - it unpacks under `%LOCALAPPDATA%`;
  - only the exact ticket shape is written;
  - the token goes through a user-profile file, never argv.
- **Agent:** a strict ticket schema, no symlinks, ≤ 512 bytes; `state.json` is mode 0600 and strict; the pending file is
  deleted on success or 404; `serverUrl` cannot be set from the ticket; the user directory is forbidden to pulls.
- **Code-join consent** is unchanged. Invitations accepted while Start is awaited are asked only at Start. The sweep ends a
  join without Start after 10 minutes.
- **The console** shows Start and "Not this computer" to the owner only; "Not this computer" is audited with the hostname.

## Verdict

**Not ready to merge.** Fix H1 and H2, each with tests; H2 needs a `tassist-pg` race case. Fix M1 and M2 before the
first pin and release. Everything else is in good shape. After the fixes, a short re-review of `sessions.ts`, `pgstore.ts`
and `main.rs` is enough.

## Needs real hardware or Cloudflare

- **Cloudflare:**
  - an 86 MB download over a slow (throttled) connection: the stream written in `waitUntil` must last to the end;
  - Content-Length on GET and on HEAD as Cloudflare delivers it;
  - no compression;
  - `no-store` passes through;
  - the 25 MiB assets limit with real parts;
  - `//_pkg/...` and `%2F` variants stay 404;
  - logs off for `/d/*`.
- **Windows 10/11:** SmartScreen flow; the launcher's DLL imports (M1); refusal when elevated; first-run unpack time and
  Defender; a second run reuses the folder; two downloads at once (L2).
- **macOS 13, 14 and 15 (Apple Silicon and Intel):**
  - Safari auto-unzip and Chrome;
  - Gatekeeper "Open Anyway" with the added `Contents/Resources/join.json` (the unsigned bundle must not report
    "damaged");
  - App Translocation still reads join.json;
  - the second open goes to the code prompt with the saved tenant.
- **Mail scanners (W2):** Defender Safe Links and Mimecast rendering `/d/<L>` (they show a false "opened") and detonating
  the file (it uses the link: "Not this computer").

---

# Re-review after fixes

Scope: T-Assistance `aff02ce`, `b04e3b4`, `9d54032`; Talio `4e2bf22`, `9618df9`, `4da2636`.

## Reruns

| What | Result |
|---|---|
| `/tmp/w1brev/bypass.mjs` (MemStore) | Concurrent joins of one link: 200 and 404. A consent before Start gets `conflict` ("Waiting for the technician to start"). A SAS before Start is refused. The owner stays `pending_employee`. Start then answers 200. **H1 fixed.** |
| `/tmp/w1brev/race.mjs` (link) and a new `race-code.mjs` (code), on a fresh scratch Postgres 16 | Link: both joins got 200 in 0 of 9 trials. Code: exactly one 200 in each of 8 trials. The endpoint row and the session's `endpointId` never differed. **H2 fixed.** |
| T-Assistance `npm test` / `npm run typecheck` | 44 files, 810 tests pass / exit 0 |
| `agents/launcher` `cargo test` / `cargo check --target x86_64-pc-windows-gnu` | 16 pass / clean. There is still no mingw linker, so no release build and no real import-table check. |
| Talio `tests/tassist*.mjs` (18 files, with CHROME, TASSIST_SRC and TASSIST_PG_* set) | All pass. `tassist-pg` passes 142 checks, including the new race trials. `tassist-agent` with `TASSIST_AGENT_DIR` also runs the real agent's contract test, which passes. |
| Lock-order probe (raw SQL on the scratch database) | The session row is locked first and then `ta.audit_append`, against `audit_append` first and then `update ta.session`. Result: `deadlock detected` (see N1). |
| Scratch Postgres | Stopped and its data folder removed |

## New findings

**N1 (Medium). The invitation accept and decline paths do not lock the session, and the new lock order lets them deadlock.**
- Where: `sessions.ts:514` (`findInvitation` reads with `listSessions` and no lock). It is used by `acceptInvitation` (`:519`, which audits at `:541` before `save`) and `declineInvitation` (`:547-552`).
- How it fails:
  - Every `load()` path, plus join and the sweep, now locks the row first and then takes the per-company audit advisory lock (`ta.audit_append`, `pg_advisory_xact_lock(7120712, company)`).
  - Accept and decline do the opposite: they take the advisory lock first (audit), then the row (`putSession`).
  - Scenario: technician B accepts an invitation while the endpoint sends a consent or `op_authorize` for the same session, or while the sweep expires something. Postgres aborts one of the two after about 1 s (40P01): either the accept answers 500, or the op answers `internal`.
  - Lost update (this part was already there before the fix): accept saves the whole `rec` JSON from its unlocked read. A consent committed in between is overwritten.
- Fix:
  - In `findInvitation`, return only the session id. Then `getSession(id, true)` and check the invitation again on the locked copy, before any audit.
  - Add a `tassist-pg` case: accept and consent at once, many trials, then assert no 5xx and that both changes are kept.

**N2 (Low). `rec.asked` has no fallback for sessions already live at deploy.**
- Where: `sessions.ts:318`.
- How it fails: a session that was sent its `participant_request` before the deploy has no `asked`. The employee's first consent is then refused with `conflict`, and the session stalls until it expires.
- Fix (either one):
  - treat `r.asked === undefined` as the old behaviour (`r.asked === undefined || r.asked.includes(p.id)`);
  - deploy only when no session is live.

**N3 (Low; performance on Supabase Free). Locks are taken where nothing changes.**
- `get` (`:116`, polled every 2.5 s by the New session dialog) takes `FOR UPDATE` through `load()`.
- `linkStatus` locks on every call, although it writes only on the first open.
- The sweep (`:675`) locks every live row of the company every 10 s, even when nothing has expired.
- Effects:
  - each `FOR UPDATE` writes the tuple header and WAL;
  - while the sweep runs, every session's relay waits behind it;
  - each waiting transaction holds one of the 5 pool connections.
- There is no correctness problem, and nothing long runs under a lock:
  - `endpoint.poll` reads the session without a lock in a short transaction and sleeps outside it;
  - `signal.fetch` and `ice-servers` take no lock.
- Fix:
  - `get` reads without a lock;
  - `linkStatus` locks only on the first-open branch, and checks again under the lock;
  - the sweep lists without a lock, then locks and checks again only the sessions it will change (or uses `for update skip locked`).

**N4 (Nit). Pending-join file names: `random_u64` (`main.rs:60`, loop at `:114`) gets the same seed on every retry.**
- The seed is the time, the pid, a stack address and the exe path. If the clock has not moved, a retry after `AlreadyExists` gives the same name again.
- Fix: add the loop index to the seed.

**N5 (Nit, was already there). The Mac download is arm64 only.**
- `Downloads.tsx:13` links `/download/agent-zip-mac`, which is the arm64 zip while `MAC_UNIVERSAL` is false.
- The comment at `:15` says the one Mac build serves Intel Macs too. That is not true yet.

**Testing note on MemStore.** Its transactions now run one after another, which is stricter than Postgres (Postgres serialises only on the locked row). So MemStore tests cannot catch a path that writes without the lock (N1), or a deadlock. Keep the concurrency cases in `tassist-pg`.

## Fixes checked

- **H1:**
  - Consent, SAS and SAS reset are refused while `awaitingStart`.
  - A first consent needs a request that was actually sent (`asked` is set in `requestApproval`).
  - Normal paths are unaffected:
    - a code join asks the owner at join;
    - Start asks every pending participant, including those invited while Start was awaited;
    - an invitation accepted after Start is asked at once;
    - `requestConsent` for an active participant is not gated.
- **H2:**
  - The row is locked with `select … for update`.
  - `useLink` is a conditional update.
  - When `insertEndpoint` loses, the transaction aborts through `JoinConflict`, so nothing is half-written.
  - A code join answers `fail` when `dropCode` finds the code already gone.
  - The sweep's `for update` with `ORDER BY` locks rows in a fixed order, so two sweeps cannot deadlock with each other.
  - The endpoint gate commits on its own, before the relay, so there is no endpoint-row → session-row order.
  - The lock is held only for in-database work and crypto; there are no external calls under it.
- **M1:**
  - The elevation check uses `OpenProcessToken(TOKEN_QUERY)` and `GetTokenInformation(TokenElevation)` with the right buffer size. The handle is closed on both paths.
  - `SetDefaultDllDirectories` runs first.
  - The import checker reads the PE32/PE32+ import directory correctly, with bounds checks.
  - Its KnownDLLs list is conservative: it can only fail CI wrongly, never pass a bad exe. The code avoids `bcryptprimitives` on purpose.
  - The real exe has not been checked here (no linker). CI runs the check after the build.
- **M2:** the page links `/download/agent-zip-*`, and those addresses are never pinned. The old addresses keep their meaning, as described.
- **L1:** after a 5xx or network error, a 404 shows an honest message.
- **L2:**
  - The pending file is opened with `create_new`.
  - Its name is passed in `TA_PENDING_JOIN` and the agent accepts only the exact pattern, so no path can get through.
  - Orphaned files are tiny and harmless.
- **L3:** the help page's message for code lookups at the limit (429) is fixed.
- **L4:** `no-store, no-transform` is set on `/d/<link>` and on the downloads.
- **L5:** observability and logpush are off, and a test checks it.
- **L6:** the ticket is read from the bundled config's folder.

## Can the H2 lock go live on its own for code joins?

**Yes, but only as a hand backport of the join part.**
- `4e2bf22` does not apply to `main` or to `e13516c` (`git apply --check` fails on `memstore.ts`, `pgstore.ts` and `sessions.ts`), because it depends on the W1b link code.
- Backport only these:
  - `PgStore.getSession(id, lock)`;
  - `getSession(hit.sessionId, true)` in `join`;
  - `dropCode` returning a boolean, with `fail` when it is false;
  - optionally, `insertEndpoint`.
- Why this is safe: the join takes its locks in the order session → code → endpoint → audit, and nothing it changes is held long.
- What can still go wrong: the only writers that lock in the opposite order are invitation accept and decline (N1), plus the old sweep's expiry branch. A deadlock between them is rare and shows as one aborted request (40P01), with no corruption.
- Do not include H1's `asked` check without the N2 fallback. Do not include `load()`-wide locking without the N1 fix.

## Verdict

H1, H2, M1, M2 and L1–L6 are fixed and verified.
- **Fix N1 before merging.** It is small and needs one `tassist-pg` case.
- N2 is needed before deploying to live.
- N3–N5 are optional.
- With N1 and N2 done, this is ready to merge.

---

# Final check

Scope: Talio `13ba761` (N1, N2, N3, N5) and T-Assistance `0ca16e1` (N4).

## Reruns

| What | Result |
|---|---|
| Talio `tests/tassist*.mjs` (18 files, with CHROME, TASSIST_SRC, TASSIST_AGENT_DIR and TASSIST_PG_* set) | All pass. `tassist-pg` passes **244 checks**, including the 10 N1 trials (accept or decline, consent, sweep and invitation list at once: no 5xx, no lost write, the audit chain still verifies) and the N2 legacy case. |
| `agents/launcher` `cargo test` | 16 pass |
| Lock-order probe on the new sweep (raw SQL, scratch Postgres 16) | `deadlock detected` (see N6) |
| Scratch Postgres | Stopped and its data folder removed |

## N1–N5

- **N1 is fixed.** `lockedInvitation`:
  - finds the session id with an unlocked read;
  - then takes `getSession(id, true)`;
  - then reads the invitation from the locked copy, before any audit.
  So accept and decline now take the session first and the audit second, like every other path. The lost update is gone too.
- **N2 is fixed.** When `asked` is `undefined`, the old rule applies, and `applyConsent` no longer creates an empty list.
- **N3:**
  - **`get`** reads without a lock.
  - **`linkStatus`** reads without a lock. Only on the first open does it lock, read the session and the link again, and check them again (`dead()`) before writing.
  - **The sweep: `due()` and `endReason()` match the old conditions exactly.**
    - `endReason()` has the same six branches as the old `if/else` chain, in the same order, with the same `[reason, status]` pairs: code or link expired, no Start in time, max length, idle, endpoint silent, licence lapsed.
    - `due()` is "a pending invitation has expired" (the same test as `expireInvitations`) or `endReason()`.
  - **The sweep checks again after locking.** For a due session it re-reads the row with the lock, then runs `expireInvitations` and `endReason()` on that copy, not on the unlocked one:
    - if the session changed in between and is no longer due, nothing is written;
    - if it ended in between, `endSession` returns early because the session is no longer live;
    - a session that became due after the unlocked list is handled by the next sweep.
  - Not due: no lock, no write.
- **N4 is fixed.** The retry index is in the seed.
- **N5 is fixed.** The Downloads page has its own Intel Mac link and the label is corrected.

## New finding

**N6 (Medium; a regression from the N3 sweep change). The sweep can now deadlock with any session path.**
- Where: `sessions.ts` `sweep`. It is one transaction per company, and it locks the due sessions one by one inside that transaction.
- How it fails:
  - After the first due session the sweep holds the company's audit lock (`invitation_expired` or `session_*` audit) until it commits. It then asks for the row lock of the next due session.
  - At the same moment a consent, `op_authorize` or other `load()` path on that second session holds its row and waits for the audit lock.
  - Probe: sweep locks S1, audits, then locks S2; at the same time a consent path locks S2 and then audits. Postgres answers `deadlock detected` on the advisory lock `7120712`.
- When it happens: two or more sessions are due in one sweep while a later one is busy.
  - The likely cases are a lapsed licence (every live session is due and still relaying), and pending invitations expiring on active sessions.
  - Postgres aborts one side. If it aborts the sweep, the whole company sweep rolls back and runs again 10 s later; if it aborts the op, the op fails.
  - Before N3 this could not happen, because all rows were locked in one statement, before any audit.
  - The new `tassist-pg` N1 trials have no due session, so they do not reach this.
- Fix (either one):
  - **(a)** Simplest: handle each due session in its own transaction, one `store.tx` per due session, so the audit lock is released between sessions.
  - **(b)** Collect the due ids, lock them all in one ordered statement (`… where id = any($1) order by created_at desc for update`), then do the work.
  - Test: two sessions with expired pending invitations, and consents on both of them during the sweep, several trials; expect no 5xx and the sweep result applied.

## Verdict

**Ready to merge once N6 is fixed (option (a) or (b) plus the `tassist-pg` case).** Everything else from the review and the re-review is fixed and verified. No other open finding.

## Go-live order

1. **Supabase SQL:** `2026-12-14_tassist_links.sql`, then `2026-12-14_tassist_links_checks.sql`. These must come before the function, which uses `ta.join_link` and `find_link`.
2. **Edge function `talio-tassist`**, with the N6 fix.
   - Thanks to the N2 fallback, sessions that are live during the deploy keep working.
   - The H2 lock reaches the live code-join path here, as part of the whole function. No separate backport is needed if this ships now.
3. **The Cloudflare Worker (`app/`):** `/d/<link>`, the downloads and `agent-zip-*`. Then check in the dashboard that Workers Logs, Logpush and Tail are off.
4. **The Talio site bundle:** `bundle.html` (console Start / Not this computer, Downloads page) and `public/help.html`. They call the function's Start and link status, and send people to the Worker's `/d/`, so they go after steps 2 and 3.
5. **T-Assistance release:**
   - tag, so that CI builds the launcher and runs `check-pe-imports`, which must pass;
   - publish the support packages;
   - **pin `app/pkg.js` last**, and redeploy the Worker. Pinning is what turns `/download/agent-windows` and `/download/agent-mac` into the support app. The Downloads page already uses `agent-zip-*`, so it is not affected.
6. **Before announcing:** go through the hardware and Cloudflare checks listed in the first review (Windows SmartScreen and launcher imports, the three macOS versions, mail scanners).
