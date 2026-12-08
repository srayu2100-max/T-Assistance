# T-Assistance

Internal remote support app: an IT technician can see and, where the platform
allows, control an employee's device after the employee approves the session.

**Status: scaffold.** The structure, shared types and stubs are in place. No
session can be created or joined yet; technician routes answer `501`.

## Layout

| Path | What it is | State |
| --- | --- | --- |
| `packages/protocol` | Shared TypeScript types: sessions, permissions, signaling and input messages, audit events | Types defined |
| `services/session-service` | Node.js / TypeScript service: session REST API, WebSocket signaling, audit log | Runs; handlers stubbed |
| `apps/console` | Technician console (React, Vite) | Shell and two stub pages |
| `apps/web-endpoint` | View-only browser page for employees (Vite) | Code form only |
| `agents/core` | Shared agent core (Rust) | Types and one test |
| `agents/windows`, `macos`, `android`, `ios` | Native agent shells | README only |
| `infra/coturn` | Example TURN relay config | Example only |

## Run it

Requires Node.js 20 or later.

```sh
npm install
npm run typecheck
npm run dev:service        # http://localhost:8080/health
npm run dev:console        # http://localhost:5173
npm run dev:web-endpoint   # http://localhost:5174
```

`docker compose up` starts PostgreSQL, Redis and coturn for when those layers
are wired in. The scaffold does not use them yet. Copy `.env.example` to `.env`
and replace every `change-me` value first.

## What to build next

1. **Technician sign-in.** OIDC against the company identity provider in
   `services/session-service/src/auth/oidc.ts`, using a maintained library.
2. **Join and consent.** `POST /sessions/join`, then the approval step in
   `apps/web-endpoint`.
3. **Signaling.** Pair technician and endpoint in `src/signaling/hub.ts` and
   relay offers, answers and ICE only after consent.
4. **View-only session.** `getDisplayMedia` in the web endpoint, remote video
   in the console. This proves NAT traversal and the relay before any native work.
5. **Persistence and audit.** PostgreSQL store, append-only audit table, SIEM forwarding.
6. **Desktop agents**, then mobile.

## Rules the code must keep

- Nothing is captured or sent before the employee approves on their own device.
- A visible indicator shows for the whole session; the employee can end it at any time.
- Only technicians authenticated by the identity provider can start a session.
- The session service never sees screen content; media is encrypted end to end.
- Every session is written to the audit log.
