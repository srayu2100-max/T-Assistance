# W1a review (advisor)

Scope: T-Assistance `feature/w1-help` 241ea74..13979a4; Talio `claude/tassist-w1-help` 6e09f6b. Design: `v2-ways-to-help.md`.

## Tests rerun

- T-Assistance: `npm test` 39 files / 753 tests pass; `npm run typecheck` clean.
- Talio (CHROME, TASSIST_SRC=/home/claude/ta-w1): tassist, tassist-pages, tassist-invite (91), tassist-protocol, tassist-vendor,
  tassist-design, tassist-help, tassist-http (h1, h2), tassist-core (108), tassist-way1 (41) all PASS.
- Talio typecheck: `tsconfig.tassist.json` clean; `tsconfig.app.json` 8 errors, all ThaiForms (pre-existing).

## Checked and fine

- Code is in the POST body only (`help-lookup.ts:27-33`, `credentials: omit`, `no-referrer`); no pushState/hash writes; the
  audit `help_lookup` holds only `{ip}`; handle() does not log bodies.
- Failures: one 404 with the same message as `join`; the 11th failure per IP gives 429; shared `joinip:`/`joinglobal` windows
  (tassist-way1 section 3). Body other than exactly `{code}` is a 400 that does not count, which is not an oracle.
- XSS: technician, account and company reach the DOM only through `el()` → `append(string)` = text nodes (`main.ts:11-18`,
  `showFound`). Server sanitises too. No innerHTML.
- Worker: `html_handling: "none"` (app/wrangler.jsonc), so `/help` → `/help.html` cannot loop; `/help.html#t=` old links keep
  working (hash branch, `main.ts:33-35`); help.html scripts are inline, so `/help/` has no relative-asset breakage.
- CORS: same `cors()` as `join`; the page is same-site with the existing help.html origin.
- Invite text en/th/lo: code, expiry, one `Label: HELP_URL` button line (label 2-40 chars, no colon), 3 steps, safety line;
  no tenant and no download URLs. Translations read correctly.
- SQL (read only): RLS enabled + forced, `ta_company` policy, revoke from public/anon/authenticated, grants only to ta_service;
  `find_link`/`janitor_links` security definer, `search_path=''`, not executable by ta_service/anon; same pg_cron guard and
  unschedule-then-schedule pattern as 2026-12-12; `link_ttl_min` additive with an idempotent named constraint.

## Findings

### High

**H1. Deploying W1a alone regresses the live flow (sequencing).** `invite-text.ts` (one()) and the page make "Download support
app" the main path. Today (a) the bucket `tassist-downloads` has no files: all three `T-Assistance-Agent-0.1.0-*.zip` return
Storage `NoSuchKey` (checked 13 Dec), so `/download/agent-*` redirects to a JSON 404; and (b) even once published, the generic
agent requires `tenant` in `agent.config.json` for the talio transport (`agents/node-agent/src/config.ts:120-121`); the
tenant-less support build and saved-tenant logic are W1b. The old e-mail sent the employee straight to the browser join
(`help.html#t=…`, step 3); the new one hides that behind a broken primary button and a secondary "Share your screen in the
browser instead". Scenario: the technician mails a code, the employee clicks Download, gets an error page, calls IT.
Fix: do not deploy the talio-tassist invite change or the new help.html before W1b plus published support builds; or, for an
interim deploy, make the browser share the primary action on `/help` and keep the old step text until downloads exist
(e.g. a build flag or a `downloads.list` check). The function's `help.lookup` and the Worker routes can ship on their own.

### Medium

**M1. "Talio account" on the page is the internal user UUID, not the account the e-mail shows.** `core/sessions.ts:203`
returns `owner.technician.id.replace(/^[a-z]+:/, "")`; `techOf` (`sessions.ts:33`) makes ids `talio:<userId>`. The e-mail uses
`me.username` (`invite.ts:77`). The page says "Check that this is the person who called you" next to a UUID that matches
nothing the employee saw, and it gives the internal user id to anyone who has the code. Fix: return the username (store it on
the participant's Technician at create time) or omit `account`; add a test that it equals the e-mail's account.

**M2. Successful lookups are unlimited and each writes an audit row.** `sessions.ts:201` audits every success; the success path
records nothing in any window. Anyone with a live code (the recipient, or anyone it was forwarded to) can loop help.lookup
for the code's life (default 10 min), filling the company's audit chain and holding transactions. Fix: audit the first lookup
per session (or per session+IP) only, and put a per-IP success window on help.lookup (e.g. 30 per 15 min).

**M3. mac-intel alias to the arm64 zip (latent).** `app/downloads.js:11` sends `/download/agent-mac-intel` (old e-mails) and
the single Mac button (`Downloads.tsx`, page `DOWNLOAD_PATH.mac`) to `mac-arm64.zip`. arm64 binaries do not run on Intel Macs
(Rosetta only goes the other way). No harm today only because nothing is published (H1). Fix: keep `agent-mac-intel` → the
x64 zip and an "Intel Mac" secondary link until the universal build exists; switch the alias in the same change that
publishes the universal file (a test that the alias target is universal, or a release flag).

### Low

- **L1. Oracle widened, detection signal lost.** `join` checked the tenant after a global `findCode` and audited
  `join_tenant_mismatch` (`sessions.ts:144-146`); `help.lookup` accepts any company's code and returns its tenant, so a
  guesser now hits any live code worldwide and the audit shows only a successful `help_lookup`. Accepted in D-W1; the bound
  is the shared windows. Note: the per-IP key comes from `cf-connecting-ip || x-forwarded-for` (`index.ts:33`); if Supabase
  passes a client-sent value through, the 10/IP limit is bypassable and only the global 200/min remains (pre-existing for
  join, now matters more). Verify on staging that a forged `cf-connecting-ip` is overwritten; if not, key on the last XFF hop.
- **L2. Timing:** a hit that then fails (expired, unlicensed, already joined) runs an extra transaction before `failed()`,
  so it is slower than a miss. Same as join; low value. Optional: always run the scoped tx (dummy) or add jitter.
- **L3. No frame protection on /help and /help.html** (`app/index.js` SAFE has no X-Frame-Options/CSP frame-ancestors),
  pre-existing; the page now has a one-click screen-share button. Add `X-Frame-Options: DENY` to the help routes.
- **L4. `ta.find_link` returns `(company, session_id)`, `ta.find_code` returns `(session_id, company)`.** A pgstore written by
  analogy in W1b will swap them. Match find_code's order.
- **L5. Checks script:** check 4 fails spuriously if run as a superuser (RLS bypass); say "as postgres (not supabase_admin)".
  No `expires_at > created_at` check in the table (harmless).
- **L6. Design/plan drift:** W1a in the design lists `link.status`, `join {link}`, `ta.join_link` use, `dl.html`,
  `supportDownload`; these moved to W1b. Update the milestone list so W1b's acceptance owns them. "Copy link" now copies
  `HELP_URL`, which is fine.

## Verdict

Code: correct and well tested; merge to the feature branches after M1 and M2 (small). Deploy: **not ready** to deploy the
e-mail text and the new help page until H1 is resolved (W1b + published builds, or the interim browser-first page); fix M3
before any Mac build is published. The SQL may be applied ahead of W1b; it is additive and safe as written.
