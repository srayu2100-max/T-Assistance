# V1 fixes: end-to-end audit with a real browser, a real agent and real WebRTC

Branch `feature/v1-features` at 271bb1c (PR #1). Written by the advisor. This is a fix plan for the worker.
No product code was changed for it. Unit tests, typecheck and build passed before this audit, but they run
the browser side with mocks and polyfills. This audit runs the actual system: the session service in dev
mode, the console and web endpoint on their Vite dev servers, headless Google Chrome 158 driven by
Playwright, and the Node agent as a non-root user over real node-datachannel WebRTC.

Summary: **1 Critical, 1 High, 4 Medium, 9 Low.** The Critical item is that the technician console, run
the way the README says, never connects to a live session. React StrictMode double-mounts the live
connection, and the connection code mixes up its two sockets. Once that is worked around, everything the
README describes works for real: the agent session, the web endpoint, sharing and audit.

---

## 1. What I ran (reproducible)

All throwaway files are in `/tmp/ta-e2e/` (outside the repo).

```sh
# 0. Environment: Node 22.23.5, npm 10.9.9, /usr/bin/google-chrome = Chrome for Testing 158.
cd /home/claude/t-assistance && npm install            # already installed; node-datachannel 0.33.7 prebuilt loads
node -e "import('node-datachannel').then(m=>{new m.PeerConnection('a',{iceServers:[]}).close();console.log('ok')})"

# 1. Service in dev mode, exactly .env.example with AUTH_MODE=dev. The audit path was moved to /tmp
#    only to keep the repo clean; see L7.
sed 's/^AUTH_MODE=oidc/AUTH_MODE=dev/' .env.example > /tmp/ta-e2e/env.dev
sed -i 's#^AUDIT_LOG_PATH=.*#AUDIT_LOG_PATH=/tmp/ta-e2e/data/audit.jsonl#' /tmp/ta-e2e/env.dev
(cd services/session-service && npx tsx --env-file=/tmp/ta-e2e/env.dev src/index.ts)   # = npm run dev:service
npm run dev:console        # :5173
npm run dev:web-endpoint   # :5174

# 2. Browser driver
cd /tmp/ta-e2e && npm i playwright-core     # chromium.launch({ executablePath: '/usr/bin/google-chrome', headless: true,
#   args: ['--use-fake-ui-for-media-stream','--use-fake-device-for-media-stream','--auto-select-desktop-capture-source=Entire'] })

# 3. Agent: it refuses root (correctly), and this container runs as root, so a normal user is created.
useradd -m emp
runuser -u emp -- env HOME=/home/emp TASSIST_DEV=1 TASSIST_SERVER_URL=http://localhost:8080 npm run dev:agent
#   The Playwright scripts spawn this with piped stdin and answer its prompts (code, consent, SAS, file approvals).

# 4. Scripts (each logs to /tmp/ta-e2e/run.log; screenshots go to /tmp/ta-e2e/shots/)
node t1.mjs / t2.mjs        # console as shipped (StrictMode): live session fails -> C1
node t4.mjs [--strict]      # console + real agent: SAS, sysinfo, shell, cancel, push, pull, chat, revoke, end
node t5.mjs                 # console + web endpoint: generateCertificate, consent, SAS, screen, chat, stop, end
node t6.mjs                 # bob + carol + agent: invite, accept, employee approves carol, SAS, transfer, remove
node t7.mjs                 # auditor (dave): audit search, filters, verify; technician gets 403 on /audit
node t8.mjs                 # web endpoint: wrong SAS, then recovery with a fresh round
node t9.mjs                 # service outage of 45 s with the console open (production build via vite preview)
npm audit; npm ls vite esbuild
```

To get past C1 and test everything behind it, the scripts rewrite `/src/main.tsx` in the browser through
`context.route()` (`StrictMode` → `Fragment`). I also built the console with
`vite build --outDir /tmp/ta-e2e/console-dist` and served it with `vite preview` on :4173, which needed
`ALLOWED_ORIGINS` to include :4173. The production bundle connects without the workaround, which confirms
that StrictMode triggers C1.

---

## 2. Findings (by severity)

### Critical

| ID | Area | What is broken |
| --- | --- | --- |
| **C1** | Console, live session (`apps/console/src/live.ts`, `pages/LiveSession.tsx`, `main.tsx`) | In `npm run dev:console` (the README path and every manual pre-release check), opening any session leaves the page stuck at "Connecting..." with the error **"invalid message"**. The technician never joins, no SAS appears, all tools stay locked, and the owner sees **Leave** instead of **End session**. |

- **Reproduction:** sign in as bob → Create session and code → Open session. `t1.mjs`, screenshot
  `shots/03-live-waiting.png`, frames from `t2.mjs`:
  ```
  POST /auth/ws-ticket   (x2)
  RECV challenge (socket 1)    RECV challenge (socket 2)
  SENT {"type":"hello","as":"technician","sessionId":"…","ticket":""}
  RECV {"type":"error","code":"bad_request","message":"invalid message"}
  ```
  With the agent attached (`t4.mjs --strict`), the employee approves, but the console never shows a SAS
  (`STEP FAIL: sas shown`).
- **Cause:** `<StrictMode>` runs effects twice. `useMemo` builds one `LiveConnection`, and then
  `start()`, `close()` and `start()` run on it. `close()` sets `stopped=true`, but this run's `ws` is not
  open yet, so nothing is closed. Both `connectSignal()` calls then fetch a ticket and open a socket.
  `pendingTicket` is one shared field, and `send()` always writes to `this.ws` (the latest socket),
  whichever socket received the challenge. The first challenge spends the ticket on the second socket
  while it is still CONNECTING, so the send is dropped. The second challenge then sends `ticket:""`. The
  first socket stays open (leaked), and `stopped=true` disables all later retries. In production, without
  StrictMode, it works (verified on :4173). The protocol handling is still fragile, though, because any
  overlapping `connectSignal()` would hit the same bug.
- **Required fix:**
  1. Bind each ticket to its socket: `const ticket = …; ws.onmessage` answers `challenge` on **that** `ws`
     with **that** ticket (a closure), never through `this.ws` or a shared field.
  2. Use an attempt token or `AbortController` per `start()`. `close()` closes or aborts any socket still
     being created, and a stale attempt closes its socket as soon as it opens.
  3. Create the `LiveConnection` inside the effect (or `useRef` plus a create-in-effect pattern), so that
     the StrictMode remount yields a fresh, non-stopped instance.
  4. Fix C1's sibling **M4** (chat handlers) at the same time.
- **Acceptance:**
  - A unit test with a fake WebSocket: two overlapping `start()` calls with `close()` in between send
    exactly one `hello`, on the open socket, with a non-empty ticket. The stale socket gets closed.
  - The e2e test `console-agent.spec` (section 5) runs against the **dev server with StrictMode on**,
    with no route rewriting, and reaches "This connection is verified".

### High

| ID | Area | What is broken |
| --- | --- | --- |
| **H1** | Deployment of the console and web endpoint | Nothing serves the built apps, and the README only covers dev. Both apps require the API on the **same origin**: relative `fetch`, `/signal` derived from `location`, a `SameSite=Strict` (`__Host-`) cookie, and `ALLOWED_ORIGINS`. Both build to `/`, so they cannot share a host without a base path. There is no proxy config in `infra/`. A production deployment following the docs is not possible. |

- **Reproduction:** `grep -n static services/session-service/src/app.ts` finds nothing. The README covers
  only `vite` dev servers. I had to add `:4173` to `ALLOWED_ORIGINS` and use `vite preview`'s inherited
  proxy to run the built console at all.
- **Required fix:** pick one option and document it.
  - **(a) Preferred.** The service serves `apps/console/dist` at `/` and `apps/web-endpoint/dist` at
    `/help/` (Vite `base: '/help/'`, with the web endpoint's `baseUrl` staying `""`). Use
    `express.static` with `index.html` fallback only for non-API paths, keep the existing CSP and security
    headers, and set `immutable` cache only for hashed assets.
  - **(b)** An `infra/reverse-proxy/` example (nginx or Caddy) that routes `/auth /sessions /invitations
    /directory /audit /signal` (with WebSocket upgrade) to the service, plus a README "Production" section.

  Either way, `ALLOWED_ORIGINS` in the docs must equal the public origin(s).
- **Acceptance:** an e2e project `prod` that runs `npm run build`, starts the service with the built assets
  in dev auth mode (or the proxy), and runs the console smoke test (sign in, create session, live page
  shows the join code) against that single origin.

### Medium

| ID | Area | What is broken |
| --- | --- | --- |
| **M1** | Console reconnect (`live.ts` `scheduleRetry`) | The console gives up for good after 5 failures (about 31 s), with no UI change. During a 45 s service outage the page showed **"Request failed (500)"** (the Vite proxy's error, shown raw) and **"Connection to the server lost. Trying again..."** for good. When the service came back, it never tried again. Only one `/signal` socket was ever opened: retries failed at `POST /auth/ws-ticket`, and `retries >= 5` then stopped them. There is no manual retry button. (This was the "console reconnect back-off untested" item; it is now tested, and it fails.) |
| **M2** | Web endpoint stop sharing (`apps/web-endpoint/src/endpoint.ts` `stopSharing`; console `LiveSession` `ScreenView`) | After the employee clicks **Stop sharing**, the console keeps the `<video>` with the frozen last frame and still says **"Allowed now: View screen, Chat"**. The participant chips correctly show only Chat. README manual check step 5 ("the console's video stops") fails. |
| **M3** | Dev dependencies (`npm audit`) | Two findings: esbuild ≤0.24.2 (moderate, GHSA-67mh-4wv8-2f99) and vite ≤6.4.3 (high). Both come from `vite@5.4.21` in `apps/console` and `apps/web-endpoint`. The tree is also **invalid**: `npm ls vite` reports `vite@8.4.2 invalid: "^4.2.0 \|\| ^5.0.0 \|\| ^6.0.0 \|\| ^7.0.0" from @vitejs/plugin-react`. vitest 5 already pulls Vite 8 into the root, so plugin-react 4.7 resolves against a Vite it does not support. |
| **M4** | Console chat (`components/ChatPanel.tsx`, `rtc-client` `onChat`/`onError`) | The handlers are only added (`push`) and never removed, and the effect has no cleanup. Under StrictMode (dev), and on any remount with the same client, each message will show twice once C1 is fixed. It also leaks handlers. |

**M1**
- **Reproduction:** `t9.mjs` (production bundle on :4173). Open a session, then run `svc.sh stop`, wait
  45 s, run `svc.sh start`, and watch for 30 s. Banners at t+75 s:
  `Request failed (500) | Connection to the server lost. Trying again...`, still with `ws=1`. Screenshot
  `shots/50-console-after-outage.png`.
- **Required fix:**
  - Retry without limit, with capped exponential back-off (1 s → 30 s) plus jitter.
  - Reset on `welcome`, and also retry on `online` and `visibilitychange` events.
  - Show a "Reconnect now" button.
  - Map HTTP errors to text: 401 → "Your sign-in expired. Sign in again" (with a link), 404 or 4410 →
    "This session no longer exists", 5xx or network → "Cannot reach the support server, retrying in N s".
  - Keep the 4401/4403 handling, but see L1.
- **Acceptance:**
  - A unit test with fake timers: 10 consecutive ticket failures, then success, gives exactly one `hello`
    and `signaling: "open"`. The delays are non-decreasing and capped at 30 s.
  - An e2e test (`console-reconnect.spec`, project `dev`): stop and restart the service. The console shows
    the "sign in again" message (dev secrets are ephemeral) within 35 s, never "Trying again..." forever.

**M2**
- **Reproduction:** `t5.mjs`, step `stop sharing`: `STEP FAIL: stop sharing: console still shows video`.
- **Required fix:**
  - In `stopSharing()`, after `replaceTrack(null)`, send `ctlSend(pid, {t:"caps", effective, sasConfirmed})`
    to every peer whose grant changed.
  - In the console, clear `screen` when `effective` drops `view`, and also on the remote track's
    `mute`/`ended` and on `RTCRtpReceiver` inactivity.
- **Acceptance:** in `web-endpoint.spec`, after Stop sharing the console shows "The employee has not started
  sharing their screen." and "Allowed now" no longer lists View screen, both within 5 s. The audit log has
  `consent_changed` without `view` (this part already works).

**M3**
- **Reproduction:** `npm audit` and `npm ls vite`.
- **Decision: upgrade now.** The dev server only binds localhost, but the esbuild issue lets any web page a
  developer opens read responses from the dev server. A Vite 8 copy is already in the tree, so this is an
  alignment, not a new dependency. Use `vite@^8` in both apps and `@vitejs/plugin-react@^6` in the
  console. Check its peers (`oxc-transform-react`, `@rolldown/plugin-babel`, `babel-plugin-react-compiler`)
  and install whichever ones are not optional. Then rerun build, typecheck, the console tests and the e2e
  suite.
- **Acceptance:** `npm audit` reports 0 vulnerabilities, `npm ls vite` has no `invalid`, and
  `npm run build` and `npm run e2e` pass.

**M4**
- **Required fix:** have `onChat`, `onError`, `onCaps`, `onTrack`, `onSas` and `onClose` return an
  unsubscribe function, and return it from the effect.
- **Acceptance:** a unit test where `onChat` returns an unsubscribe, and after calling it the handler is
  not called. The e2e chat step asserts the employee's message appears **exactly once** (`t4.mjs` already
  does this).

### Low

| ID | Area | What is wrong | Fix | Acceptance |
| --- | --- | --- | --- | --- |
| **L1** | Console, removed technician | After bob was removed, his page showed **"The server refused this connection. Sign in again."** plus **"Connection to the server lost. Trying again..."** plus a **Reconnect** button (`shots/24-bob-removed.png`). He is still signed in; he was removed. | Use a distinct close code or `session` snapshot: when my participant state is `removed`, `left` or `rejected`, show "You were removed from this session" (or "you left"), stop retries and hide Reconnect and the tools. | Extend `sharing.spec`: the removed technician sees "removed", with no Reconnect button. |
| **L2** | Web endpoint, SAS on console | The console never shows "The employee typed this code correctly" for **browser** sessions (`shots/13-console-web-verified.png`), although the participant panel says "code confirmed". The web endpoint always sends `sasConfirmed:false` and sends no `caps` after `confirmSas`. | After a match, send `caps {effective, sasConfirmed:true}` to that peer. | `web-endpoint.spec` asserts the verified text after the employee types the code. |
| **L3** | Console after a SAS mismatch | For a few seconds after a wrong code, the console still shows the **old** code as current, next to a Reconnect button (`t8.mjs`, `shots/40-console-after-wrong-sas.png`). It then retries automatically (verified: a fresh round, a new code, video recovers). A technician reading the stale code makes the employee fail the next round, and the second failure removes them. | Clear `sas` when the peer closes, and show "The code did not match; starting a new check..." until the new round's code arrives. | `web-endpoint.spec` wrong-code test: no `Security code` element until the new code differs from the old one. Then type it, and the video plays. |
| **L4** | Agent join prompt | An empty or mistyped code (`12`) ends the agent at once with exit code 1 ("That does not look like a join code"). | Re-prompt up to 3 times. A server 404 can also re-prompt. | Unit test on `TerminalUi`/`AgentSession` with scripted input `"", "12", "<valid>"`. |
| **L5** | Agent banner | Every banner change is printed twice in a row (see the agent output in `run.log`). | Dedupe identical consecutive banners, or print once per state change. | Scripted-UI unit test counts banner prints per change. |
| **L6** | Console invitations | The sent-invitation list shows the raw id `dev:carol - pending`, not the name. Invite caps default to Chat only, which is easy to miss: in my first `t6` run Carol could not use Shell for this reason. | Show `displayName`. Make the default caps visible, or default to the inviter's current session caps. | Covered in `sharing.spec`. |
| **L7** | Repo hygiene | The default `AUDIT_LOG_PATH=./data/audit.jsonl` resolves to `services/session-service/data/`, which is **not** in `.gitignore`. A developer's audit log, with names and command text, can be committed. | Add `data/` to `.gitignore`. In the README, say where the file lands (the workspace directory) and that `npm run audit:verify -- ./data/audit.jsonl` is relative to it. | `git check-ignore services/session-service/data/audit.jsonl` exits 0. |
| **L8** | Audit view | Results load only after **Search**. `type`, `from` and `to` are free text with no hint, so I typed `shell_exec_authorized` (the real type is `shell_command_authorized`) and got 0 rows without explanation. | Load the first page on mount. Make the type filter a select of the known event types, use `<input type="datetime-local">` for from and to, and show "0 records". | `audit.spec`: rows are visible without clicking; a select option filters. |
| **L9** | Console noise | Every page load logs `401 /auth/me` and `404 /favicon.ico` as console errors, in both apps. Harmless, but it hides real errors and breaks a "no console errors" e2e assertion. | Add favicons. Optionally make `/auth/me` answer `200 {user:null}`; otherwise the e2e allow-lists exactly this one 401. | The e2e fixture fails on any other console error. |

README corrections (part of L7 and H1): the README never says that the dev proxy target can be overridden
(`TASSIST_DEV_SERVER`), that the agent must run as a non-root user (containers and CI usually run as root,
and it refuses, as it should), or how to deploy the built apps (H1). Everything else in "Run it locally"
worked as written.

---

## 3. What works (verified for real)

All of the following used real Chrome 158 and real WebRTC. The agent side used node-datachannel 0.33.7
(prebuilt `linux-x64-gnu`, no compile), and the browser side used Chrome's own stack.

- **Service dev mode.** The warning banner prints, it binds `127.0.0.1:8080`, `/health` answers, and an
  empty `SESSION_SECRET` falls back to an ephemeral one as documented.
- **Console basics.** Dev login for all five users, role-based nav (the technician has no Audit tab and
  gets 403 on `/audit`; the auditor sees only Audit), the capability ceiling (alice: View and Chat only),
  session creation and the 9-digit join code. Sessions refresh every 5 s.
- **Agent end to end** (`t4.mjs`, all steps OK):
  - Join with the code, the verified identity prompt, per-capability consent, and "ask before each
    command".
  - **SAS** shown on the console and typed into the agent. The console reports "verified", and shell,
    files and sysinfo unlock only after that.
  - **System information** renders.
  - **Shell**: `echo …; id -un; echo err 1>&2` streams stdout and stderr, runs as `emp`, exits 0, and
    **Cancel** stops `sleep 30` (SIGTERM).
  - **File push**: 300 kB lands in `~/Downloads/T-Assistance/push.bin` with an identical SHA-256.
  - **File pull**: the two-step employee approval works, "Checksum verified", and the browser download
    matches.
  - **Chat** both ways, exactly once.
  - **revoke shell** in the agent locks the console's Shell tab.
  - **End session** from the console ends the agent with exit 0.
- **Web endpoint** (`t5.mjs`, `t8.mjs`):
  - **Real `RTCPeerConnection.generateCertificate`** (ECDSA P-256) returns a SHA-256 fingerprint.
  - The **commit-before-reveal** flow completes in Chrome: commit, offer, answer with a matching
    fingerprint, nonce, and the SAS on both sides.
  - The consent card shows the verified identity. The screen picker comes only after Allow, and the red
    banner "Your screen is shared with Bob (senior technician)" appears.
  - The console receives **1280×720 video** that is playing.
  - Chat works both ways, and End session gives "The session is over".
  - A **wrong SAS** closes the peer and a fresh round follows automatically, with a different code. Typing
    it restores the video.
- **Sharing** (`t6.mjs`, all steps OK):
  - bob invites carol through directory search, and carol sees the invitation and accepts.
  - The agent shows carol's verified identity and per-capability prompts, and carol gets her **own** SAS.
  - carol runs a shell command, and bob still works alongside her.
  - **Make owner** transfers ownership (carol gets End session, bob gets Leave).
  - carol **removes** bob: the agent says "no longer connected (removed)", and carol keeps working.
  - carol ends the session.
- **Audit**: about 100 records were written across all flows, with the expected event types
  (`shell_command_authorized/finished`, `file_*`, `sas_confirmed`, `consent_*`, `participant_*`,
  `ownership_transferred`, `chat_message`, `audit_read`). **Verify chain** gives "Chain intact: 98 records
  verified". The `userId`, `sessionId` and `from` filters work, as does **Load more**.

## 4. Cannot be verified in this environment

| Item | Why | What to do instead |
| --- | --- | --- |
| Real OIDC sign-in | There is no identity provider reachable from this container. | `oidc.ts` keeps its unit tests (mock IdP). Run one manual sign-in against the real IdP before release, with groups, the role map and `OIDC_REQUIRED_AMR=mfa`. |
| A real screen picker / real display | The machine is headless. The picker was auto-selected by `--auto-select-desktop-capture-source=Entire`, and the "screen" is Chrome's fake capture. The browser's own "Stop sharing" bar does not exist in headless mode. | Run the README manual check on a desktop with Chrome and Edge, including the browser's own stop button (`track.ended`). |
| TURN / corporate networks | There is no coturn here. All connections were host candidates on loopback. Note: `.env.example` sets `TURN_URLS` but no secret, so `/ice-servers` returns an empty list, which is fine for dev. | `docker compose up coturn`, then a test with `iceTransportPolicy: 'relay'` on a machine with Docker. |
| Windows and macOS agents (shell kinds, `taskkill`, Zone.Identifier, elevation check, N3) | Linux container only. | The manual Windows and macOS pass, a release blocker now that the user wants both platforms equally (section 7). |
| Edge, Firefox and Safari for the web endpoint | Only Chrome is installed. | Run the manual check in Edge. Firefox and Safari: `generateCertificate` with ECDSA and `getFingerprints()` must be checked; Safari is the most likely gap. |

---

## 5. The e2e workspace the worker should add

```
e2e/
  package.json            # "@t-assistance/e2e", devDeps: @playwright/test (no browser download)
  playwright.config.ts
  fixtures.ts             # page fixture that fails the test on console errors (allow-list: the one /auth/me 401)
  agent.ts                # spawns `npm run dev:agent` with piped stdin, expect(regex)/send(line) helpers
  specs/console-agent.spec.ts      # C1, M4: the t4 flow
  specs/web-endpoint.spec.ts       # M2, L2, L3: the t5 and t8 flows
  specs/sharing.spec.ts            # L1, L6: the t6 flow
  specs/audit.spec.ts              # L8: the t7 flow
  specs/console-reconnect.spec.ts  # M1: the t9 flow
  specs/prod-smoke.spec.ts         # H1
```

- **Root script:** `"e2e": "npm run test --workspace @t-assistance/e2e"`. Do not add it to `npm test`.
- **Chrome detection:** in `playwright.config.ts`, find Chrome via `PLAYWRIGHT_CHROME` or
  `/usr/bin/google-chrome`, `google-chrome-stable`, `chromium`, or the macOS and Windows default paths.
  If none is found, every spec calls `test.skip(true, 'no Chrome found')`. Use
  `use: { launchOptions: { executablePath, args: [the three fake-media flags] } }`.
- **`webServer` entries:**
  1. The service, with `AUTH_MODE=dev`, `AUDIT_LOG_PATH` in a temp directory and `PORT` 18080.
  2. The console, with `TASSIST_DEV_SERVER=http://127.0.0.1:18080` on port 15173.
  3. The web endpoint on 15174.
  4. `ALLOWED_ORIGINS` set to match.

  Use different ports so the suite does not collide with a developer's running instance (this needs
  `--port` passed through to Vite).
- **Agent specs:** the agent refuses root. If `process.getuid() === 0`, run it through
  `runuser -u $TASSIST_E2E_AGENT_USER`; if that variable is unset, `test.skip` with a clear reason. On a
  normal developer machine it just spawns.
- **No StrictMode workaround.** The specs must pass against the dev server as shipped. That is the C1 test.
- **CI:** an optional job on `ubuntu-latest` with `google-chrome-stable` (preinstalled on GitHub runners),
  as a non-root user.

## 6. Known open items: decisions

| Item | Decision | Reason |
| --- | --- | --- |
| **N3** Windows process tree (Job Object) | **Stays documented. Release blocker for Windows.** | It cannot be built or tested here. The user now wants Windows and Mac equally, and wants unattended access later, so this must be done before any Windows rollout. Preferred approach: a tiny signed helper (or `koffi` FFI) that creates a Job Object with `KILL_ON_JOB_CLOSE` and assigns the shell at spawn. Test it in the manual Windows pass with `start /b ping -t 127.0.0.1`. |
| **L1** offer and commit rate limit | **Fix now (milestone F4).** | It is small and safe here: a per-participant bucket in the hub for `commit_request`/`offer` (1 per 2 s, burst 2). The agent and web endpoint already ignore rounds inside `sasRoundMinGapMs`. Test: 10 offers in 1 s lead to at most 2 relayed and the rest answered with `rate_limited`, and the socket stays open below the invalid-message threshold. |
| **L9** streaming audit reads | **Fix now (F4).** | Every `GET /audit` and every **Verify chain** reads the whole file synchronously. Unattended access (v2) will multiply the volume. Read with a `readline` stream and stop after `limit` matches past `afterSeq`. Keep an in-memory `seq → byte offset` index built at startup and extended on append. Verify streams too. Test: a 200k-record file pages correctly, and `/health` keeps answering in under 50 ms during a query. |
| Console reconnect back-off | **Fix now. It was tested in this audit and fails (M1).** | See M1. |
| `op_refused` reporting (README TODO) | Stays v1.1. | It is not a bug in what v1 claims. |

## 7. Fix milestones (in order)

| # | Milestone | Contents | Done when |
| --- | --- | --- | --- |
| **F0** | e2e harness | The `e2e/` workspace from section 5, with the agent, web endpoint, sharing and audit flows. The console specs are expected to fail (C1). | `npm run e2e` runs, skips cleanly without Chrome, and the agent specs skip cleanly as root without `TASSIST_E2E_AGENT_USER`. |
| **F1** | C1 and M4 | Per-socket tickets, attempt tokens, the `LiveConnection` lifecycle, handler unsubscription. | The unit tests from C1 and M4 pass, and `console-agent.spec` and `sharing.spec` pass in dev with StrictMode on. |
| **F2** | Web endpoint correctness: M2, L2, L3 | Caps after stop-sharing and after SAS confirm; clear the stale SAS and the stale video. | `web-endpoint.spec` passes, including the wrong-code case. |
| **F3** | Reconnect and session-state UX: M1, L1 | Back-off, error mapping, Reconnect now, the removed and left states. | `console-reconnect.spec` and the unit test with fake timers pass. |
| **F4** | Hardening: L1 (offers), L9 (audit streaming) | As in section 6. | New service tests pass, and the full `npm test` is green. |
| **F5** | H1 deployment and M3 dependencies | Serve the built apps (or a proxy example) plus a README "Production" section. Vite 8 and plugin-react 6. | `prod-smoke.spec` passes, `npm audit` reports 0, `npm ls` has no `invalid`. |
| **F6** | Low polish: L4, L5, L6, L7, L8, L9, README | As in the Low table. | Each row's acceptance check passes. |

Then I re-run this audit (the same scripts, now as specs) before giving a verdict.

---

## 8. Gap analysis against the reference product

The user supplied screenshots of the remote support product their IT team uses today. Nothing identifying
from them (company, product, people, hostnames, addresses, URLs) is copied here; features are described
generically.

### 8.1 The fundamental difference

The reference sessions are **unattended**. A pinned agent runs permanently on company PCs ("pinned
client"). A technician picks the PC from an asset list and **jumps** in, with no per-session approval from
the person at the PC, and works on screen, shell, files, system info and registry, mostly with elevated
rights. **T-Assistance v1 is attended only.** Every session starts with a one-time code typed by the
employee. Every technician and every capability is approved on the employee's device. A typed SAS guards
against a swapped connection. The agent refuses to run as root or admin. Unattended access is explicitly
out of scope in `v1-features.md` section 9.

**User decision (received during this audit):** unattended access **yes**, for **company-managed PCs
only**. Next features: registry, a two-pane file manager with a transfer manager, full system info tabs,
and an asset list and queues home screen with Jump. Windows and macOS have equal priority (registry is
Windows only). These are marked **v2 — approved by user** below. They are **not** v1 fixes and are not in
the milestones above. The v2 design is still to be written; this section only states what it must answer.

### 8.2 Technician console features

| Reference feature | T-Assistance v1 status | Size | Security implication / note |
| --- | --- | --- | --- |
| Join by session key / code | **Works** (9-digit code, one use, TTL) | | |
| Home: personal and team **queues** of waiting sessions (accept, decline, transfer) | **Partial**: a list of own active and recent sessions, invitations, transfer. No queue an employee can drop into. | M | Queues let any team member pick up a request, so they need team-scoped visibility. — **v2 — approved by user** |
| Home: **asset list** of pinned PCs with groups, online/offline status, last accessed, search, **Jump** | **Missing** (needs unattended access) | L | See 8.4. — **v2 — approved by user** |
| Screen sharing (view) | **Partial**: browser endpoint only (`getDisplayMedia`), not from the agent | L (native capture per OS) | Needs a visible indicator on the PC, always. See 8.4 for unattended. |
| Remote control (keyboard and mouse), display picker, quality, special keys | **Missing**, out of scope v1 | L | Highest-risk capability: input injection, and macOS Accessibility and Screen Recording permissions. |
| Shell tab, **interactive** (cmd and PowerShell prompt), multiple shell tabs | **Partial**: one command at a time, no PTY and no stdin (v1 section 9). Multiple tabs is a small console change. | M (PTY via `node-pty`, native build) | Interactive shells make per-command audit coarser: audit the session transcript hash plus redacted input lines. The elevated-shell variant implies running as admin, which v1 forbids. |
| File transfer: **two-pane browser** (drives, known folders, any path), up/down, rename, delete, new folder, **transfer manager** (progress, rate, remaining, queue), overwrite policy (Ask) | **Partial**: push into Downloads/T-Assistance only, pull of one file by typed path with double employee approval, progress and SHA-256. No browsing, no delete, no overwrite (v1 section 9). | M–L | Directory listing reveals data without per-file approval, and delete and overwrite are destructive. Needs path allow and deny lists, audit per listing and per mutation, and consent rules for attended vs unattended. — **v2 — approved by user** |
| System info with a start button, then tabs **Overview** (general, memory, drives, top-5 processes, last-5 events, network), **Devices, Processes, Events, Programs, Services**, export and refresh | **Partial**: one read of hardware, OS, disks, network and users. No processes, events, programs, services or devices, no export. | M (per OS: WMI/CIM on Windows, `system_profiler`/`launchctl`/unified log on macOS) | Event logs and process lists can contain personal data (window titles, command lines), so redact or scope them. Killing processes or stopping services are **write** actions that need their own capability. — **v2 — approved by user** |
| **Registry access** (tree of HKCR, HKCU, HKLM, HKU, HKCC; Name/Type/Data list; refresh, import and export, new key or value, edit, delete, search) | **Missing**, Windows only | M (read), M (write) | Split into `registry_read` and `registry_write`. As the **user**, HKCU is writable and HKLM mostly read-only; HKLM, HKU and other users' hives need elevation (and HKU exposes other users' settings). Policy decisions: which hives (default HKCU and selected HKLM read), whether writes need per-change employee approval when attended, mandatory export-before-change (undo), auditing key path plus old and new value hashes (values may be secrets), and import of `.reg` treated as a bulk write. No macOS equivalent (closest: `defaults` / plist read). — **v2 — approved by user** |
| Session log lines ("X has started using the shell / file system / system information / registry") | **Partial**: everything is in the hash-chained audit log, and the employee's agent prints notices. The console shows no per-session timeline. | S | Show the session's own audit events in the console (read-only, already authorized). |
| Chat: Everyone / Representatives (technician-only) / Notes; Send File, Push URL, Nudge | **Partial**: technician–employee chat only. Technician-only chat, notes, push URL and nudge are missing. | S–M | Push URL must not auto-open (phishing vector): show it, the employee clicks. Notes are stored server-side, so they need retention and auditor access. |
| Session info panel (queue, type, time in queue and in system, computer name, OS), Copy, Displays | **Partial**: host, user, platform, agent version. | S | |
| Invite, transfer, remove technician; pin; end session | **Works** (invite user or team, accept, transfer ownership, remove, end). Pin is missing. | S | |
| "When finished" (do nothing / log off / lock) | **Missing** | S | Log-off or lock is an endpoint action that needs a capability and an audit record. |

### 8.3 Admin web portal (v2 — approved by user)

| Reference feature | T-Assistance status | Size | Design questions v2 must answer |
| --- | --- | --- | --- |
| **Consoles and downloads**: launch the web technician console, or download a desktop technician console (Windows, macOS) with first-login steps | **Partial**: there is a web console, but no packaging or downloads page (H1 covers serving it). A desktop console is not planned. | S (downloads page), L (desktop console) | Whether a desktop console is needed at all. The web console plus a signed agent probably covers it. Downloads must be signed and hash-published. |
| Optional components (a remote-desktop helper for servers, a virtual smart-card driver) | **Missing** | | **Likely out of scope.** Noted only. |
| **Pinned-agent mass deployment wizard**: asset group (required), installer validity (for example 1 day), portal, name, comments, tag, asset policy, attended and unattended session policies, connection mode (active/standby), max offline minutes before auto-deletion, start mode (normal/minimized/**hidden**), support button profile, direct queue, each with "allow override during installation" | **Missing** | L | **Who** may create installers (a new admin role, not technicians). **Installer tokens** must be single-purpose, short-lived (hours to 1 day), scoped to exactly one group, revocable and rate-limited, and each enrolment should be audited (and ideally approved). Overrides at install time let whoever runs the installer re-target the group or policy, so the default must be no overrides and a group override must never be allowed. **"Hidden" start mode conflicts with the v1 rule that the employee always sees an indicator.** It needs an explicit user and legal decision; my recommendation is to never hide the indicator while a technician is connected. Auto-deletion after N offline minutes needs a matching revocation of the device credential. |
| **Asset management**: asset groups (searchable), assets table (name, hostname/IP, connection type, group, status, last accessed), per-column filters, paging, add and import assets, per-row actions | **Missing** | M–L | **Group-based permissions:** which technicians or teams may see and jump to which groups (map IdP groups to asset groups, like `OIDC_ROLE_MAP`). Separate who manages assets from who connects to them. Bulk import must validate and audit. |
| My account | **Partial** (who-am-I in the header) | S | |
| **Credential vault** (stored credentials injected into sessions) | **Missing** | L | **High risk. Recommend deferring.** It stores privileged secrets server-side and injects them into endpoints. It needs HSM or KMS-backed encryption, check-out and rotation, per-credential ACLs and full audit; a compromise of the service then becomes a compromise of every admin account. Use the existing PAM/LAPS solution instead, if there is one. |

### 8.4 Unattended access (v2 — approved by user, company-managed PCs only): what the design must answer

1. **Device enrolment and identity.** Each device needs an installer-time enrolment token (see the wizard
   row) that is exchanged for a **persistent device credential**: a private key in the TPM or Secure
   Enclave where possible, or DPAPI or the Keychain. It needs to be bound to the company-managed state
   (MDM or domain-joined check), plus revocation, rotation, and auto-removal when offline. v1 device keys
   are per run (section 9), so this is new.
2. **Service and privileges.** A pinned agent runs as a service (Windows service or LaunchDaemon). Which
   rights do jump sessions get? v1's "never as root" rule must be replaced by a deliberate model, for
   example a SYSTEM service that spawns per-capability helpers as the logged-on user by default, with
   elevation as a separate, more strongly authorized capability. N3 (Job Objects) becomes mandatory.
3. **Who may jump.** Define roles (for example a new `unattended_technician` and per-group grants), and
   decide whether jumping needs MFA freshness (step-up, for example at most 15 minutes old), a reason or
   ticket number, or **second-person approval** for sensitive groups (servers).
4. **The person at the PC.** If someone is signed in, they need a notification and a visible banner. Can
   they deny or end the session? Is consent asked when a user is present ("customer present" vs "not
   present" policies)? This decides how the v1 consent model extends. My recommendation: if a user is
   present, use the v1 attended flow (ask), unless policy for that group says "notify only". The indicator
   must always be shown.
5. **Time-of-day and policy windows.** Allowed hours per group, maximum session length, and auto-end on
   idle.
6. **SAS and MITM protection.** Without an employee there is no one to type a SAS, so v1's defence against
   a malicious server (H1/N1) is gone. Alternatives: the device credential signs its DTLS fingerprint and
   the console verifies it against an enrolment record pinned outside the signaling server, or accept the
   server as trusted for unattended sessions. The user must decide this explicitly.
7. **Audit.** Every jump, with who, which device, reason, policy and approver, plus everything v1 already
   records. Session transcripts for interactive shells. With volume, this makes L9 (streaming, indexed
   audit reads) and SIEM forwarding (v1.1) prerequisites.
8. **Capabilities per group.** Which capabilities (view, control, shell, files, registry read/write,
   services, processes) each group allows when unattended, as a ceiling like today's role ceilings.

### 8.5 Candidate v2 features (summary; not v1 fixes)

The order follows the user's priorities. Sizes are estimates.

1. Unattended pinned agents, enrolment, asset groups and the asset list with Jump, including the
   deployment wizard and admin role. **L. Prerequisite for most of the rest.**
2. Registry read (Windows), then registry write. **M + M**
3. Two-pane file manager, transfer manager and overwrite policy. **M–L**
4. System info tabs: devices, processes, events, programs, services, export. **M**
5. Queues and home screen. **M**
6. Interactive shells (PTY) and multiple shell tabs. **M**
7. Agent screen view and remote control (native, per OS). **L**
8. Technician-only chat, notes, push URL, session timeline, "when finished". **S–M**
9. Deferred: credential vault (**L, high risk**), desktop technician console, optional drivers
   (out of scope).

---

## 9. Verification of F0–F6 (advisor, commits a3cc72d..5f7a2e5)

I re-ran everything myself on HEAD 5f7a2e5 without changing product code. That covers the unit suite
(repeated, also under CPU load), typecheck, build, `npm audit`, the new `npm run e2e`, and my original
audit scripts. The scripts ran against the dev servers with **StrictMode on (no route rewriting)** and
against the **single-origin production build** served by the service on :8080 (the web endpoint at
`/help/`). I also curled the static server and wrote a throwaway hub test for rate-limit evasion
(`/tmp/ta-e2e/vt/dodge.test.ts`).

### 9.1 Results observed

| Check | Result |
| --- | --- |
| `npx vitest run` | 32 files, 569 tests passed. 8 sequential runs: all green. 3–5 concurrent full runs (CPU contention): **2 of 25 runs failed** on one test (see **V2-1**). |
| `npm run typecheck`, `npm run build` | Clean. |
| `npm audit` / `npm ls vite` | 0 vulnerabilities. One `vite@8.4.2`, deduped everywhere, `@vitejs/plugin-react@6.3.1`, no `invalid`. |
| `TASSIST_E2E_AGENT_USER=emp npm run e2e` (as root) | **7/7 passed** (about 38 s): audit, console-agent, console-reconnect, sharing, web-endpoint ×2, prod-smoke. |
| `npm run e2e` as root without the agent user | 5 passed and 2 **skipped cleanly** (console-agent, sharing). |
| `PLAYWRIGHT_CHROME=none npm run e2e` | 7 skipped, and nothing started. |
| My `t4` (agent) and `t6` (sharing) on dev **with StrictMode** | All steps OK. Chat arrives exactly once. Push hash matches. Pull downloads in Chrome. |
| My `t4`, `t5` and `t8` on the **production build, one origin, CSP on** | All steps OK. **No CSP violations** in either app (WebSocket, blob video, inline styles all fine). |

### 9.2 Each finding

| ID | Verdict | Evidence |
| --- | --- | --- |
| **C1** | **Fixed** | Dev server with StrictMode: two tickets are fetched, one `hello` with the right ticket on the right socket, and the live session reaches "verified". The stale socket is dropped through the generation counter. |
| **H1** | **Fixed** | Details in 9.3. |
| **M1** | **Fixed** | 45 s outage on the production build. The banner reads "Cannot reach the support server, retrying in N s. Reconnect now", with jittered delays up to 30 s that never stop. After the restart it shows "Your sign-in expired. Sign in again" (dev secrets are ephemeral). |
| **M2** | **Fixed** | After Stop sharing, the Screen tab shows "(locked)", "Allowed now" reads "Chat", and the video element is removed. My first check falsely failed because it looked at the hidden tab. |
| **M3** | **Fixed** | As in 9.1. |
| **M4** | **Fixed** | Under StrictMode the employee's message appears once. |
| **L1 (removed technician UI)** | **Fixed** | After removal: "You were removed from this session.", no Reconnect button, and **0 ticket requests in 40 s**, even with synthetic `online` and `visibilitychange` events. |
| **L1 (offer and commit rate limit)** | **Fixed. Reconnecting does not reset the budget.** | The key is session, participant and message type, independent of the socket. My dodge test sent 15 offers across 5 reconnects in about 1.5 s, and **2 were relayed**. |
| **L2** | **Fixed** | The console shows "The employee typed this code correctly" for browser sessions. |
| **L3** | **Fixed** | After a wrong code a new round arrives automatically, with a different code. Typing it gives "verified" and 1280-pixel video. |
| **L4** | **Fixed** | "attempt 1 of 3" and "attempt 2 of 3" re-prompts. |
| **L5–L8** | **Fixed** | Invitations show the display name. `data/` is git-ignored. The audit view loads on mount. |
| **L9 (noise)** | **Fixed** | Favicons are served. The single `/auth/me` 401 remains and is allow-listed by the fixture, as agreed. |
| **L9 (audit streaming)** | **Fixed** | `query` streams from a seq → byte-offset index and yields every 2000 lines. `verify` streams. The index is built at startup in 1 MiB chunks. Note: the offset array is about 8 bytes per record, so 10 M records is roughly 80 MB; acceptable for v1. |
| **Pull channel fix** (worker's own find) | Confirmed in practice | The file pull completes and downloads in real Chrome on both dev and production. |
| **N3** | Still a documented gap | As agreed; it blocks any Windows rollout. |

### 9.3 H1 static serving

- **Path traversal: safe.**
  - `..%2f`, `%2e%2e`, `%5c`, raw `../` and `/help/../..` all return 404 JSON. The server is `send`
    under `express.static`, behind API-first routing.
  - `/.env` and `//etc/passwd` return the SPA `index.html`, not a file.
  - `/help/.vite/manifest.json` returns 404.
  - No open redirect: `//evil.example/help` gives 200 SPA, and `/help` gives 301 `Location: /help/`
    (relative).
- **CSP is correct and complete for both apps.** `default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src 'self' blob:; connect-src 'self' ws://<public host>; base-uri 'none'; form-action 'self'; frame-ancestors 'none'; object-src 'none'`.
  It also sends `X-Frame-Options: DENY`, `nosniff` and `no-referrer`. `'unsafe-inline'` covers style
  attributes only, which React needs; that is acceptable.
- **Caching:** hashed `/assets/*` get `public, max-age=31536000, immutable`; `index.html` and SPA
  fallbacks get `no-cache`; the API keeps `no-store`.
- **Shared origin:** `/help/` shares the origin, and so the cookie jar, with the console. That is safe
  today, for three reasons:
  - The employee's browser has no technician cookie.
  - The cookie is HttpOnly and SameSite=Strict.
  - The web endpoint writes only through `textContent`, under a script-src 'self' CSP.

  The residual risk is that any future XSS in `/help/` would run with a technician's session if a
  technician opened that page. Keep `/help/` free of `innerHTML`. A separate host would remove the risk
  if that ever changes; this is a note, not a blocker.

### 9.4 New findings

| ID | Severity | Finding | Fix | Acceptance |
| --- | --- | --- | --- | --- |
| **V2-1** | **Low (real bug, explains the flaky test)** | `hub.ts onClose` arms `setTimeout(endpointGraceMs)` and then `manager.endIfEndpointGone` checks `now() - endpointDownSince < endpointGraceMs`. Node timers can fire **1 ms early by `Date.now()`**: libuv's loop time is cached before a long callback. I reproduced this standalone: a 200 ms timer armed after 80 ms of work in a timer callback measured `elapsed2: 199`. The check then returns false and nothing re-arms it, so the session ends only at the next 60 s sweep. The flaky test `sessions.test.ts › ends the session 30 s after the endpoint socket drops` failed 2/25 under load with `got challenge,welcome` (no `end`). In production, a session whose device vanished can stay "connected" for up to 90 s instead of 30 s. The agent and browser still stop on their own side, so there is no security impact. | In the timer callback, if the grace has not quite elapsed, re-arm for the remaining time plus 1 ms. Alternatively, have `endIfEndpointGone` accept a call from the grace timer as authoritative, or apply a small tolerance (`>= grace - 5`). | A unit test with an injected clock: the timer fires while `now() - downSince === grace - 1`, and the session still ends within a further 10 ms. The concurrent stress loop (5 × `vitest run`, 5 rounds) stays green. |
| **V2-2** | Low | Opening an **ended** session from Recent ("View") shows "You no longer have access to this session." plus "Connecting...", because `ws-ticket` is 403 for ended sessions. It is not true that the technician lacks access, and nothing is connecting. | For non-live sessions, skip signaling. Load `GET /sessions/:id` and show "This session ended at <time> (<reason>)" with the participants and the endpoint summary. | Extend `sharing.spec`: after End, opening it from Recent shows "This session ended", with no "Connecting..." and no ticket request. |
| **V2-3** | Cosmetic | During and after an outage, the stale "Waiting for the employee to enter the code" and "...to approve you" banners stay under the connection banner. | Hide session-state banners while `signaling !== "open"`. | Visual check in `console-reconnect.spec`. |

### 9.5 Verdict

**Ready to merge.** Every finding of the audit (C1, H1, M1–M4, L1–L9, and L1/L9 from the earlier
review) is fixed and verified for real, in dev and in production mode. The e2e suite is real and runs
in about 40 s. V2-1 is a genuine but low-impact timing bug, and it is the source of the "unexplained
flaky test". I recommend fixing it in a small follow-up commit before or right after the merge, together
with V2-2 and V2-3; none of the three blocks the merge. N3 remains a release blocker for Windows only.
