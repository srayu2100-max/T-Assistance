# T-Assistance v2: three ways for IT to help (code at /help, e-mail without a code, Jump)

Status: design. Audience: the implementing worker and the security reviewer. Author: advisor. Date: 13 Dec 2026.
Words in **MUST** / **MUST NOT** are requirements; section 7 lists them for the reviewer.

Read first: `v2-complete.md` (on `feature/v2-p0`), especially D4, D6, D11, D14, D16, section 4 and the ME milestone. This
document only adds to it. Where it does not say otherwise, v2-complete still applies. All names, hosts, keys and people below
are made up (Riverside Hotel, Somchai P., Nita V., tenant `AAAAAAAAAAAAAAAA`, link `k7Q…`).

## 0. Summary

The owner wants three ways to help, like the reference tool:

| Way | Technician | Employee | Built in |
| --- | --- | --- | --- |
| **1. Code** | Start… → a 9-digit code. Says "go to **talioenterprisesuite.cloud/help**", or e-mails the code (D16). | Opens `/help`, types the code, clicks **Download support app**, opens the file. The app joins **by itself** (no second typing). Consent and the security code as today. | **W1** |
| **2. E-mail, no code** | Start… → **E-mail a download link** to the employee. | Clicks **Download support app** in the e-mail, opens the file. The app joins by itself. The technician clicks **Start**; consent and the security code as today. | **W2** |
| **3. Jump** | IT makes an **Agent installer** (TAAdmin board), installs it on servers and company PCs, approves them; they appear in **Computers and groups**; Jump. | Nothing (policy decides: ask, notify, nobody). | **W3** = M3 + M4 (+M8b) mapped to the board |

The key mechanism for ways 1 and 2 is the same: **every download of the support app carries a one-time join link token**,
added by Talio's Cloudflare Worker while it streams the package, without signing and within the free tiers:
- **Mac:** one universal `.zip`. The Worker appends one small file, `join.json`, inside the `.app`
  (`Contents/Resources/join.json`) by streaming the stored bytes up to the central directory, then a new entry, the stored
  central directory, one new directory record and a new end record (D-W3).
- **Windows:** one `.exe` (a small new launcher with the agent zip inside, D-W4). The Worker appends a short trailer after
  the last byte.

**Owner addition (binding, this document):** e-mails no longer list three download links ("cheap"). Each e-mail has **one**
button. The code e-mail's button opens `/help`; the no-code e-mail's button opens the per-person download page. Both pages
detect Mac or Windows and offer one download (one Mac universal build). This changes D16 (`invite-text.ts` `one()` and the
copied text): section 5.

---

## 1. Decisions

### D-W1. The short help address and how the company is known

| Option | Verdict |
| --- | --- |
| Keep `/help.html#t=<tenant>` | **Rejected** as the main address: too long to say on the phone. It stays working (old e-mails, bookmarks). |
| `/help/<company slug>` | **Rejected for now.** It needs a slug table and a settings field, and the slug adds no security (the tenant key is not secret). |
| **`https://talioenterprisesuite.cloud/help`, and the code tells the server which company** | **Chosen.** The server already finds a session by the code's hash alone (`findCode(hash)`), across companies. The tenant check in `join` was defence in depth, not a secret: the tenant key is printed in every help link. The protection against guessing is the rate limit (10 failures per IP per 15 min, 200 per minute globally), which also covers the new lookup. |

- The Worker serves `/help` and `/help/` from the help page; `/help.html` stays. With `#t=<tenant>` the page behaves as
  today (browser share). Without it, the page starts with the code step.
- **Code step:** "Type the help code IT gave you" (three groups of three digits). **Continue** posts the code in the request
  body to the new public action `help.lookup` (never in the address, never in history, `autocomplete="off"`).
- **Answer:** the verified technician name, Talio account and company, and a **help link** `L` for this session (D-W2).
  The page then shows:
  - **Download support app** (for the detected system; "Other system" link under it). It opens `/d/<L>`.
  - "Already have the app? Open it and type the code."
  - "Cannot install apps? Share your screen in the browser instead." This is today's web endpoint. It joins with the code
    and the tenant from the lookup answer.
- A wrong code shows one generic message and counts as a join failure.

### D-W2. One-time join link tokens (`L`)

- **Format:** 32 random bytes, base64url, 43 characters. **Stored only as** `sha256("tassist-link-v1\n" + L)` in
  `ta.join_link`.
- **Two kinds:**
  - `help` comes from `help.lookup` after a correct code. It lives **15 minutes** from the lookup. The session's waiting time
    is extended to the link's expiry, so a code looked up in its last minute still leaves time for the download and the
    first-open dialogs.
  - `email` comes from `sessions.email-link`. It lives `settings.link_ttl_min` minutes, **60 by default** (15 to 240;
    owner Q-W1).
- **One-time:** the first successful `join {link}` uses it. Joining by any means (code, any link, browser) moves the session
  out of `waiting_for_endpoint`, and every other link of the session dies with it.
- **Revoked** when the session ends, is cancelled, or expires.
- **At most 5 links per session**, of both kinds together.
- **The link is not the code.** The 9-digit code is never put in an address. `L` is in one address (`/d/<L>`), in the
  e-mail, and in the downloaded file. Anyone who holds `L` holds what the file holds; the protections are in D-W6.
- The server MUST NOT write `L` to the audit, logs or any table in clear. The e-mail text in the mail queue is the one
  exception, as for the D16 code (checklist item 60).

### D-W3. How a download carries the token: choice

| Option | Verdict |
| --- | --- |
| **(a) The Worker streams the stored package and adds a small file**: an entry inside the Mac zip, a trailer after the Windows exe | **Chosen.** No signing is needed (the packages are unsigned, D11). The added bytes are under 1 KB, and the per-release numbers are computed once by the package script. The Worker only pipes stored bytes and writes about 300 bytes itself, so it stays inside the free Worker limits: 10 ms CPU per request and 128 MB memory, with no response size limit of its own. |
| (b) The token in the file name (`T-Assistance Agent [k7Q…].exe`) | **Rejected** as the main path. Browsers add " (1)", people rename files, and on a Mac the app runs from a translocated copy where the zip and folder names are gone. |
| (c) The app asks the server "is there a link for my IP address?" | **Rejected.** It is not secure: an office shares one address. |
| (d) A custom URL scheme (`tassist://join?l=`) | **Rejected** for the first run, because the scheme does not exist before the app has run once. It could be added later for repeat sessions. |
| (e) A per-download DMG or MSI | **Rejected.** It cannot be built in a Worker. |
| (f) Zip comment | **Rejected for Mac:** Safari unzips the file and the comment is lost. On Windows the exe trailer is the same idea, done simply. |

**Mac append, exactly.** The package script writes `mac.meta.json` per release with these fields:
- `cdOffset` and `cdSize`, read from the end record;
- `entries`;
- the part files (below);
- `joinPath = "T-Assistance Agent.app/Contents/Resources/join.json"`, with the zip's top folder prefix if it has one;
- `dosTime` and `dosDate`;
- `sha256` of the whole zip.

The script MUST refuse to publish a zip that uses zip64, has a non-empty comment, has 65 535 entries or more, or is 4 GiB or
larger.

The Worker writes the following, where `n` is the size of `join.json` (≤ 512 bytes) and `k` is the name length:
1. **Data parts** for bytes `[0, cdOffset)`, piped unchanged.
2. **A new local header** (30 bytes + `k`) and the `n` bytes of `join.json`:
   - signature `0x04034b50`, version 20, flags `0x0800` (UTF-8), method 0 (stored), `dosTime` and `dosDate`;
   - CRC-32 of the JSON, computed in the Worker (under 1 KB);
   - both sizes `n`, name length `k`, extra length 0.
3. **The stored central directory part** (`cdSize` bytes), piped.
4. **One new central directory record** (46 bytes + `k`):
   - version made by `0x031E` (Unix), version needed 20, the same flags, method, time, CRC and sizes;
   - external attributes `0o100644 << 16`;
   - local header offset `cdOffset`.
5. **A new end record** (22 bytes):
   - entries `entries + 1` (both fields);
   - CD size `cdSize + 46 + k`;
   - CD offset `cdOffset + 30 + k + n`;
   - comment length 0.

Total length = `cdOffset + 30 + k + n + cdSize + 46 + k + 22`. It is known before the first byte, so the response has an
exact `Content-Length` (`FixedLengthStream`). The existing entries and their offsets are unchanged, and only the new entry
is new.

**Windows append.** The release exe is `[launcher stub][agent zip][package trailer: "TAPKG001", u64 payloadOffset,
u64 payloadLen, 32-byte SHA-256 of the payload]`. The Worker appends `[join.json bytes][u32 little-endian length]["TAJOIN01"]`.

**Why the Worker stays within free limits:**
- **No JS touches the package bytes.** The release is split by the package script into parts of at most 24 MiB, because
  static assets are capped at 25 MiB a file. The Mac central directory is its own part, so no cut falls inside a part. The
  Worker pipes each part body (`pipeTo(writable, {preventClose: true})`) and writes only the header, JSON and end bytes
  itself.
- **The piping runs in `ctx.waitUntil`.**
- **Subrequests:** at most 6 parts per download, under the limit of 50.
- **Staging gate [HW-staging]:** `wrangler tail` shows CPU time under 5 ms for an 86 MB Mac download.

### D-W4. The Windows deliverable is one `.exe`, not a zip

The owner's flow is "open the downloaded file". A zip opened in Explorer does not run the agent from inside the zip, so
`start-agent.bat` fails there (README step "unzip first"). Therefore:

- **New:** `ta-launch.exe`, a small Rust program (console subsystem, about 300–600 KB, free toolchain, the same workspace
  as `ta-helper`, cross-built with `x86_64-pc-windows-gnu`). It does no packing or obfuscation, so it looks plain to
  Defender.
- **On start, it does the following:**
  1. reads its own package trailer and checks the payload's SHA-256;
  2. extracts the payload once to `%LOCALAPPDATA%\T-Assistance\Agent\<version>-<sha8>\`, writing a `.complete` marker
     last; an incomplete folder is extracted again;
  3. if a `TAJOIN01` trailer is present, writes the JSON to `%LOCALAPPDATA%\T-Assistance\pending-join-<16 hex>.json` (a file of its own per download; its name goes to the agent in the environment variable `TA_PENDING_JOIN`, never in argv; review L2. An older launcher wrote the shared `pending-join.json`, which the agent still reads when the variable is absent) (user-only
     folder);
  4. runs `node.exe app\main.mjs` in **its own console window** (title "T-Assistance Agent"), waits, and returns its exit
     code.
- No administrator rights are used and nothing is installed for all users. The attended rule "never as admin" holds: the
  launcher refuses to run elevated, as the agent already does.
- **SmartScreen:** the exe carries the Mark of the Web, so the first open shows "Windows protected your PC" → **More info →
  Run anyway**. The extracted files have no Mark of the Web, so there is no second prompt. Chrome or Edge may first say
  "isn't commonly downloaded" → **Keep**. Every download differs in its last bytes, so download reputation can never
  build up for an unsigned file (owner Q-W5). The landing page shows these steps.
- The unattended MSI (D11, W3) is a different package and is not affected.

### D-W5. One Mac build, its first open, and where the token sits

- **One universal `.app`** (already on `feature/agent-packages`: fat `node` and a fat `node_datachannel.node`).
  `/download/agent-mac-intel` becomes an alias of the universal file.
- **Download:** `T-Assistance Agent (Mac).zip`, holding `T-Assistance Agent.app` and nothing else for the support variant.
  - Safari unzips it on its own; with Chrome the employee double-clicks the zip.
- **Why `join.json` is inside the bundle:** a quarantined, unsigned app that was not moved runs from a translocated,
  read-only copy of the **bundle only**. A file next to the app would not be visible. So the file is inside the bundle,
  and the agent cannot delete it: it records the link's hash as used instead (D-W6).
- **First open (unsigned):**
  - macOS 15 and later: "cannot be opened" → **Done** → System Settings › Privacy & Security → **Open Anyway** → Open.
  - macOS 13.3 and 14: right-click › Open also works.

  The landing page shows the steps for the detected system.
- **A company-signed Mac build (optional D11 certificate) cannot carry `join.json` inside the bundle**, because the file
  would break the seal. Signed builds are for MDM-managed computers, which use Jump (W3). For a signed build the support
  download falls back to the code prompt (gap G4).
- **Optional size saving (M8a):** the two identical 18 MB fat `.node` files become one file and a zip symlink. This saves
  about 8 MB per Mac download.

### D-W6. What the agent does on first start

1. **Find a ticket.** The agent reads `<Resources>/join.json` (Mac bundle) or `<userdata>/pending-join-<16 hex>.json` (named by `TA_PENDING_JOIN`) (written by
   the Windows launcher).
   - Schema: strict `{ v: 1, link: /^[A-Za-z0-9_-]{43}$/ }`, ≤ 512 bytes.
   - A malformed file is ignored, with a local log line (never the token).
2. **Skip a used link.** If `sha256(link)` is in `state.json`'s `usedLinks`, go to the code prompt.
   - `state.json` is `%LOCALAPPDATA%\T-Assistance\state.json` or `~/Library/Application Support/T-Assistance/state.json`,
     mode 0600, its own strict schema, `usedLinks` ≤ 50.
3. **Join.** The agent calls `join {link, endpoint, deviceKey, protocol: 3}`. No tenant is needed. It shows
   "Connecting to IT…".
4. **Outcome:**
   - **Success:** the agent stores `tenant` from the answer in `state.json`, for a later code prompt. It adds the hash to
     `usedLinks` and deletes its pending file. It shows "Connected to IT (Riverside Hotel). Waiting for Somchai P. to
     start." Then **consent and the security code exactly as today**.
   - **404** (used, expired, revoked or unknown): the agent records the hash, deletes the pending file, and shows "This
     download link was already used or has expired. Ask IT for a new one, or go to talioenterprisesuite.cloud/help."
     Then it shows the code prompt if a tenant is known.
   - **Network error or 429:** it retries 3 times (5 s, 15 s, 45 s), then shows the same message without recording the
     hash.
5. **Without a ticket**, the agent behaves as today (code prompt). The support build's `agent.config.json` has `serverUrl`
   baked at build and **no tenant**. `tenant` becomes optional in config for the Talio transport. The code prompt then uses
   the saved tenant, and with none it shows the `/help` message.
6. **`join.json` can never set `serverUrl` or any other setting.** Only `link` is read from it.

**Forwarded links:**
- Whoever opens first joins, and the session then shows their **hostname and OS user**.
- After a link join the session waits for the technician's **Start** (D-W7). The technician sees "Joined: FIN-MAC-01 ·
  khamla (macOS 15)" and can press **Not this computer**, which ends the session.
- Even after Start, nothing works without the employee's consent **and** the security code the technician reads by phone.

**Mail scanners:**
- Fetching the page or the file does nothing: the link is used only by `join`.
- A sandbox that **runs** the file could use up the link. The technician then sees an unknown computer, rejects it, and
  sends a new link (documented, item 57).

### D-W7. The technician clicks Start after an automatic join

- On a **link** join the server does **not** send the consent request at once. The session gets `awaitingStart: true`, and
  the console shows **Start** and **Not this computer**.
- **Start** (`sessions.start`) runs today's `requestApproval`: the employee's consent dialog, then the security code.
- Without Start within **10 minutes** the sweep ends the session (`expired`).
- A **code** join is unchanged: the consent request goes at once, as today.

This is the owner's "the technician accepts/starts and the employee still consents". It also defeats forwarded links and
sandbox runs cheaply.

### D-W8. Detecting Mac or Windows, and the landing page

- `GET /d/<L>` serves a static page, `public/dl.html`, with no function call. It is one inline script under a strict CSP,
  in English, Thai or Lao from `navigator.language`. Its script:
  1. reads `L` from the path, calls `link.status {link}` on the function, and shows:
     - "Somchai P. from IT (Riverside Hotel) sent you this", or
     - "This link has expired or was already used. Ask IT for a new one.";
  2. detects the system with `navigator.userAgentData.platform` (Chromium) or the `User-Agent` (`Macintosh` / `Windows`);
  3. starts the download `/d/<L>/mac` or `/d/<L>/win` at once, and shows the first-open steps (D-W4 and D-W5), **Download
     again**, and "Other system".
- **Phone, tablet, Linux or unknown system:** "Open this e-mail on the computer that needs help", with two plain buttons.
- **iPadOS** reports a Mac `User-Agent`. It gets the Mac zip, which does nothing harmful there.
- **No JavaScript:** `GET /d/<L>/auto` lets the Worker choose from `Sec-CH-UA-Platform` (sent by Chromium by default) or the
  `User-Agent`, and answer `302` to `/mac` or `/win`, or serve the chooser page. A `<noscript>` block links it.
- **Downloads are not validated by the Worker.** The packages are public anyway (`/download/agent-*`). `L` is only checked
  for syntax and is copied into the file. Validity is decided at `join`. So the Worker needs no secret and makes no
  function call per download.

### D-W9. Where the packages are served from (free plan)

Sizes: Mac universal **86 MB** (0.1.0: 89,729,894 bytes), Windows about **37 MB**. Supabase Free has **5 GB uncached plus
5 GB cached egress** a month. Going over is not billed: the project gets a grace period, then **restrictions that would hit
all of Talio**, not just downloads.

| Origin | Supabase egress per download | Downloads a month before 5 GB |
| --- | --- | --- |
| Supabase Storage direct (today's `/download/*` redirect) | 37–86 MB | about **58 Mac** or **135 Windows**, shared with every other Talio API byte |
| Supabase Storage through the Worker with Cloudflare cache (`cacheEverything`, 30 days, versioned names) | only on a cache miss, per Cloudflare data centre; eviction is not under our control | typically under 1 GB a release, but not guaranteed |
| **Worker static assets (chosen)**, 24 MiB parts under `site/_pkg/<version>/` | **0** | unlimited by Supabase; each download costs 1 Worker request of the 100 000 a day |

- **Chosen: static assets.**
  - The release pin `app/pkg.json` (version, file names, part names, sizes, SHA-256, `mac.meta`) is committed to Talio.
  - `build.mjs` fetches the release files **at build time** from the T-Assistance GitHub release, verifies every SHA-256
    against the pin, splits them into parts and puts them in `site/_pkg/`. Users only ever see Talio addresses: the owner's
    rule "no GitHub links" is about what people see.
  - If the repository is private, the build needs a read-only token in Cloudflare's build variables (free).
  - Direct requests to `/_pkg/*` answer 404.
- **Fallback:** while `pkg.json` is absent, `/download/*` keeps today's redirect to Storage. `/d/*` answers "Not available
  yet".
- **Abuse:** a free Cloudflare rate-limiting rule on `/d/*/` (for example 20 requests per 10 s per IP) protects the shared
  100 000-a-day Worker budget. The same risk exists today for the whole site.

---

## 2. Component map

### 2.1 T-Assistance

| Path | New / changed | What |
| --- | --- | --- |
| `packages/protocol/src/talio.ts`, `schemas.ts` | changed | `TaJoinRequest`: exactly one of `code` or `link`; `tenant` required with `code`, absent with `link`. `JoinResult` gains `tenant?`, `awaitingStart?`, `company?`. |
| `packages/protocol/src/index.ts` | changed | `Session` gains `joinedVia?`, `awaitingStart?`, `link?` (3.1) |
| `packages/protocol/src/download.ts` | new | Pure: `JOIN_FILE`, `JoinTicketSchema`, `encodeWinTrailer` / `decodeWinTrailer`, `zipAppendEntry(meta, name, bytes) → {head, tail, total}`, `crc32`. The **same file** is used by the Worker (vendored), the package script and the agent |
| `packages/protocol/src/invite-text.ts` | changed | Section 5: one button; `HELP_URL`; `downloadPageUrl(L)`; `buildLinkText` |
| `packages/protocol/src/limits.ts` | changed | `linkTtlMinDefault: 60`, `linkTtlMinMax: 240`, `helpLinkTtlMin: 15`, `linksPerSession: 5`, `startTimeoutMin: 10`, `joinTicketBytes: 512`, `usedLinksKept: 50` |
| `agents/node-agent/src/ticket.ts` | new | Find, read, check and record the ticket; `state.json` (D-W6) |
| `agents/node-agent/src/config.ts` | changed | `tenant` optional with `transport: "talio"`; saved tenant from `state.json` |
| `agents/node-agent/src/session.ts`, `ui/*` | changed | `run({link})`; the "waiting for the technician to start" text; the link failure message |
| `agents/launcher/` (Cargo member) | new | `ta-launch` (D-W4); pure trailer and extract-path functions tested with `cargo test` |
| `scripts/package-agent.mjs` | changed | `--variant support` (an `.app`-only Mac zip, Windows `ta-launch` + payload exe, `serverUrl` baked, no tenant); `mac.meta.json`; 24 MiB parts; zip64/comment refusal; optional `.node` symlink |
| `apps/web-endpoint/` (help page source) | changed | Code-first `/help` mode; `help.lookup`; the download button (D-W1) |

### 2.2 Talio (module rule D0 plus the existing exceptions `app/downloads.js` and `public/help.html`)

| Path | New / changed | What |
| --- | --- | --- |
| `app/index.js` | changed | Routes `/help`, `/help/` → help page; `/d/<L>` → `dl.html`; `/d/<L>/(mac\|win\|auto)` → `downloads.js`; `/_pkg/*` → 404. Pass `ctx` to the handler |
| `app/downloads.js` | changed | `/download/agent-windows\|agent-mac\|agent-mac-intel` (generic; served from `_pkg` when pinned, else today's redirect) and `supportDownload(L, os, env, ctx)` (D-W3) |
| `app/build.mjs` | changed | Fetch the pinned release, verify, split into `site/_pkg/` (D-W9); copy `dl.html` |
| `app/pkg.json` | new | The release pin |
| `public/dl.html` | new | The landing page (D-W8), self-contained, no external loads |
| `supabase/functions/_shared/tassist/` | re-vendored | Protocol (`download.ts`, `invite-text.ts`) |
| `supabase/functions/talio-tassist/handle.ts` | changed | Public `help.lookup`, `link.status`; `join` with `link`; technician `sessions.email-link`, `sessions.start`; `settings` field `linkTtlMin` |
| `.../core/links.ts` | new | Mint, find, use and revoke links; status |
| `.../core/sessions.ts`, `invite.ts`, `memstore.ts`, `pgstore.ts`, `types.ts` | changed | `linkExpiresAt`, `awaitingStart`, `joinedVia`; the sweep; `HELP_URL` replaces `joinUrlFor(tenant)` |
| `supabase/sql/2026-12-14_tassist_links.sql` + `_checks.sql` | new | Section 4 |
| `src/tassist/Home.tsx` / the Start dialog (`InvitePanel.tsx`), `Live.tsx`, `Sessions.tsx` | changed | Section 6 |
| `src/tassist/Downloads.tsx` | changed | Two buttons (Windows, Mac); `AGENT_DOWNLOADS` loses `mac-intel` |
| `tests/tassist-links.mjs` (new), `tassist-download.mjs` (new), `tassist-help.mjs`, `tassist-invite.mjs`, `tassist-pages.mjs`, `tassist-pg.mjs` | new / changed | Section 9 |

---

## 3. Protocol additions (protocol 3, additive)

### 3.1 Types

```ts
// talio.ts — public join over the Talio transport
type TaJoinRequest =
  | { code: string; tenant: string; endpoint: EndpointInfo; deviceKey: DeviceKey; protocol?: number }
  | { link: string; endpoint: EndpointInfo; deviceKey: DeviceKey; protocol: 3 };        // link: /^[A-Za-z0-9_-]{43}$/
interface JoinResult {                       // existing fields, plus:
  tenant?: string;                           // link joins only: the agent saves it for later code prompts
  company?: string;                          // display name, sanitised
  awaitingStart?: boolean;                   // true after a link join (D-W7)
}
// Public, no auth:
type HelpLookupRequest  = { code: string };                       // 9 digits after normalizeCode
type HelpLookupResponse = { tenant: string; company: string; technician: VerifiedTechnician;
                            link: string; linkExpiresAt: string };
type LinkStatusRequest  = { link: string };
type LinkStatusResponse = { valid: true; company: string; technicianName: string; expiresAt: string };   // else 404

// index.ts — Session (all optional; old snapshots parse)
interface Session {
  joinedVia?: "code" | "link" | "web";
  awaitingStart?: boolean;
  link?: { state: "sent" | "opened" | "used" | "expired" | "revoked"; expiresAt: string; count: number };
}

// download.ts
const JOIN_FILE = "join.json";
const JoinTicketSchema = z.object({ v: z.literal(1), link: z.string().regex(/^[A-Za-z0-9_-]{43}$/) }).strict();
const WIN_JOIN_MAGIC = "TAJOIN01", WIN_PKG_MAGIC = "TAPKG001";
interface MacMeta { file: string; size: number; sha256: string; cdOffset: number; cdSize: number; entries: number;
  joinPath: string; dosTime: number; dosDate: number; parts: Array<{ name: string; size: number; sha256: string; role: "data" | "cd" }> }
interface WinMeta { file: string; size: number; sha256: string; parts: Array<{ name: string; size: number; sha256: string }> }
```

The ticket JSON is written compactly as `{"v":1,"link":"<L>"}` (63 bytes).

### 3.2 Technician actions

| Action | Request → response | Rules |
| --- | --- | --- |
| `sessions.email-link` | `{id, to: {kind:"person",username}\|{kind:"address",email}, lang}` → `{queued: true, linkExpiresAt}` | The session owner only; the session is `waiting_for_endpoint`. Same recipient rules and **shared** counters as D16: 5 e-mails per session (code and link together), 20 per technician an hour, 100 per company a day; plus ≤ 5 links per session. Mints `L` (kind `email`) and extends the session wait to the link expiry. Queues the mail in the same transaction. Audit `link_emailed` |
| `sessions.start` | `{id}` → `{session}` | The owner; `awaitingStart` is true. Runs `requestApproval`, clears the flag. Audit `session_started` |
| `sessions.end` | `{id, reason?: "not_this_computer"}` | Existing; with the reason audited as `endpoint_rejected` |
| `settings.get` / `settings.save` | `linkTtlMin` (15–240) | Administrator |

### 3.3 Public actions

These share the join failure window: 10 per IP in 15 min, and 200 per minute globally. Every failure answers with the same
404 body.

| Action | Rules |
| --- | --- |
| `help.lookup {code}` | `findCode(hash)`; licensed; session `waiting_for_endpoint`; code not expired; ≤ 5 links. Mints `L` (kind `help`, 15 min) and extends the session wait to it. **Does not use up the code.** Audit `help_lookup` (session, IP; never the code). |
| `link.status {link}` | Link found, not used, revoked or expired, and the session is waiting. The first valid call sets `opened_at` and audits `link_opened`. The session's `link.state` becomes `opened` and is published (the technician sees it). |
| `join {link}` | Link valid, then the same steps as a code join: `dropCode`; all links of the session are marked used or revoked; `endpoint_joined` with `via: "link"`; `awaitingStart = true`; the consent request is **not** sent yet. The answer adds `tenant`, `company` and `awaitingStart`. |

### 3.4 Sweep

A waiting session ends `expired` at `max(codeExpiresAt, linkExpiresAt)`. With `awaitingStart` and no Start within
`startTimeoutMin`, it ends `expired` and the agent is told as today (session ended).

---

## 4. Schema (additive only): `supabase/sql/2026-12-14_tassist_links.sql`

```sql
create table if not exists ta.join_link (
  token_hash  text primary key check (token_hash ~ '^[0-9a-f]{64}$'),
  company     integer not null,
  session_id  uuid not null,
  kind        text not null check (kind in ('email','help')),
  created_by  text not null,                       -- technician id (email) or 'public' (help)
  created_at  bigint not null,                     -- ms, like ta.code
  expires_at  bigint not null check (expires_at <= created_at + 4 * 3600 * 1000),
  opened_at   bigint, used_at bigint, revoked_at bigint);
create index if not exists join_link_session on ta.join_link (company, session_id);
alter table ta.join_link enable row level security; alter table ta.join_link force row level security;
create policy ta_company on ta.join_link using (ta.scope_ok(company)) with check (ta.scope_ok(company));
grant select, insert, update, delete on ta.join_link to ta_service;
-- like ta.find_code: security definer, executable by ta_service only, returns (company, session_id) for a hash
create or replace function ta.find_link(h text) returns table (company integer, session_id uuid) ...;
revoke all on function ta.find_link(text) from public, anon, authenticated;
alter table ta.settings add column if not exists link_ttl_min integer not null default 60;
-- (named check constraint added in a do-block, as in 2026-12-13: link_ttl_min between 15 and 240)
-- ta.janitor(): delete join_link rows 1 day after expires_at.
```

The checks file adds:
- RLS (a cross-company select returns 0 rows);
- `find_link` not executable by `anon` or `authenticated`;
- `expires_at` above 4 hours is refused;
- `link_ttl_min` outside 15–240 is refused.

`ta.session.rec` is JSON, so the new session fields need no column.

---

## 5. E-mail text (owner addition: one button, no download list)

**Template rules (changes to `invite-text.ts`, both mailed and copied text):**
- `INVITE_DOWNLOADS` is **no longer used in any text**. It stays exported but deprecated, for the Downloads page only.
- `HELP_URL = "https://talioenterprisesuite.cloud/help"` is the code e-mail's link.
- `InviteInput.joinUrl` is removed. The function uses `HELP_URL`, which also removes the tenant from the e-mail.
- `buildLinkText({lang, technicianName, technicianAccount, company, link, expiresAt, timeZone})` builds the no-code e-mail.
  - It checks that `link` matches the 43-character rule. The URL is `https://talioenterprisesuite.cloud/d/<L>`.
  - It contains **no code**, and the test asserts that no 9 digits in a row appear anywhere in it.
- **Talio mail frame:**
  - the first `Label: https://…` paragraph becomes the button (label 2–40 characters, no colon);
  - "Your help code: 123 456 789" becomes the large box (talio-sign v17, unchanged);
  - Thai or Lao comes first, English below; the frame shows one button.

**`one()` for the code e-mail (English; Thai and Lao translate the same lines):**

```
Somchai P. (somchai.p, Riverside Hotel) from IT would like to help you with your computer.

Your help code: 482 915 736

Valid until: 2026-12-14 10:30 (Asia/Vientiane)

Download support app: https://talioenterprisesuite.cloud/help

1. Click Download support app and type your help code.
2. Open the downloaded file. First time only: Windows, More info › Run anyway. Mac, System Settings › Privacy & Security › Open Anyway.
3. Check the technician's name, then type the security code they read to you.

IT will never ask you to install other remote tools. If you did not expect this, do not continue and call IT.
```

**`oneLink()` for the no-code e-mail:**

```
Somchai P. (somchai.p, Riverside Hotel) from IT would like to help you with your computer.

Download support app: https://talioenterprisesuite.cloud/d/k7Qx…(43)

1. Open the downloaded file. First time only: Windows, More info › Run anyway. Mac, System Settings › Privacy & Security › Open Anyway.
2. Check the technician's name, then type the security code they read to you.

This link works once, until 2026-12-14 11:20 (Asia/Vientiane).

IT will never ask you to install other remote tools. If you did not expect this, do not continue and call IT.
```

The subject lines are "IT support: your help code (Riverside Hotel)" and "IT support: download the support app (Riverside
Hotel)". The Thai and Lao lines are added to `STRINGS`. The button labels are "ดาวน์โหลดแอปช่วยเหลือ" and "ດາວໂຫຼດແອັບຊ່ວຍເຫຼືອ".
**Copy invitation** copies the code text. The link e-mail has no copy action (owner Q-W6).

---

## 6. Console UI (web now; the same pages in the technician app, D14)

**Start… dialog**, which also opens from Session key:
- **Code tab** (as D16):
  - the code, large;
  - "Tell the employee: **talioenterprisesuite.cloud/help**";
  - Copy code · E-mail the code · Copy invitation.
- **E-mail a link tab:**
  - the recipient (directory picker or a typed address, D16 rules) and the language;
  - **Send download link**;
  - "Sent to …@riverside.example. The link works once, for 60 minutes."

**Session status chip** (Live sessions, Home "My live sessions", the session window header), driven by the published
session:

| State | Chip | Actions |
| --- | --- | --- |
| link `sent` | Waiting for the employee to open the e-mail · 54 min left | Send again (new link, counts), End |
| link `opened` | The employee opened the link · downloading the support app | End |
| code waiting (way 1) | Waiting for the employee · code 482 915 736 | as today |
| `awaitingStart` | **Joined: FO-PC-02 · nita (Windows 11) — via link** | **Start**, **Not this computer** |
| after Start | Waiting for the employee to allow (then the security code step as today) | as today |
| `expired` | Link expired / Not started in time | Send a new link |

---

## 7. Security checklist (continues v2-complete items 1–51)

52. The 9-digit code never appears in any address, history entry, referrer or log. `/help` posts it in the request body.
    Grep and page tests assert this.
53. Link tokens: 256-bit random; only the SHA-256 is stored; `help` links last 15 min and `email` links ≤ `link_ttl_min`
    (≤ 240); there are ≤ 5 per session; they are single-use at `join`; all die when the session leaves waiting or ends.
54. `help.lookup`, `link.status` and `join {link}` failures share the join IP and global windows, and answer one identical
    404.
55. No anonymous session or queue item can be created. Links attach only to a session a licensed technician created; the
    lookup creates only bounded links to an existing session.
56. A link join never starts consent by itself: the technician's **Start** is required (10-min timeout). Consent and the
    typed security code stay exactly as in v1. The hostname and OS user are shown before Start.
57. Forwarded links and sandbox runs: the first opener joins; the technician can reject ("Not this computer"); nothing
    works without consent and the security code. The behaviour is documented in the console help.
58. `join.json` and the Windows trailer can carry **only** `link` (strict schema, ≤ 512 bytes). The agent never takes
    `serverUrl`, a tenant or any setting from them. The used-link list prevents retries, and pending files are deleted.
59. The Worker accepts only `^[A-Za-z0-9_-]{43}$` and `mac|win|auto`. It answers per-download responses with
    `Cache-Control: no-store`, `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer` and `Content-Disposition:
    attachment` with a fixed file name. It never logs the path. `/_pkg/*` is not reachable directly.
60. The audit, logs and tables never contain `L` or the code in clear. The mail queue (`esign.queue_at`) holds the e-mail
    text until it is sent: confirm its retention at go-live, for the D16 code too.
61. The packages are byte-identical to the pinned release apart from the appended bytes: `build.mjs` verifies every
    SHA-256, and `app/pkg.json` is reviewed in each release PR.
62. The Windows launcher verifies its payload SHA-256 before extracting. It extracts only under its own
    `%LOCALAPPDATA%` folder, refuses `..` and absolute names in the payload (zip-slip), refuses to run elevated, and starts
    only `node.exe` from the extracted folder by absolute path.
63. The e-mails have exactly one link each. The code e-mail's link is `HELP_URL`; the link e-mail's link is on the Talio
    host and carries no code (tests).

## 8. Audit events (new)

| Type | Source | Detail (never the code, `L`, or a full address) |
| --- | --- | --- |
| `link_emailed` | server | sessionId, linkId (first 8 hex of the hash), recipientDomain, recipientSha256, source, lang, expiresAt |
| `help_lookup` | server | sessionId, ip, linkId |
| `help_lookup_failed` | server (company 0 rate rows) | ip |
| `link_opened` | server | sessionId, linkId, ip (first valid status call only) |
| `endpoint_joined` | server | existing, plus `via: "code" \| "link" \| "web"` and linkId |
| `link_join_failed` | server | ip, reason (`not_found` / `expired` / `used`): counted like `join_code_failed` |
| `link_revoked` | server | sessionId, count, reason (`joined` / `ended` / `expired`) |
| `session_started` | server | sessionId, by |
| `endpoint_rejected` | server | sessionId, by, hostname |

The agent's local log mirrors them with linkId only.

## 9. Milestones (each green offline: Talio `npm run bundle && npm test`, T-Assistance `npm run typecheck && npm test` + `cargo test`)

### W1. The short `/help` address, one-button code e-mail, and downloads that join by themselves

**Scope:** D-W1–D-W6 and D-W8–D-W9; section 5's code e-mail; the Downloads page's two buttons.

**W1a, web (Talio), as built (commits 13979a4 / Talio 6e09f6b, then the review fixes):**
- Worker routes (`/help`, `/help/`, `/help.html`; frame protection);
- `help.lookup` (a right code returns the tenant, company, technician name and Talio username; failures share the join windows; successful lookups have their own per-address window and only the first one per session is audited);
- `ta.join_link` and the migration (groundwork, not applied by W1a);
- the help page's code-first mode;
- `invite-text.ts` (one-button code e-mail).

**Moved from W1a to W1b** (they need the tenant-less support build and the published packages, so W1b's acceptance owns them):
- `link.status` and `join {link}` (with `ta.find_link` / `ta.join_link` use);
- `dl.html`;
- `downloads.js` with `supportDownload`.

> **Deployment note (review H1, on hold).** W1a changes the e-mail and the page so that "Download support app" is the main action.
> Until W1b is done and the support builds are published (the bucket `tassist-downloads` is empty today, and the generic agent needs
> a `tenant` in its config), that button leads nowhere useful. Therefore the e-mail and page main action are NOT changed now and
> the talio-tassist invite change and the new `help.html` are NOT deployed before W1b. `help.lookup` and the Worker routes may ship
> alone. `/download/agent-mac-intel` keeps pointing at the x64 zip until a universal Mac build is published (`MAC_UNIVERSAL` in
> `app/downloads.js`, one switch, same change as the publication).

**W1b, agent and package (T-Assistance):**
- `download.ts`;
- `--variant support`;
- `ta-launch`;
- `ticket.ts`;
- the config change.

**Accept (offline):**
1. **`tests/tassist-links.mjs`** (`handle()` + MemStore, fake clock):
   - **Lookup:**
     - a right code returns `L` and the tenant, and the code still works afterwards;
     - a wrong code → 404; the 11th failure from one IP → 429;
     - an expired code → 404;
     - a 6th link → 429.
   - **Joining by link:**
     - `join {link}` → 200 with `tenant` and `awaitingStart: true`, and **no** `consent_request` mail row;
     - a second `join` with the same `L` → 404; another link of the same session → 404; the code → 404;
     - a link past its 15 min → 404 and the session `expired` (the sweep).
   - **Status:** `link.status` sets `opened` once (one audit row after three calls).
   - **Audit:** a string search over the whole audit and every table finds no `L` and no code.
2. **`tests/tassist-download.mjs`** (Node, `downloads.js` with a fake `env.ASSETS` serving parts made in the test from a
   fixture zip and a fixture exe written by `download.ts`'s own writer):
   - **Mac:**
     - `/d/<L>/mac` returns exactly `Content-Length` bytes;
     - the result passes `unzip -t` (skipped with a reason if `unzip` is missing) **and** the pure reader in
       `download.ts`;
     - it holds `…/Contents/Resources/join.json` equal to `{"v":1,"link":L}` with a correct CRC;
     - every original entry is byte-identical.
   - **Windows:** `/d/<L>/win` = the fixture bytes + a trailer that `decodeWinTrailer` parses.
   - **Refusals:** a 42- or 44-character `L`, other characters, or an unknown os → 404.
   - **Detection and HEAD:**
     - `/auto` with `Sec-CH-UA-Platform: "macOS"` → 302 `/mac`;
     - an iPhone `User-Agent` → the chooser HTML;
     - `HEAD` → headers, no body.
   - **Headers:** `no-store`, `nosniff`, `attachment`.
   - **Piping:** the part bodies are piped, never read by JS (the fake bodies throw on `getReader()` from user code;
     `pipeTo` is allowed).
   - `/_pkg/x` → 404.
3. **`tests/tassist-help.mjs`** (Playwright, existing harness):
   - `/help` with no hash shows the code step;
   - typing the code calls `help.lookup` with the code in the body, and no URL in the page's history or navigations
     contains the 9 digits;
   - the Download button points to `/d/<L>/mac` under a Mac `User-Agent` and `/win` under Windows;
   - the browser-share fallback joins with the code (existing assertions);
   - the old `#t=` link works as before.
4. **`tests/ta/protocol/invite-text.test.ts`, `tests/tassist-invite.mjs`:**
   - the code e-mail has exactly one `https://` URL per language block, equal to `HELP_URL`;
   - there is no `/download/agent-` anywhere;
   - the three steps are present;
   - the large-box line still matches the frame's regex.
5. **T-Assistance vitest:**
   - **Pure functions:** `zipAppendEntry` (offsets, sizes, CRC against `node:zlib.crc32`), trailer round trips, and the
     refusal of zip64 or a comment.
   - **Agent `ticket.ts`:**
     - a Mac `join.json` in a temp Resources folder → `join {link}` and no `askCode`;
     - a pending file is deleted after use;
     - a used hash → the code prompt;
     - a 404 → the message and the hash recorded;
     - a network error → 3 retries (fake timers) and the hash not recorded;
     - an oversize or extra-key file → ignored;
     - `serverUrl` in `join.json` is ignored (the schema refuses it);
     - the saved tenant is used by a later code prompt.
   - **Package script (pure parts):**
     - the support Mac zip has the `.app` at the top and `agent.config.json` without a tenant;
     - `mac.meta.json` matches the end record;
     - the parts are ≤ 24 MiB and their concatenation hashes to `sha256`.
6. **`cargo test -p ta-launch`:**
   - trailer parsing with and without a join trailer;
   - a bad payload hash is refused;
   - zip-slip names are refused;
   - the extract path is under `%LOCALAPPDATA%`;
   - an incomplete folder (no `.complete`) is extracted again.

**[HW]**
- **Windows 11:** SmartScreen path, Edge and Chrome "uncommon download" → Keep, Defender scan clean, the agent joins
  automatically, consent and the security code work.
- **macOS 13.3, 14 and 15:** Safari auto-unzip and Chrome; the Open Anyway path; translocation (the agent reads
  `join.json`); Terminal opening `run-agent.command` from a quarantined bundle; a second open of the same app → the code
  prompt.
- **Staging Worker:** CPU time under 5 ms per 86 MB download (`wrangler tail`).

### W2. E-mail without a code

**Scope:** D-W7; `sessions.email-link`, `sessions.start`, `settings.linkTtlMin`; section 5's link e-mail; section 6.

**Accept (offline):**
1. **`tests/tassist-links.mjs`:**
   - **Sending:**
     - the owner of a waiting session sends a link → one queued mail whose text has exactly one URL `/d/<43 chars>` and
       **no** 9-digit run;
     - the session wait is extended to 60 min;
     - D16 limits are shared: 3 code mails + 3 link mails → the 6th → 429;
     - 20 per technician an hour (fake clock);
     - a non-owner → 403;
     - an ended session → 409;
     - a typed address outside `invite_domains` → 400.
   - **After the join:**
     - `join {link}` → the console snapshot shows `awaitingStart` and the endpoint's hostname;
     - `sessions.start` by the owner → a `consent_request` to the endpoint; by a non-owner → 403;
     - no Start in 10 min → `expired`;
     - `sessions.end {reason: "not_this_computer"}` → `endpoint_rejected`.
   - **Status:** `link.status` → the published `link.state = "opened"`.
   - **Audit:** `link_emailed` has the domain and hash only.
2. **`tests/tassist-pages.mjs`:**
   - the Start dialog has the Code and E-mail a link tabs;
   - sending shows "Sent to …@domain";
   - the chips follow the scripted states `sent → opened → Joined (Start, Not this computer) → waiting for consent`;
   - Start calls `sessions.start`;
   - the settings page saves `linkTtlMin`, and 10 or 300 is refused.
3. **The fake agent in `tests/ta/fake.mjs`** gains a `--link L` mode: it joins by link, waits for the consent request
   after Start, and completes the SAS. It is used for the walk-through.

**[HW]** A real mailbox receives the framed mail with one button (staging); the whole way 2 on Windows 11 and macOS 15.

### W3. Jump: agent installers for servers and company computers (existing M3 + M4 + M8b, mapped to the board)

There is nothing new to invent. M3-W and M4-W (server and pages) and M4-A + M8b (service, MSI and pkg) deliver it. The
mapping to the approved **TAAdmin "Agent installer wizard"** board and the gaps follow.

| Board element | Design source | Status |
| --- | --- | --- |
| Menu "Agent installers" with tabs New installer · Installers made (n) · Downloads | D6/6 Administration; `src/tassist/Installers.tsx` (today a placeholder that says "come with the computer list in v2") | M4-W |
| Computer group * ("Only technicians allowed for this group can connect.") | `installers.create.groupId`, `group_grant` | M3-W / M4-W |
| Installer works for: 1 day / 7 days ("After this, the installer can no longer enrol a computer.") | `ta.enrolment.expires_at ≤ 7 days` | M4-W |
| For: Windows (64-bit) / macOS | `platform`; MSI / pkg (D11) | M8b |
| Tag | `tag` | M4-W |
| When someone is signed in: Ask the person first / Connect, and show a banner | `whenPresent: ask \| notify` | M4 |
| When no one is signed in: Senior technicians may connect / Nobody may connect | `whenNobody: senior \| nobody` → local `allowWhenNobody` | M4 |
| Connection: Always ready / Standby until asked | `connection` (D5) | M4 |
| Remove a computer offline for: 90 days / Never | `removeOfflineDays` (janitor) | M4 |
| "A hidden mode is not offered." | D4, checklist 29 | — |
| Make installer → token shown once, `enrol.json` | `installers.create`, D6 warning text | M4-W |
| Computers appear in Computers and groups as Pending approval, then Jump (TAOverview: FO-PC-01, POS-SRV-01 "No one signed in") | D6, 4.4 | M3-W / M4 |

**Gaps to close in M4 (no new milestone):**
- **G1. Installer choices and the group policy.** The board takes policy choices per installer; D4 keeps the policy per
  group and copies the installer's choices into the computer's **local cap**. Decision: the wizard pre-fills from the
  group's policy. What the administrator picks becomes the **local floor** in `enrol.json` → `agent.config.json`:
  `allowWhenNobody` (exists) and **a new `unattended.whenPresentFloor: "ask" | "notify"`**. The agent applies the stricter
  of the group policy and the floor, so a later group change to `notify` cannot loosen an installer made with "ask". This is
  added to D4's local cap (item 36) and tested in M4 vitest.
- **G2. Fields that are not on the board:** `caps`, `hours`, `maxMinutes` and `requireReason` live in the **group policy
  editor** (Computers and groups), not in the wizard. The wizard shows a one-line summary: "Group policy: commands and
  files, Mon–Sat 07:00–22:00, 4 h max".
- **G3. Standby interval mismatch:** D5 says 15 min, section 9 and Q4 say 30 min. Use **30 min** for standby, and say so on
  the board label tooltip.
- **G4. Servers** (POS-SRV-01, Windows Server 2025). Add Windows Server 2022 and 2025 to the M4 [HW] list (today only M6
  lists them). On Server Core there is no tray: "Get help" is absent, and the banner rule applies only when someone is
  signed in to a console session.
- **G5. Installers made (n) list.** It needs columns: Group, For, Tag, Made by, Expires, Computers enrolled (`used`),
  State, Revoke.
- **G6. Downloads tab:** until M8b ships the MSI and pkg, the unattended download is not installable as a service. The tab
  says so, and does not offer a zip with `enrol.json`.
- **G7.** A company-signed Mac build cannot carry `join.json` (D-W5). Ways 1 and 2 use the unsigned support build;
  signed builds are for W3 computers.

**Accept:** the existing M3 and M4 acceptance lists, plus:
- `tests/tassist-pages.mjs`: the wizard renders the board fields **in the board's order with the board's wording** (three
  languages); "Installers made (n)" shows the G5 columns;
- vitest: `whenPresentFloor: "ask"` with a group policy of `notify` → ask (G1);
- the M4 [HW] list adds Windows Server 2025 with nobody signed in → a senior Jump works and a non-senior is refused.

## 10. Free-plan budget additions

| Item | Cost |
| --- | --- |
| Function calls per way-2 session | about 6 (email-link, 1–2 status, join, start) + the live session as today. For 40 sessions a day, about 7 000 a month: negligible against 500 k |
| Function calls per way-1 lookup | 1 more (`help.lookup`) |
| Worker requests | 2–3 per download (page + file); shared with the site's 100 000 a day |
| Worker CPU | piping only; target under 5 ms per download (staging gate); limit 10 ms |
| Supabase egress for packages | **0** with static assets (D-W9). Without them: 37–86 MB per download against 5 GB a month |
| Database | `join_link` rows are deleted 1 day after expiry: under 1 MB |

## 11. Out of scope

- Signed or notarised packages, and per-download signing.
- The token inside a company-signed Mac bundle.
- A custom URL scheme for repeat sessions.
- "Copy link" for chat apps (owner Q-W6).
- Linux support downloads.
- Mobile agents.
- A per-company `/help/<slug>`.
- Download counting at the edge.
- A rate-limit rule beyond the one free Cloudflare rule.
- A pre-joined web endpoint without the code.

## 12. Owner decisions (each with a proposed default)

| # | Question | Proposed default |
| --- | --- | --- |
| Q-W1 | How long does an e-mailed download link work? | **60 minutes** (settable 15–240). The code's 10 minutes is too short for e-mail, download and the first-open steps. |
| Q-W2 | After the app joins by itself, must the technician click **Start** before the employee is asked to allow? | **Yes.** It shows which computer joined, and stops forwarded links and mail-scanner test runs. |
| Q-W3 | `/help` without a company in the address: the code alone finds the company. | **Accept.** The company key was never secret; the guessing limits stay the same. |
| Q-W4 | Serve the app files from Talio's Cloudflare site (copied from the GitHub release at deploy) instead of Supabase Storage. | **Yes:** it costs 0 of the 5 GB Supabase allowance (an 86 MB Mac file would otherwise allow only about 58 downloads a month). It needs a read token if the repository is private. |
| Q-W5 | Windows support app as one `.exe` (new small launcher). Each download is unique, so Windows and browsers will always warn "uncommon" until it is signed. | **Accept** (free; the e-mail and the page show the two clicks). |
| Q-W6 | Also offer "Copy link" (to paste into chat) next to "E-mail a link"? | **Not now**; e-mail only. |
