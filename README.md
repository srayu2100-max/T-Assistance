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

1. Open <http://localhost:5173>. A red banner says development mode is on. Pick **Bob (senior
   technician)** and sign in. (`alice` and `erin` are plain technicians, `carol` is a second senior
   technician, `dave` is an auditor.)
2. **New session**, tick the capabilities, **Create session and code**. You get a 9-digit code.
3. In another terminal, start the agent as your normal user (never as root or administrator, it
   refuses):

   ```sh
   TASSIST_SERVER_URL=http://localhost:8080 npm run dev:agent
   ```

   Enter the code. The agent shows who is asking (name, email, department and teams come from the
   sign-in, never from what the technician typed) and asks, capability by capability, what to allow.
4. In the console, **Open session**. Read the 6-digit **security code** shown there to the "employee"
   (yourself), and confirm in the agent that it is the same. Shell, files and system information stay
   locked until you do. Then use the Shell, System information, Files and Chat tabs.
5. In the agent type `revoke shell` to take shell access away (running commands are killed at once),
   `say hello` to chat, `status` to see the banner, or `end` (also Ctrl+C) to stop.

In development mode only, the agent honours `TASSIST_SERVER_URL` and accepts `http://` to
`localhost`, `127.0.0.1` or `::1`. In production it needs `agent.config.json` and `https://`.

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
```

## Configuration

### Session service (environment, validated at startup; see `.env.example`)

| Variable | Default | Notes |
| --- | --- | --- |
| `NODE_ENV` | `development` | `production` turns on every guard below |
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

`requireSas` cannot be turned off in production; `maxFileBytes` is at most 1 GiB; `downloadDir` must be
inside the user's home (default `~/Downloads/T-Assistance`). Unknown keys are an error. In production
`TASSIST_SERVER_URL` is not honoured and its presence stops the agent. Received files are saved only
in that folder, never overwrite an existing file (`name (1).ext`), and are never opened or run. The
agent writes its own log (`~/.local/state/t-assistance`, `~/Library/Logs/T-Assistance`,
`%LOCALAPPDATA%\T-Assistance\logs`).

### TURN for corporate networks

Many corporate networks block UDP. Production should offer TURN over TLS on port 443
(`turns:turn.example.internal:443?transport=tcp`) in `TURN_URLS`, with coturn's `use-auth-secret` and
the same shared secret in `TURN_SHARED_SECRET`. See `infra/coturn/turnserver.conf.example` and
`docker compose up coturn`. Without a relay, sessions work only where a direct connection is possible.

## Audit log

Every event in section 7 of the design is appended to `AUDIT_LOG_PATH`, each line chained to the
previous one by a SHA-256 hash. Verify the file at any time:

```sh
npm run audit:verify -- ./data/audit.jsonl     # prints OK, or the first record that was changed
```

Auditors can also search and verify from the console (reading is itself audited).

## How the safety rules are kept

- Nothing is captured, run or sent before the employee approves, per technician and per capability, on their own device.
- Two gates: the server's role ceiling and the employee's local consent in the agent. The agent
  executes only if both allow it and the server has recorded the operation in the audit log first.
- Both sides show a 6-digit security code derived from the two DTLS fingerprints; the employee must
  confirm it before shell, files or system information work, which defeats a server that swaps keys.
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
4. In the console open the session: the Screen tab shows the window and the security code. Confirm the
   code on the employee page ("Yes, it matches"). Send a chat message both ways.
5. Click **Stop sharing** (or use the browser's own stop button): the banner returns to "not being shared",
   the console's video stops, and the audit log has a `consent_changed` record without `view`.
6. End the session from the console: the employee page says the session is over.

## Not in v1

See section 9 of the design: remote screen control and screen view in the Node agent, Postgres and SIEM
forwarding, a WebSocket relay fallback for networks that block TURN, native agents, clipboard, and
multi-server deployments.
