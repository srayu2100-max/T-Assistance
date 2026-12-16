# M4-A + M8b review: unattended agent, Rust helper parts and unattended installers

An independent security and correctness review. I only read the code; nothing was changed or committed.

- **Code reviewed:** `feature/m4-agent`, commits `feature/m4-protocol..HEAD`: d30cf4b, 70e36fe, 11a9690, 86da756, c1fe977 and 3e2ca32.
- **Server it must match:** Talio `claude/tassist-m4-server` (`handle.ts`, `core/devices.ts`, `core/assets.ts`, `core/sessions.ts`).
- **Yardstick:** `docs/design/v2-complete.md` D1, D3–D6, D10, D11, 3.5, 3.6, 5.3, 5.4, 7, 8 and the M4 acceptance list.
- **Scratch files:** `/home/claude/scratch/review-m4a/` (logs and `pull-probe.ts`).

## Overall verdict: **not ready**

The core of the work is sound:
- the device proof, the counter reserve, the enrol proof and `deviceSig`;
- the local cap intersection, which can never be widened by the server;
- refusals that are never downgraded;
- the device key behind `ta-helper devkey` (DPAPI with a protected ACL, or a 0600 root file);
- the Realtime client that trusts nothing in a frame;
- the strict config parsing.

Two High findings block merge, and the installers' CI does not produce either package:
- **H1:** in service mode, file operations run as SYSTEM/root and are not confined. A technician with plain `files_pull` can read any file on the computer, including the device key.
- **H2:** "Get help" sessions (queue Accept, which the server makes *attended*) are run as unattended sessions. The person's consent and the typed code are skipped, and the session can never be confirmed.
- **H3:** the CI job that builds the MSI fails, and the pkg job is cancelled with it.

## Findings

### High

**H1. Service-mode file operations run as SYSTEM/root, and a pull can read any path on the computer, including the device key.**
- Where:
  - `agents/node-agent/src/requests.ts:384-389` (push) and `:523-528` (pull) only change *which home* is used;
  - the I/O still runs in the service process;
  - `ops/files.ts:267-310` `preparePull` resolves the path with `realpath` but never checks that it lies inside `home`;
  - `vetRequestedPath` (`:249`) accepts absolute paths;
  - `ServiceUi.approveFile` (`service/ui.ts:68`) always answers true;
  - `forbiddenDirs` is only the log folder (`session.ts:240`), so the data folder with `device.key` and `state.json` is not excluded.
- Probe (`/home/claude/scratch/review-m4a/pull-probe.ts`): `preparePull("/etc/hostname", { home: <other dir> })` resolves and hashes `/etc/hostname`.
- Scenario:
  - A technician with `files_pull` and no `elevated` pulls `/Library/Application Support/T-Assistance/device.key`. On macOS that is the raw scalar.
  - On Windows they pull `C:\ProgramData\T-Assistance\device.key`. The DPAPI blob is machine scope, so it can be unwrapped with `shell`, which runs as the user, using entropy `"T-Assistance device key v1"` from the open-source helper.
  - With the key they can impersonate the computer to the server and sign `deviceSig` for a fake computer (MITM of technicians).
  - They can also read other users' files and `/etc/master.passwd`, which escapes "runs as the signed-in user" and "elevated is separate" (D4).
  - Push writes as root into the user's folders. It is protected only by lstat checks done as root, which is a time-of-check/time-of-use (TOCTOU) window, while the user controls the folders.
- Fix:
  - Perform file I/O as the console user, unless `elevated` is effective. On Windows, run it through `runas-user`, or open the file in the user's context with an impersonation token. On macOS, use a child that has dropped privileges to the uid and gid.
  - In service mode, also confine pulls to the user's home after `realpath`.
  - Add the data folder, the install folder and `/Library/Logs` to `forbiddenDirs`.
  - Add a test: a pull of `device.key`, or of an absolute path outside home, is refused.

**H2. Help-request sessions are handled as unattended sessions, and are broken.**
- Where:
  - `service/service.ts:362-440` (`onJump`) ignores `queueItemId` (`protocol/src/device.ts:89`). It applies `decideJump` and `ServiceUi`, which grants by policy, and starts `AgentSession` with `unattended`.
  - The server's `queues.accept` (`talio core/queues.ts:74`) creates `kind: "attended"`. Its `deviceAccept` puts the session in `waiting_for_consent`, and the console does not do the device-key step for attended sessions (`talio src/tassist/link.ts:123`), so it never sends `device_verified`.
- Result:
  - Under `notify` or `nobody`, the attended session's consent is granted by policy without asking the person who pressed Get help. D6 and 4.4 say consent plus the typed code.
  - The agent waits forever in `verifyPending` for `device_verified` (`session.ts:821-826`), which never comes. The code is never confirmed, so the session cannot be used in any mode, and under `ask` the code dialog never appears.
  - The fake Talio (`test/helpers/fake-talio.ts`) has no queue Accept, so no test catches this.
- Fix:
  - When `queueItemId` is not null, or the session's endpoint `mode` is `"attended"`, run the attended flow: the consent dialog through the helper, the typed code always, and no `device_verified`.
  - Add an end-to-end test against a fake that mirrors `queues.accept`.

**H3. CI does not build the installers it is claimed to build.**
- Run 49782565287 (head 3e2ca32):
  - `unattended-windows` fails at `wix extension add --global WixToolset.Util.wixext` with `WIX7015: You must accept the Open Source Maintenance Fee (OSMF) EULA to use WiX Toolset v7`;
  - `unattended-mac` is cancelled with it.
- The generated `.wxs` has therefore never been compiled. `dotnet tool install --global wix` is unpinned: it pulled v7 against a v4 schema, and that is also a supply-chain risk.
- Fix:
  - Pin `wix` (for example `--version 4.0.x` or `5.0.x`) and the extension to the same version.
  - Set `fail-fast: false`.
  - Get both jobs green, then attach the run to the PR.

### Medium

**M1. Any two 401s in a row permanently un-enrol the computer and destroy its key.** This includes a disable.
- Where: `service/device.ts:105-108` throws `DeviceRevokedError`, and `service.ts:445-455` clears the state and calls `key.destroy()`.
- What happens:
  - The server answers 401 to a *disabled* computer (stage 2), so disabling destroys the key, and "Enable" in Talio can never bring the computer back. The design (`assets.disable`/`enable`) treats disable as reversible.
  - Any proxy or middlebox, or a future server bug, that returns 401 twice also wipes the enrolment.
- Fix:
  - On 401, stop and keep the key.
  - Retry `device.state` with backoff (for example hourly).
  - Delete the key only on an explicit `revoke` mail, or after a long period of continuous 401s; document the period.

**M2. The banner is tied to "present", not to "signed in"** (no-hidden-mode risk).
- Where: `service/ui.ts:89-91` skips the standing banner when `present()` is false. Present means unlocked and with input in the last 10 minutes.
- What happens:
  - With someone signed in but idle or locked, shell and files work with no banner.
  - When the person returns, the banner appears only on the next 15-second presence poll (`service.ts:425-433`).
- Presence on Windows comes from WTSINFOEX `LastInputTime` (`helper/src/win/presence.rs`). If that value is stale for the console session on some builds, an active person is read as "nobody". They then get no banner and no `ask`, and only the senior rule applies. This must be verified on real Windows 10 and 11.
- Design 5.3/D4: "The banner shows whenever a technician is connected and someone is signed in."
- Fix: show the standing banner whenever a console user exists, whatever their idle or lock state. Keep "present" only for choosing the `ask`/`notify` versus `nobody` rule.

**M3. On macOS the desk helper runs as root inside the person's GUI session.**
- Where: `service/runas.ts:38`. `launchctl asuser <uid>` changes the bootstrap namespace, not the uid, so capture, input, the banner and the `osascript` dialogs run as root.
- The design says the per-user part runs in the user's context (a per-user LaunchAgent).
- Risk:
  - A root GUI process sits in a user session.
  - TCC attribution is uncertain.
  - Any future dialog with file panels runs as root.
- Fix: start `desk` through `launchctl asuser <uid> sudo -u <user>`, or drop privileges in the helper (`initgroups`/`setgid`/`setuid` to the console user) before any AppKit use. Verify Screen Recording on a real Mac.

**M4. Windows data folder ACL: confirm that it is protected.**
- Where: `scripts/lib/unattended-win.mjs`, the `DataFolder` component, uses `util:PermissionEx` for SYSTEM and Administrators.
- Unless the DACL is *protected*, the ACEs inherited from `%ProgramData%` stay. Those include BUILTIN\Users "create files/folders" and CREATOR OWNER full control.
- If they stay, a standard user can, before the first enrolment:
  - plant `enrol.json`. With `tenant` unset in the config, that can enrol the computer into the attacker's own company on the same server, and it also sets the local cap from the attacker's policy;
  - pre-create `device.key` through `ta-helper devkey init`. The user then owns the file and can re-grant themselves access via WRITE_DAC. `run_native` on Windows has `check_mode: false`, so the owner is never checked.
- Fix:
  - Set a protected DACL on the folder: a custom action with `icacls /inheritance:r`, or SDDL `D:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)`.
  - Check on load that the owner of `device.key` is SYSTEM or Administrators.
  - Require `tenant` in an unattended config.

**M5. CI permissions.** `release-agent.yml` sets `permissions: contents: write` at workflow level, so the pull_request jobs get a write token while they run `npm ci` and `cargo build` (third-party code). Fork PRs get a read-only token anyway; same-repo PRs do not. Fix: `permissions: contents: read` at the top, and `contents: write` only on the release (`package`) job. No secrets are exposed to PR jobs (`vars.TASSIST_FUNCTION_URL` is used only in `package`).

### Low

- **L1. Help spool: a local user can stall the service.**
  - Where: `service/helpspool.ts:26-29`.
  - `lstatSync`, then `readFileSync` by path, is a TOCTOU window. The console user can swap their own file for a FIFO after the lstat (they own it, even in the sticky directory). The synchronous read then blocks the root service's event loop, including live sessions.
  - Symlink swaps leak only JSON files that carry a `problem` field.
  - Fix: `open(O_RDONLY|O_NOFOLLOW|O_NONBLOCK)`, then `fstat` the descriptor (regular file, uid, size ≤ 4096), then read from the descriptor.
  - Otherwise the spool is sound: 1733, an owner and name-uid check, a per-round limit, and other users' files are deleted unread.
- **L2. Senior rule for invited technicians.** The agent checks `senior_technician` only for the Jump owner (`decideJump`). `ServiceUi.askParticipant` grants an invited participant in `nobody` mode without the check. The design says the agent checks again. The participant snapshot carries the roles.
- **L3. `approveFile` and `approveCommand` always answer true**, even under `ask` with the person present. That differs from the attended per-file approval for pulls; see the verdict on deviation 6.
- **L4. Heartbeat `os` is set to `process.platform`** (`service.ts:285`). The server stores it over the real OS name, so Talio shows "win32"/"darwin".
- **L5. Realtime client.**
  - A bell flood queues an unbounded chain of polls (`pollNow`). Coalesce them to one pending poll.
  - No heartbeat reply is checked, so a half-open socket goes unnoticed until the 15-minute heartbeat.
- **L6. The MSI leaves `%ProgramData%\T-Assistance`** (including `device.key`) on uninstall. Document this or remove the folder.
- **L7. Tests: unhandled rejections during teardown.** Writes to `logs/agent-log.jsonl` after the temporary folder is removed (`service-enrol`, `service-session`). Stop the service in `afterEach` before removing the folder.
- **L8. macOS layout differs from D11.** There is no `/Applications/T-Assistance Agent.app`; the binaries sit under `/Library/Application Support/T-Assistance/agent`, and the labels are `.service` and `.tray`. TCC attribution for capture then falls on bare unsigned binaries. Either the owner accepts this, or the pkg uses the .app.

## Focus items checked

| Item | Result |
| --- | --- |
| No hidden mode | Mostly ok: view always needs a confirmed viewing banner, and the banner's End session ends the whole session. Caveat: M2. |
| Consent or banner before any operation | ok for unattended, except H2 (Get help) and M2. |
| Local cap never widened | ok. `effectivePolicy` = server ∩ `maxCaps`; `allowWhenNobody` false forces `nobody`; the grant is requested ∩ effective; refusal is never a downgrade. The cap is read only from `agent.config.json`, and the strict parser rejects unknown keys. |
| `deviceSig` | ok. `deviceCommitMessage(sessionId, pid, commitment)` is signed by the device key, and `device_verified` is accepted only for the committed peer while it is up (`session.ts:833-845`). |
| Device key storage | ok. DPAPI machine scope with entropy, a protected SDDL `D:P(SY,BA)` (`win/secure.rs`), `create_new`. macOS 0600, owner and mode checked, root only. Never logged; the Node side sees only the JWK and signatures. Caveats: H1, M4. |
| runas-user | ok on Windows: the console token from `WTSQueryUserToken` (filtered under UAC), started suspended, then put in a job and resumed; SYSTEM only for `elevated`, checked twice (`requests.ts`). macOS: see M3 (desk) and H1 (files). |
| Service paths | Program Files and the root-owned install directory are admin-only. The service host finds node and main from its own location (`svc.rs`). `ENROLFILE`/`CONFIGFILE` are copied by a deferred SYSTEM custom action; the properties come from the administrator, which is acceptable. See M4. |
| enrol.json | ok. The URL must equal the configured server, and the tenant is checked when configured. The file is removed after enrolment; the token is never logged; a rejected token is remembered by its hash. |
| Realtime | ok: exact topic match, payload ignored, 64 KiB cap, no redirects, backoff, a poll after every join. See L5. |
| Revoke | Works, but too eagerly (M1). |
| MSI and plist | The plists are valid (daemon `KeepAlive`, agent `LimitLoadToSessionType=Aqua`); postinstall sets ownership and modes. The MSI is uncompiled (H3) and its ACL unconfirmed (M4). |
| Universal lipo check | ok. `build-unattended.mjs` requires exactly `arm64 x86_64` for `ta-helper` and `node/node` (`lipo -archs`, falling back to the fat header, and `""` fails). CI checks again; `node_datachannel.node` is merged fat by `package-agent.mjs`. |
| CI | M5, H3. |

## The fake Talio compared with the real server

| Item | Result |
| --- | --- |
| Proof string | Matches: both use the protocol's `deviceProofMessage`. |
| Header names | Match. |
| 32-counter window | Matches `take_asset_counter`. |
| Enrol proof | Matches: `deviceEnrolMessage(tenant, sha256hex(token))`, the same as `enrolProofOk`. |
| Endpoint proof domain | Matches: `tassist-http-v2`. |
| `session-refuse` after accept | Accepted by the real server (`deviceRefuse` only needs a live session), so deviation 1 works. |
| Queue Accept | **Not modeled:** an attended `jump` with `queueItemId` (cause of H2). |
| Heartbeat rate limit | Not modeled: the real server allows 1 a minute (429, `retryAfter` 60). The agent copes. |
| `device.help` while pending | Not modeled: the real server answers 403. |
| Answers to a disabled computer | The real server answers 401 to every call (M1). |
| Jump filter | Not modeled: the real server filters Jumps that are no longer `waiting_for_endpoint`. |

## Verdict on each deviation

1. **Ask means accept first, then ask (60 s against a 30 s accept window), with refusal through `session-refuse`: acceptable.** The server accepts the refusal after the accept and ends the session `declined`. Nothing works before consent.
2. **The local cap is written from the enrol.json policy on first enrolment when it is missing: acceptable.** D4 says the cap is "copied from the installer's policy at install time". This does that at first enrolment, from the same file, and never overwrites an existing cap. Conditions:
   - the folders that can supply `enrol.json` must be admin-only (M4);
   - a cap that cannot be written must keep failing closed (today it does: the next run without the file refuses with `local_cap`);
   - the owner should know that the cap then equals the group policy at the time of enrolment.
3. **`enrol.json` URL must match the configured server: acceptable and good.** Also require `tenant` in unattended configs (M4).
4. **Windows idle from WTS `LastInputTime`: acceptable only if verified on hardware.** A value of 0 maps to unknown, which counts as present; a stale non-zero value maps to nobody. Combine with M2.
5. **Unknown presence counts as present: acceptable.** Better: under unknown, apply the senior rule as well as `ask`/`notify`.
6. **The consent dialog is all-or-nothing: acceptable.** The code actually keeps a subset. Under `ask`, keep per-file approval for pulls (L3).
7. **Service-mode files confined to the user's home: not acceptable as built.** Only push is confined, and the I/O runs as SYSTEM/root (H1).
8. **Phoenix `vsn` 1.0.0: acceptable.** Supabase supports it.
9. **The `session.ts` pre-link send queue: acceptable.** It is bounded by the connect and is a correct fix.
10. **macOS tray spools Get help text to a 1733 folder: acceptable after L1.** Ownership and name-uid checks, the size limit, the per-round limit and the deletion of others' files are right. Injection is not possible: the text only goes as JSON to `device.help`.
11. **A fake Talio built from the protocol schemas: acceptable as a unit fake, but it missed H2 and M1.** Add queue Accept, the heartbeat limit, 401 on disable, and 403 for help while pending.

## Tests (rerun by the reviewer)

| Check | Result |
| --- | --- |
| `npm run typecheck` | clean |
| `npm test`, full run | 1012 passed, 1 failed, 2 skipped (1015). The failure is `rtc-client client.test.ts` "computes a 6-digit SAS", a load flake; 3 unhandled teardown rejections (L7). |
| `rtc-client` project alone | 29 passed |
| The five service test files alone | 58 passed |
| `cargo test -p ta-helper` | 93 passed |
| `cargo check -p ta-helper`, targets `x86_64-pc-windows-gnu`, `aarch64-apple-darwin` and `x86_64-apple-darwin` | clean |
| CI "CI" | success |
| CI "Release agent packages" | Windows failed (H3); Mac cancelled |

---

## Re-review (12 commits, 3e2ca32..48bd64c)

Read-only re-review. Test logs are in `/home/claude/scratch/review-m4a/rr/`.

### Verdict: **ready after fixes**

One item needs proof on a real Windows machine before merge (R1). Everything else from the first review is fixed, or is left as an owner decision (L8).

### Each earlier finding

| # | Status | Evidence |
| --- | --- | --- |
| H1 | **Fixed** | `service/fileworker.ts`: every push and pull is done by `agent file-worker`, started as the signed-in person. `asUserCommand` (`service/runas.ts`) uses `runas-user` on Windows and `launchctl asuser <uid> /usr/bin/sudo -n -u <user> -H` on macOS (the user name is checked with a regex). The worker refuses elevated rights (`main.ts`, `privilegeProblem`). `preparePull` with `confineTo` checks the path against the home folder after `realpath`. The agent's own folders are forbidden (`service.ts` `agentFolders`). A worker that cannot start means a refusal. Tests are in `service-files.test.ts`. |
| H2 | **Fixed** | `service.ts`: when `queueItemId` is set, `decideHelp` applies. A person must be signed in; the grant is requested ∩ attended capabilities ∩ local cap; the mode is always `ask` and the typed code is required. In `session.ts` there is no `deviceSig`, no `device_verified` wait, no auto-consent and no `elevated`. The fake Talio now models queue Accept, and `service-help.test.ts` covers it. |
| H3 | **Fixed** | WiX is pinned to 4.0.5 and the Mac job runs on `macos-latest`. Runs 49884575172 and 49884574911 on 48bd64c: both packages built, CI green. |
| M1 | **Fixed** | `unauthorized()`: a 401 keeps the key and the enrolment, ends any session and stops the doorbell, then retries at the heartbeat pace. The enrolment is cleared only after 30 days of unbroken 401s. A heartbeat 429 falls back to `device.state`. Abuse is limited: only the server or a TLS man-in-the-middle can produce 401s, and they could block the computer anyway. A clock jump forward during a 401 run clears the enrolment early (Low, R4). |
| M2 | **Fixed** | The banner now follows "signed in", not "present" (`service/ui.ts`). Unknown presence now applies the senior rule as well as ask or notify (`unattended.ts`). The Windows idle source is still marked as needing a hardware check. |
| M3 | **Fixed in code** | The desk helper and the file worker run under `sudo -u` (which calls `initgroups`); only the command line is unit-tested. Screen Recording and Accessibility permissions for the helper running as the user must be checked on a real Mac. |
| M4 | **Partly fixed; see R1** | `win/secure.rs`: `secure_dir` refuses a folder whose owner is not trusted, then sets the protected DACL `D:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)`. `check_acl` (owner check plus no write ACE for an untrusted SID) runs before every key read and at service start. `tenant` is now required. |
| M5 | **Fixed** | `contents: read` at the top. `contents: write` is only on the `package` job, which has `if: github.event_name != 'pull_request'` and was skipped in the PR run. No secrets reach PR jobs. |
| L1 | **Fixed** | The help spool is read with `O_NOFOLLOW` and `O_NONBLOCK`, then `fstat` on the descriptor (regular file, uid, size) and a bounded read. |
| L2 | **Fixed** | The senior rule is applied to invited technicians in `nobody` mode, using the roles from the snapshot. |
| L3 | **Fixed** | `file.ask` / `file.result` (helper protocol): asked under `ask` once the path and size are known. Path and name are cleaned and bounded; the timeout is clamped to 1–600 s; a "busy" flag prevents two dialogs at once; no answer means "no". |
| L4 | **Fixed** | The real OS name is sent. |
| L5 | **Fixed** | Polls are coalesced, and the Realtime heartbeat reply is checked. |
| L6 | **Fixed** | The uninstall behaviour of the data folder is documented. |
| L7 | **Fixed** | No more teardown writes: 0 unhandled errors. |
| L8 | **Owner decision** | The macOS `.app` layout is left to the owner. |

### Remaining findings

**R1 (High until shown otherwise on Windows): a fresh MSI install may never start the service.**
- The MSI is unchanged: `scripts/lib/unattended-win.mjs:73-78` still creates `%ProgramData%\T-Assistance` with `util:PermissionEx` only.
- `util:PermissionEx` adds entries to the folder's access list. It does not set a protected DACL, so the entries inherited from `%ProgramData%` should remain: BUILTIN\Users with write data and append data, and CREATOR OWNER with generic all.
- The service runs `devkey check` before anything else (`service/main.ts`). That calls `check_acl` (`win/secure.rs`), which rejects any untrusted SID holding write rights. So the service would exit at every start, and `secure_dir` (which would fix the access list) only runs from `init`, after the check.
- If the inherited entries really are gone, this does not apply. But no test or CI step installs the MSI.
- Second effect: files a user placed in the folder before it was secured (`enrol.json`, `state.json`) keep their own owner and access list, and nothing checks them. The `tenant` requirement limits what a planted `enrol.json` can do.
- Fix:
  - At service start, call the owner-checked `secure_dir` rather than only `check`. Or set the protected DACL from the MSI (a deferred custom action running `icacls "<dir>" /inheritance:r /grant:r *S-1-5-18:(OI)(CI)F *S-1-5-32-544:(OI)(CI)F`).
  - Refuse or remove files in the folder that are not owned by a trusted account.
  - Install the CI-built MSI once on a Windows VM and record that the service starts.

**R2 (Low).**
- `file.result` carries no request id. A late "Send" from an earlier dialog could answer the next question; the window is narrow, because the helper refuses a second dialog while one is open.
- Fix: add an `id` field and echo it back.

**R3 (Low).**
- The worker's replies go through `readline` with no line-length limit, and the service trusts the worker's sizes.
- A local user who controls their own worker process (for example by injecting into it on Windows) can make the SYSTEM service use unbounded memory. They gain no access, only denial of service.
- Fix: cap line length (about 3 MB for a 2 MB chunk in base64) and check the bytes received against `prepared.size`.

**R4 (Low).**
- The 30-day rule uses the local clock. A large clock jump forward during a 401 run clears the enrolment at once.
- Fix: count heartbeat attempts or monotonic time instead.

**Notes**
- No other path reaches SYSTEM or root without `elevated`:
  - shell runs as the user (`runas-user` on Windows; on macOS a spawn with `uid`/`gid`, where libuv calls `setgroups(0)`, so the comment in `runas.ts` that root's groups are kept is inaccurate);
  - the desk (screen, input, dialogs) runs as the user;
  - files go through the worker;
  - there is no registry operation;
  - only `sysinfo` runs as SYSTEM, which matches the design.
- `sudo -u` from root is acceptable:
  - `-n` means it never asks for a password;
  - the default `env_reset` applies;
  - `-H` sets HOME;
  - no TTY is needed (`requiretty` is off by default);
  - each use is logged by sudo.
  - It depends on a stock `/etc/sudoers`; document that.

### Tests (rerun by the re-reviewer)

| Check | Result |
| --- | --- |
| `npm run typecheck` | clean |
| `npm test`, full run | 1046 passed, 2 skipped (1048), 62 files, 0 unhandled errors, no flakes this run |
| `cargo test -p ta-helper` | 96 passed |
| `cargo check -p ta-helper`, targets `x86_64-pc-windows-gnu`, `aarch64-apple-darwin` and `x86_64-apple-darwin` | clean, 0 warnings |
| CI "CI" and "Release agent packages" on 48bd64c | success (`package` skipped on the PR) |
