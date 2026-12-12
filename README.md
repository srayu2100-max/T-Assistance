# T-Assistance

Internal remote support app. An IT technician signs in with the company identity provider, gives an
employee a one-time code, and, only after the employee approves each capability on their own
computer, can chat, read system information, run commands, and transfer files. Everything the
technician does is limited by their role on the server, limited again by what the employee allowed,
and written to a tamper-evident audit log.

The design is in [`docs/design/v1-features.md`](docs/design/v1-features.md). The security checklist
(section 6) is answered item by item in [`docs/design/v1-checklist.md`](docs/design/v1-checklist.md).

## Layout

| Path | What it is |
| --- | --- |
| `packages/protocol` | Shared types, strict zod schemas, limits, SAS, sanitising and redaction helpers |
| `packages/rtc-client` | Technician side of the data-channel protocol (`AgentClient`), used by the console and the tests |
| `services/session-service` | Express + WebSocket service: OIDC sign-in, sessions, join codes, signaling relay, authorise-and-audit, audit log |
| `apps/console` | Technician console (React, Vite) |
| `apps/web-endpoint` | No-install browser page for the employee: screen share and chat |
| `agents/node-agent` | The employee's desktop agent (Node.js, terminal UI): shell, system info, files, chat |
| `agents/core`, `agents/windows`, `macos`, `android`, `ios` | Native agents, not part of v1 (the Node agent is the reference implementation of the protocol) |
| `infra/coturn` | Example TURN relay configuration |

## Run it locally (development mode, no identity provider)

Needs Node.js 22.12 or later.

```sh
npm install
cp .env.example .env     # then set AUTH_MODE=dev in .env
npm run dev:service      # http://localhost:8080/health
npm run dev:console      # http://localhost:5173
```

The console dev server proxies the API to `http://127.0.0.1:8080`; to use another service address set
`TASSIST_DEV_SERVER` (for example `TASSIST_DEV_SERVER=http://127.0.0.1:18080 npm run dev:console`), and
`TASSIST_DEV_PORT` to change the port of a dev server. Vite 8 allows one dev server per app at a time
(`-- --bypass-lock` overrides that).

1. Open <http://localhost:5173>. A red banner says development mode is on. Pick **Bob (senior
   technician)** and sign in. (`alice` and `erin` are plain technicians, `carol` is a second senior
   technician, `dave` is an auditor.)
2. **New session**, tick the capabilities, **Create session and code**. You get a 9-digit code.
3. In another terminal, start the agent as your normal user (never as root or administrator, it
   refuses; in a container or CI, which usually run as root, create a normal user first, for example
   `useradd -m emp` and `runuser -u emp -- env TASSIST_DEV=1 ... npm run dev:agent`):

   ```sh
   TASSIST_DEV=1 TASSIST_SERVER_URL=http://localhost:8080 npm run dev:agent
   ```

   Enter the code. The agent shows who is asking (name, email, department and teams come from the
   sign-in, never from what the technician typed) and asks, capability by capability, what to allow.
4. In the console, **Open session**. Read the 6-digit **security code** shown there to the "employee"
   (yourself), and **type** it into the agent when it asks (the agent never shows its own code). Shell,
   files and system information stay locked until you do. Two wrong codes remove that technician. Then use the Shell, System information, Files and Chat tabs.
5. In the agent type `revoke shell` to take shell access away (running commands are killed at once),
   `say hello` to chat, `status` to see the banner, or `end` (also Ctrl+C) to stop.

The agent is strict by default. Only when `TASSIST_DEV=1` is set (it is ignored if `NODE_ENV=production`)
does it honour `TASSIST_SERVER_URL`, `--config <file>` and `requireSas: false`, and in that mode it
talks only to `localhost`, `127.0.0.1` or `::1` and prints a "development mode" warning. Without
`TASSIST_DEV=1` it needs `agent.config.json` next to it and an `https://` server, whatever the
employee's environment says. IT never sets or documents `TASSIST_DEV` for employees.

### The browser endpoint

`npm run dev:web-endpoint` serves <http://localhost:5174>. Create a session with **View screen** and
**Chat** ticked, enter the code there, and approve. The browser asks which screen to share only after
you click Allow. A red banner "Your screen is shared with ..." stays at the top with a Stop button.

### Tests and checks

```sh
npm test            # all packages, no external services (real loopback sockets, temp directories)
npm run typecheck
npm run build
cd agents/core && cargo test
npm run e2e         # real Chrome, real WebRTC: see below
```

#### End-to-end tests (`e2e/`)

`npm run e2e` starts the service (dev sign-in), the console and web endpoint dev servers and a built, single
origin copy of the service on their own ports (18080, 15173, 15174, 18081 to 18082, 15175), and drives them
with Playwright in the system Chrome (`PLAYWRIGHT_CHROME`, or Google Chrome / Chromium in the usual places).
Without Chrome every spec skips. The agent specs run the real agent as a normal user; the agent refuses to run
as root, so in a container or CI that runs as root set `TASSIST_E2E_AGENT_USER` to a non-root user that can read
the repository (otherwise those specs skip). It is not part of `npm test` because it needs a browser.

### Deploying the built apps (production)

The console and the web endpoint must be on the **same origin** as the API: they use relative requests,
a `SameSite=Strict` cookie and the signaling URL of the page they were loaded from. The session service
therefore serves both itself, so one process and one origin are enough:

```sh
npm ci
npm run build                      # builds both apps into apps/console/dist and apps/web-endpoint/dist
export NODE_ENV=production PUBLIC_URL=https://support.example.internal \
       ALLOWED_ORIGINS=https://support.example.internal   # plus AUTH_MODE=oidc, OIDC_*, SESSION_SECRET, TURN_*
npm run start --workspace @t-assistance/session-service
```

* `https://support.example.internal/` is the technician console and `/help/` is the page for employees
  (the web endpoint is built with the base path `/help/`). Everything else, `/auth`, `/sessions`,
  `/invitations`, `/directory`, `/audit`, `/signal` and `/health`, is the API.
* `ALLOWED_ORIGINS` must be exactly the public origin(s) people use in the browser (scheme, host and port),
  and `PUBLIC_URL` the same address. A request from any other origin is refused.
* Pages get a strict Content-Security-Policy (scripts only from the same origin) and are revalidated on
  every load; the hashed files under `assets/` are cached for a year.
* Put TLS in front (a load balancer or reverse proxy that forwards `/signal` as a WebSocket upgrade) and set
  `TRUST_PROXY` to the number of proxies. Use `CONSOLE_DIST` / `WEB_ENDPOINT_DIST` to serve builds from
  another folder. The agent runs on employee computers as their normal user, never as root or administrator
  (containers and CI usually run as root, and the agent refuses to start there).

## Configuration

### Session service (environment, validated at startup; see `.env.example`)

| Variable | Default | Notes |
| --- | --- | --- |
| `NODE_ENV` | `development` | `production` turns on every service guard below (the agent does not read it; see Agent) |
| `PORT` | `8080` | |
| `PUBLIC_URL` | `http://localhost:8080` | https required in production |
| `ALLOWED_ORIGINS` | console and web endpoint dev origins | Comma list; required and https-only in production. Checked on every state-changing request and every WebSocket upgrade |
| `AUTH_MODE` | `oidc` | `dev` is refused in production (the process exits with code 1 before listening) |
| `OIDC_ISSUER_URL`, `OIDC_CLIENT_ID`, `OIDC_CLIENT_SECRET`, `OIDC_REDIRECT_URI` | | Required in `oidc` mode. The redirect URI is `<PUBLIC_URL>/auth/callback` |
| `OIDC_GROUPS_CLAIM` | `groups` | Claim holding the user's groups; falls back to the userinfo endpoint |
| `OIDC_ROLE_MAP` | | JSON, group to role: `{"it-seniors":"senior_technician","it-techs":"technician","it-audit":"auditor"}`. Users with none of these groups are refused and audited |
| `OIDC_TEAM_PREFIX` | `tassist-team-` | Groups with this prefix become team names for invitations |
| `OIDC_REQUIRED_AMR` | | For example `mfa`: login is refused unless the ID token lists it |
| `OIDC_EXTRA_SCOPES` | | Extra scopes if your IdP needs them to return groups |
| `OIDC_ID_TOKEN_ALG` | `RS256` | Expected ID token signature algorithm (deviation: not in the original design) |
| `SESSION_SECRET` | dev: generated | At least 32 bytes. Production refuses missing, short or `change-me` values |
| `SESSION_CODE_TTL_SECONDS` | `600` | Max 900 |
| `SESSION_MAX_HOURS` | `8` | Hard limit on a session; 60 minutes without activity also ends it |
| `AUDIT_LOG_PATH` | `./data/audit.jsonl` | Hash-chained JSON lines, append-only |
| `CONSOLE_DIST`, `WEB_ENDPOINT_DIST` | `apps/console/dist`, `apps/web-endpoint/dist` | Folders of the built apps that the service serves (see Deploying the built apps). An app that is not built is simply not served |
| `TURN_URLS`, `TURN_SHARED_SECRET` | | coturn REST credentials with a 10 minute lifetime. Production refuses a short or placeholder secret |
| `TRUST_PROXY` | off | Number of reverse proxies in front of the service |

### OIDC with a generic identity provider

Register a confidential web client with the authorization-code flow and your redirect URI
(`<PUBLIC_URL>/auth/callback`). The service uses `openid-client` with PKCE (S256), `state` and `nonce`
and verifies the ID token signature against the issuer's JWKS. Make the IdP include a groups claim
(name it in `OIDC_GROUPS_CLAIM`) and create groups for your roles. Require MFA at the IdP and, if it
reports it, set `OIDC_REQUIRED_AMR=mfa`. Sessions use an opaque cookie (`__Host-tassist` in production,
HttpOnly, SameSite=Strict); the service never forwards the IdP's tokens to the browser.

### Agent (`agent.config.json`)

IT installs this file next to the agent (see `agents/node-agent/agent.config.example.json`). It should not
be writable by the user.

```json
{ "serverUrl": "https://support.example.internal", "requireSas": true, "maxFileBytes": 104857600, "downloadDir": null }
```

`requireSas` cannot be turned off (outside `TASSIST_DEV=1`); `maxFileBytes` is at most 1 GiB; `downloadDir` must be
inside the user's home (default `~/Downloads/T-Assistance`). Unknown keys are an error. Unless
`TASSIST_DEV=1`, `TASSIST_SERVER_URL` and `--config` are refused and stop the agent. Received files are saved only
in that folder, never overwrite an existing file (`name (1).ext`), and are never opened or run. The
agent writes its own log (`~/.local/state/t-assistance`, `~/Library/Logs/T-Assistance`,
`%LOCALAPPDATA%\T-Assistance\logs`).

### TURN for corporate networks

Many corporate networks block UDP. Production should offer TURN over TLS on port 443
(`turns:turn.example.internal:443?transport=tcp`) in `TURN_URLS`, with coturn's `use-auth-secret` and
the same shared secret in `TURN_SHARED_SECRET`. See `infra/coturn/turnserver.conf.example` and
`docker compose up coturn`. Without a relay, sessions work only where a direct connection is possible.

## Downloadable agent packages (unsigned)

`npm run package:agent` builds `dist-packages/T-Assistance-Agent-<version>-<platform>.zip` for `win-x64`, `mac-universal`,
`linux-x64` (default set; `mac` is an alias of `mac-universal`; `mac-arm64` and `mac-x64` single-CPU zips remain available via `--platform`), plus `dist-packages/manifest.json` (version, platform, file, size, sha256). Each zip holds the
agent bundled to plain JS with esbuild (no tsx), the official Node 22 runtime (downloaded from nodejs.org and checked against
its SHASUMS256.txt), the node-datachannel prebuilt binary (the `@node-datachannel/<platform>` npm package), a Talio
`agent.config.json` template, a launcher and a README.txt (SmartScreen / Gatekeeper steps, serverUrl and tenant). Needs
network access, `zip` and `tar`. Use `--platform win-x64,linux-x64` to build a subset. The packages are not code-signed.
`mac-universal` is one `T-Assistance Agent.app` for Apple Silicon and Intel (macOS 13.3+): the Node binary and the
node-datachannel prebuild are merged into fat Mach-O files by `scripts/lib/macho.mjs` (no `lipo` needed); first launch is
right-click, Open (Gatekeeper). `--server-url` prefills `serverUrl`. `--mac-helper <universal ta-helper>` adds the helper to
`Contents/MacOS/`; it must be built on a Mac/CI for both Apple targets with `MACOSX_DEPLOYMENT_TARGET=13.3` and joined with
`lipo` (see the comments in `.github/workflows/release-agent.yml`).
The output and downloads are git-ignored.

## Audit log

Every event in section 7 of the design is appended to `AUDIT_LOG_PATH`, each line chained to the
previous one by a SHA-256 hash. The default, `./data/audit.jsonl`, is relative to the folder the service
starts in, so with `npm run dev:service` the file is `services/session-service/data/audit.jsonl`
(`data/` is git-ignored; it contains names and command text, so never commit it). Verify the file at any time:

```sh
npm run audit:verify -- ./data/audit.jsonl     # prints OK, or the first record that was changed
```

A relative path is resolved against the folder `npm` was started in (the repository root, when you run it
there), so from the repository root use `npm run audit:verify -- services/session-service/data/audit.jsonl`.
The log is read and verified as a stream with a seq index, so a very large file does not slow the service down.

Auditors can also search and verify from the console (reading is itself audited).

If the service stops in the middle of a write, the last line can be cut off and the service refuses to
start until the file is repaired: remove the incomplete last line (it has no closing brace), then run
`npm run audit:verify` before starting again. A hash chain cannot show that records were deleted from the
very end of the file; keep the stdout copy or a periodic checkpoint of the last hash somewhere else.

## How the safety rules are kept

- Nothing is captured, run or sent before the employee approves, per technician and per capability, on their own device.
- Two gates: the server's role ceiling and the employee's local consent in the agent. The agent
  executes only if both allow it and the server has recorded the operation in the audit log first.
- The employee's computer commits to its DTLS certificate (a hash) before the technician's browser
  creates its offer, and the browser rejects an answer that does not match. Both sides derive a 6-digit
  security code from the two fingerprints; the technician reads it out and the employee types it. Shell,
  files and system information do not work until it matches, so a server that swaps certificates is
  caught (a relay cannot choose its certificates after seeing the other side's).
- A file the technician asks for is not looked up, opened or measured until the employee has said yes
  to the path as requested; the employee then sees the real path and size and agrees again. Network
  (UNC) and device paths are refused outright, and every refusal reads the same.
- When a command ends, or access is revoked or the session ends, everything it started in its process
  group is killed. A program written to detach itself (for example with `setsid`) can survive; the
  consent text says so.
- The employee can revoke any capability or end the session at any time; the agent applies it locally
  first, kills running commands, and deletes partial files.
- The session service relays signaling only. Command text, output and file bytes travel on end-to-end
  encrypted data channels; the audit log holds redacted command text, hashes, sizes and names.

## Manual check for the browser endpoint

The browser endpoint depends on `getDisplayMedia` and a real screen, which automated tests here cannot
drive. Before a release, with the service in dev mode and Chrome or Edge:

1. Create a session as `bob` with View and Chat; open <http://localhost:5174> and enter the code.
2. The page shows Bob's name, email and department. No screen picker has appeared yet.
3. Click **Allow**: the browser's picker appears. Choose a window. The red banner "Your screen is shared
   with Bob (senior technician)" appears across the top and stays there.
4. In the console open the session: the Screen tab shows the window and the security code. Read it out
   and type it into the employee page; a wrong code closes the connection. Send a chat message both ways.
5. Click **Stop sharing** (or use the browser's own stop button): the banner returns to "not being shared",
   the console's video stops, and the audit log has a `consent_changed` record without `view`.
6. End the session from the console: the employee page says the session is over.

## Known gaps and TODO for v1.1

- TODO (v1.1): refusals the agent makes before it asks the server (a bad path, a name that is not
  allowed, a capability that was never granted) are only in the employee's local log. Report them
  centrally as a rate-limited `op_refused` message (capability and code, no content) so that a technician
  probing for access shows up in the audit log.
- Windows process trees: a command's background jobs are killed with the POSIX process group, but on Windows
  `taskkill /T` cannot reach children whose parent already exited, so something like `start /b long.exe`
  can outlive revoke and end. A Job Object (kill on close) needs a native helper, which was not added here
  to avoid a native build risk; cover it in the manual Windows pass before release.
- The audit log is read in full for each `GET /audit`; stream it or index it by sequence number.
- Window/OS limits: the shell, Zone.Identifier, taskkill and elevation checks on Windows and macOS were
  not exercised by the automated tests (see `docs/design/v1-checklist.md`).

## Not in v1

See section 9 of the design: remote screen control and screen view in the Node agent, Postgres and SIEM
forwarding, a WebSocket relay fallback for networks that block TURN, native agents, clipboard, and
multi-server deployments.
