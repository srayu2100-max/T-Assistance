# T-Assistance v2: screen and control, unattended company PCs, computers and queues, file manager, system info, registry, installers, admin portal, technician app

Status: design, ready to build milestone by milestone. Audience: the implementing worker and the security reviewer.
Author: advisor. Date: 12 Dec 2026. Words in **MUST** / **MUST NOT** are requirements; section 7 lists them all.

Read first: `v1-features.md`, `v1-review.md`, `v1-fixes.md` (this repo); `docs/t-assistance-integration.md` and
`docs/t-assistance-review.md` (Talio). The approved UI canvas ("Inside Talio" page: TAOverview, TAScreen, TASession,
TAFiles, TASysinfo, TARegistry, TAAdmin, TABanner) is the visual reference. This document does not repeat v1. It states what
changes, and where it does not say otherwise, v1 and the integration design still apply.

## 0. Summary

v2 turns T-Assistance from "attended, one code per session, commands and files only" into a full remote support tool for
the company's own computers, while keeping its central promise: **the server (Talio's Supabase) never sees screen pixels,
keystrokes, command text, command output or file bytes**. Everything travels end to end on WebRTC data channels, and the
server only authorises and audits.

New in v2:
- **Screen view and remote control** from the agent on Windows and macOS. A small native helper (`ta-helper`, Rust)
  captures the screen, encodes it with the operating system's own free encoder, and injects input. Frames travel over a
  data channel and the browser decodes them with WebCodecs. `control` is a new capability, separate from `view`. The
  employee always sees a banner with a one-click **Stop**.
- **Windows Job Object** for shell commands (closes v1 N3, the Windows release blocker).
- **Computers (assets), groups, queues and Jump**, with a Home screen laid out like the owner's current tool.
- **Unattended access for company PCs only.** Enrolment comes from an installer an administrator made, and an
  administrator must approve each computer. Each device has its own key, and each group has a policy (who, when, and what
  happens when someone is at the PC). Every step is audited, and the banner is never hidden.
- **Two-pane file manager** (browse, upload, download, rename, new folder, delete to the Recycle Bin or Trash).
- **Full system info tabs** (OS, hardware, disks, network, processes, services, installed software, startup items, event
  summary).
- **Registry viewer and editor** (Windows). Reading uses the system information right. Writing needs a new right that is
  off by default.
- **Installers and downloads.** Unsigned packages are free to make. An optional self-signed company certificate can be
  pushed by Group Policy or MDM. The agent runs as a Windows service or macOS LaunchDaemon for unattended use.
- **Admin portal completion** (policies, rights, audit export, seal e-mails).
- **Technician desktop app** for Windows and macOS, a small free shell around the same console (owner addition, M10).
- **E-mail invitations** (owner addition, ME). When a technician starts an attended session, they can e-mail the employee
  the code, the join link, the download links, the expiry time and their verified name, or copy the same text.

**Reference-console parity (owner decision):** section 14 adds M11–M17 after the web checkpoint: process and service
actions, auto-start connections, the session-end lock or sign-out, clipboard, annotations, reboot, PTY tabs, saved
scripts, encrypted recording, team chat, notes, canned messages, the satisfaction survey, and, last, a credential vault.

**Order (owner priority, binding):** the Talio **web module** first, end to end, up to the **"Web module complete"
checkpoint** (section 10.1). Then the technician app (M10). Then the native agent work, installers and the unattended
service.

Constraints that shape every choice (owner, binding): no paid services; Supabase Free plan (no branching, edge function
long-poll ≤ ~25 s, no WebSocket server, 500 k function calls a month, 200 concurrent Realtime connections); TURN is optional
(the system must work with STUN and direct connections only); unsigned installers.

---

## 1. Decisions

### D1. Screen capture and input: one small native helper per OS, written in Rust, driven by the Node agent over stdio

| Option | Verdict |
| --- | --- |
| ffmpeg (gdigrab / avfoundation) | **Rejected.** 60–80 MB, GPL/LGPL build questions, no input injection, and capture plus input from a generic tool looks like malware to endpoint protection. |
| Electron `desktopCapturer` in the agent | **Rejected** (as in v1 §1.1): 150 MB, and still no input injection or banner on the secure desktop. |
| PowerShell + `Add-Type` C# (no build step), or `koffi` FFI from Node | **Rejected.** Screen grabs and `SendInput` from PowerShell are classic malware patterns and get flagged by AMSI and EDR. FFI cannot drive DXGI, ScreenCaptureKit (Objective-C blocks) or encoders sanely. A Node spawn also cannot start a process suspended, which the Job Object needs (D3). |
| **`ta-helper`, one Rust binary per OS** | **Chosen.** Free toolchain. It reuses the existing Rust workspace (`agents/core`) and Microsoft's official `windows` crate, plus `objc2` / `core-graphics` / `screencapturekit` on macOS. It is one small file (about 2–4 MB) that can be signed once with the optional company certificate. It also hosts the Job Object launcher (M2), the registry (M7), the Windows service host (M8) and the banner and consent windows (M1, M4). |

`ta-helper` subcommands (one binary, `ta-helper.exe` on Windows, inside `T-Assistance Agent.app/Contents/MacOS/` on macOS):

| Subcommand | Platform | Purpose |
| --- | --- | --- |
| `desk` | win, mac | capture, encode, input injection, displays list, banner window, consent and SAS dialog (unattended "ask"), "Get help" tray |
| `job -- <exe> <args…>` | win | run one process tree inside a Job Object (M2) |
| `reg` | win | registry read, write, export and import (M7) |
| `trash <path>` | win, mac | move to Recycle Bin (`IFileOperation` + `FOFX_RECYCLEONDELETE`) or Trash (`NSFileManager trashItemAtURL`) (M5) |
| `svc` | win | Windows service host that supervises `node.exe` (M8) |
| `runas-user -- …` | win | from the SYSTEM service, start a process as the signed-in user, in a job (M4) |
| `devkey` | win, mac | create and use the device key (M4): Windows DPAPI machine scope; macOS file in a root-only folder |

**Capture.**
- **Windows:** DXGI Desktop Duplication. It works from a user process, and from SYSTEM inside the user's session including
  the Winlogon secure desktop (unattended only). GDI `BitBlt` is the fallback.
- **macOS:** ScreenCaptureKit (macOS 12.3+). `CGDisplayStream` is the fallback for older versions.

**Encoding:** H.264 Constrained Baseline, Annex B, from the OS encoder. On Windows that is the Media Foundation H.264 MFT
(hardware when present, otherwise Microsoft's software MFT). On macOS it is VideoToolbox. When no H.264 encoder exists
(Windows "N" editions without the Media Feature Pack, some VMs), the helper falls back to **JPEG** through WIC (Windows) or
ImageIO (macOS). Both encoders ship with the OS, so nothing is licensed or downloaded. (As built in M1-A the JPEG
fallback is a pure Rust encoder, the Windows build uses Microsoft's synchronous software H.264 MFT, and sizes above
3840x2160 use JPEG; the helper's `hello` carries `h264Unavailable` with the reason whenever H.264 is not offered, and
the agent logs it.) On macOS older than 13.3 the helper refuses with `os_unsupported` and a message.

**Input:** Windows `SendInput`; macOS `CGEventPost` (needs the Accessibility permission).

**Protocol between the agent and the helper** (`ta-helper desk`, stdin/stdout; section 3.6): length-prefixed frames,
JSON control messages and binary video frames. The helper opens no ports and makes no network calls. It is started by the
agent and exits when its stdin closes. A **fake helper** (`agents/node-agent/test/helpers/fake-helper.mjs`) implements the
same protocol, so every Node test runs offline on Linux.

**Builds without paid services.** Cross-compile Windows from Linux (`x86_64-pc-windows-gnu`, MinGW) or build on a free
GitHub Actions Windows runner. Build macOS on a Mac or a GitHub macOS runner (free minutes on the owner's plan; a local Mac
also works). No Apple Developer ID is used.

### D2. Screen transport: a data channel with WebCodecs, not a WebRTC video track

| Option | Verdict |
| --- | --- |
| WebRTC video track from the agent | **Rejected.** The agent uses `node-datachannel/polyfill`, which has no media tracks. Hand-written RTP packetisation, RTCP (PLI, NACK) and congestion control would be a project of its own, and could not be tested offline with the existing harness. |
| **Binary data channel `screen`, H.264 access units, decoded by WebCodecs `VideoDecoder`, JPEG fallback with `createImageBitmap`** | **Chosen.** It uses the same SAS-protected DTLS association as `ctl` (no new trust path). It is testable in Node (bytes in, bytes out). The browser path is standard: Chrome and Edge 94+, Safari 16.4+, Firefox 130+, and WebView2 and WKWebView for the technician app (M10). |

The channel is reliable and ordered. Flow control works as follows:
- The agent watches `bufferedAmount`. Above 2 MiB it tells the helper to skip frames and lower the frame rate.
- After an overflow it requests a keyframe.
- The console sends `screen.keyframe` when it starts decoding late (for example after a tab switch).

The worst case is a little latency under loss, which is acceptable for helpdesk work.

### D3. Windows Job Object (closes v1 N3)

On Windows every shell command runs as `ta-helper.exe job -- <fixed shell> <args>`. The helper does the following:
- creates a Job Object with `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE` and **without** `BREAKAWAY_OK`;
- starts the child with `CREATE_SUSPENDED`, assigns it to the job, then resumes it;
- passes stdio through, waits, and exits with the child's exit code.

Killing the helper (cancel, revoke, end, signaling loss) closes the job handle, and Windows then kills the whole tree,
including `start /b` orphans. `taskkill /T` stays as a second step. There is no fallback to unjobbed execution: if
`ta-helper.exe` is missing or fails a self-check at start, the agent refuses the `shell` capability on Windows (fail closed).
Escapes that are still possible are listed in the consent text, as v1 did for `setsid`: Task Scheduler, WMI, services, and
`runas` with other credentials.

### D4. Unattended access: enrolment, device key, policy, and what replaces the typed SAS

- **Enrolment.** An administrator with the new right `right/installers` makes an **installer** in the wizard
  (TAAdmin board). It is a `ta.enrolment` row with:
  - a computer group;
  - a lifetime of 1 or 7 days;
  - a platform;
  - an optional tag;
  - a policy snapshot;
  - a random **enrolment token**, shown once and stored hashed.

  The packages stay generic and immutable. The secret travels as a separate small file, `enrol.json`, that the
  administrator pushes with Group Policy, MDM or by hand next to the installer (D11).
- **At install** the service creates the device key (P-256; `ta-helper devkey`; Windows DPAPI `LOCAL_MACHINE` with an ACL
  of SYSTEM and Administrators; macOS a 0600 root file under `/Library/Application Support/T-Assistance/`). It then calls
  `device.enrol` with the token, the public key, and self-reported facts: hostname, OS, serial, domain-joined and
  MDM-managed flags. The computer appears as **pending**. An administrator with `right/installers` must **approve** it, in
  bulk if needed, before anything else works. A token works for many computers until it expires or is revoked, but every
  computer still needs approval. That is the owner's "with admin approval".
- **Device requests** carry `X-TA-Asset`, `X-TA-Counter` and `X-TA-Proof`. The proof is ECDSA over
  `"tassist-device-v1\n" + action + "\n" + assetId + "\n" + ctr + "\n" + sha256(body)`, with the same 32-counter sliding
  window as the endpoint (`ta.asset.last_ctr`, `ctr_mask`). Revoking or removing a computer revokes its key at once.
- **Local cap.** `agent.config.json` on the device holds `unattended.maxCaps` and `unattended.allowWhenNobody`, copied
  from the installer's policy at install time and editable only by a local administrator. The agent enforces
  `server policy ∩ local cap`. A compromised server can therefore never widen what a computer allows unattended. This is
  the unattended equivalent of the employee's consent being local.
- **Who is "present".** Someone is present when an interactive console session exists **and** it is unlocked **and** there
  was input in the last 10 minutes (`WTSQuerySessionInformation` + `GetLastInputInfo`; macOS `CGSessionCopyCurrentDictionary`
  + `HIDIdleTime`). Otherwise nobody is present.
- **Group policy** (TAAdmin board):
  - `whenPresent`:
    - `ask`: the attended flow on the device. The helper shows the verified technician and the capabilities, and the person
      ticks, allows and types the security code. Without an answer in 60 s the request is **refused**, never downgraded.
    - `notify`: connect, show the banner, and let the person end the session.
  - `whenNobody`:
    - `senior`: only technicians with `right/unattended` + `right/commands` + two-step may connect;
    - `nobody`.
  - `caps` (the group ceiling), `hours` (an allowed weekly window), `maxMinutes`, `requireReason` (boolean), `connection`
    (`always` | `standby`), and `removeOfflineDays` (90 | never).
  - **There is no hidden mode** (TAAdmin: "A hidden mode is not offered"). The banner (TABanner) shows whenever a
    technician is connected and someone is signed in.
- **MITM protection without a person to type the code** (v1-fixes §8.4 item 6). When nobody types a code:
  1. The agent's `commit` message carries `deviceSig`, an ECDSA signature by the **device key** over
     `"tassist-device-commit-v1\n" + sessionId + "\n" + participantId + "\n" + commitment`.
  2. The console verifies it against the asset's public key, which `assets.get` returns.
  3. The console **also pins** that key on first use in its own IndexedDB (per Talio origin, user and asset), and refuses
     on a change until the technician clicks "The computer was reinstalled; trust its new key", which is audited.
  4. Only then does the commit-before-reveal check (unchanged) bind the DTLS fingerprint.

  This defeats a relay that tampers with the mailbox. It does not defeat an attacker who controls the database **and**
  reaches a technician who has never connected to that computer before. That residual risk is **owner decision Q1**.
  When someone is present under `ask`, the typed code is still required on top.
- **Privileges.** Unattended, the agent runs as **SYSTEM** (a Windows service hosted by `ta-helper svc`) or as **root**
  (a macOS LaunchDaemon).
  - By default, shell, files and registry run **as the signed-in user**: `ta-helper runas-user` on Windows, and Node
    `spawn({ uid, gid })` on macOS.
  - The banner, capture and input run in the user's session: a helper started by the service on Windows, and a per-user
    LaunchAgent on macOS.
  - **Running as administrator** (SYSTEM or root) is a separate capability, `elevated`. It needs the group policy, the
    new right `right/elevate` (off by default) and two-step. It is never offered in attended sessions, where the v1 rule
    "never as root or admin" stands. With nobody signed in and no `elevated`, only `sysinfo` works.
- **Attended agents still exist and are unchanged in spirit:** the employee starts them, a code is used, and consent and the
  typed SAS are required. An enrolled computer can also be used attended, through "Get help" (queues, D6).

### D5. Device doorbell within the Free plan: Realtime, not polling the function

A computer that is "always ready" must learn about a Jump within seconds. Long-polling the function from every computer
costs about 130 k calls a month per computer, which exceeds the Free plan (500 k a month) with four computers. So:

- Each enrolled computer subscribes to a **public Realtime broadcast** channel `ta:d:<doorbell>`, where `<doorbell>` is
  128 random bits issued at approval, known only to the device and the database, and rotated on re-approval. The device
  uses the anon key, so it needs no JWT.
- A `ta.device_mail` insert trigger sends an **empty** bell, as the technician bell does today.
- The device then calls `device.poll`. Leaking the topic name reveals only timing.
- **Fallback:** a heartbeat and poll every **15 minutes** (`device.heartbeat`), which is also the "online" signal: the
  computer is online when last seen within 16 minutes, or when it answered a bell in the last minute.
- **Standby** computers make no Realtime connection; they only heartbeat every 15 minutes. A Jump to one waits for its
  next heartbeat (shown as "Standby: connects within 15 min").
- Budget: section 9. Free Realtime allows 200 concurrent connections, so **about 150 always-ready computers** plus
  technicians fit. Beyond that, set groups to standby or move to a paid plan. This is not a design change.

### D6. Computers, groups and queues; the Home screen

The Home screen follows the owner's current tool (generic layout; no names copied) and the TAOverview board. It is the
same layout in the Talio page and in the technician app (M10):
- **Top bar:** **Start…** (a new attended session; shows the code and a help link) and **Session key** (shows or copies the
  code of my newest waiting session).
- **Queue area** (upper split):
  - buttons Accept, Decline and Transfer, and a search box "Search items…";
  - a left tree "My queues": Personal, then each team queue, with counts;
  - a table with columns Queue, Time in queue, Total time, Name, Computer, OS, Issue, Uptime, Company;
  - empty state "All queues are empty."
- **Computer area** (lower split, resizable, the split saved in `ta_ui`):
  - buttons Jump, Create ▾ (Add computer → installer wizard; New group), Copy (copies name, hostname and ID), Remove,
    Properties, and Export ▾ (CSV, JSON);
  - Add filter ▾, a search box "Search computers…", and Save (a saved filter, stored per user);
  - a left tree: My computer groups, Recently used, Personal (my pinned computers), then each group;
  - a table with columns Name, Hostname/IP, Connection (Unattended agent, Standby agent), Comments, Group, Tag,
    Status (Online, Offline, Standby, Pending approval, Disabled), Last accessed, Started by.
- **Status bar:** "N computers. X online. Y offline. Z standby."

**Queues.** A queue item is a help request from an **enrolled** computer: the employee clicks "Get help" in the agent's tray
icon (helper `desk`), types the problem (≤ 500 characters, sanitised), and the device sends `device.help`. Unenrolled PCs
keep the code flow ("Start…"), so there are no anonymous queue entries and no spam vector.
- The item goes to the computer group's **default queue** (a team `<company>:<department>`).
- **Accept** starts an **attended** session to that computer: the requester is present and asked for consent, with the
  typed code, through the helper's dialog.
- **Transfer** moves the item to another team or to one technician's Personal queue.
- **Decline** closes it, and the employee sees "IT could not take this request. Please call the help desk."
- Items expire after 8 hours.

**Groups and grants.** `ta.asset_group` is a flat list per company (hotel or business), with an optional parent for display
only. `ta.group_grant` decides who may **see** and who may **Jump** to a group: a user, a team, or "everyone with
`right/unattended` in the company". "Recently used" and "Personal" are per-user views stored in `ta_ui`.

A **credential vault** (the owner's second tab) stays **out of scope** (v1-fixes §8.3: high risk). It is listed for later.

### D7. File manager over the files capabilities

| Operation | Capability (server right) | Employee side (attended) | Unattended |
| --- | --- | --- | --- |
| Browse folders, drives, known folders | `files_pull` (`right/commands`) | allowed by the consent "see your folders and ask for files"; each listing is audited | policy caps |
| Download (copy off the PC) | `files_pull` | **approve each file** (v1) | no prompt; audited |
| Upload (copy to the PC) | `files_push` | lands only in Downloads › T-Assistance (v1), with no overwrite; "If a file exists: Ask me / Keep both / Skip" are console choices among "keep both (suffix)" and "skip" | lands in the signed-in user's Downloads › T-Assistance, or `%ProgramData%\T-Assistance\Inbox` when elevated |
| Rename, new folder | **`files_manage`** (new capability, same `right/commands`) | consent "let them rename, create folders and delete (to the Recycle Bin) in your folders" | policy caps |
| Delete | `files_manage` | the technician confirms in the console **and** the employee confirms each item; always to the **Recycle Bin or Trash** (`ta-helper trash`); refused if the helper or Trash is unavailable | the technician confirms; Recycle Bin or Trash |

`files_manage` is a separate capability (not a new Talio right) so the employee can allow downloads without allowing
deletes, and so the audit can say which kind of change happened. **Roots and refusals:** browsing is limited to the user's
home, fixed drives and the known folders. Elevated sessions may also browse the system drive. The agent always refuses (with
one generic error) its own config, log and key folders; `~/.ssh`, `~/Library/Keychains`,
`%APPDATA%\Microsoft\Credentials`, `%LOCALAPPDATA%\Microsoft\Credentials`, `Protect`, `Vault`; and browser profile folders.
UNC and device paths stay refused (v1 M3).

### D8. System information tabs: fixed collectors, paged results

New request `sysinfo.section`. Every collector is a fixed script with no technician input:
- **Windows:** `powershell.exe -NoProfile -NonInteractive -Command <fixed script>` using `Get-CimInstance` and
  `Get-WinEvent`, output as `ConvertTo-Json -Compress`.
- **macOS:** `system_profiler -json <types>`, `ps -axo`, `launchctl print`, `pkgutil`, `/Applications` listing, and a
  bounded `log show --last 1h --predicate 'messageType == fault OR messageType == error'`.

Results are capped and sent in pages (section 3.3).

**Privacy:**
- Process **command lines are not collected**. Name, PID, user, CPU, memory and start time are enough to fix a PC, and
  command lines carry secrets.
- Event messages are cut to 300 characters and pass `sanitizeForDisplay`.

Processes and services are **read-only** in v2: killing a process or stopping a service would be write actions with their
own capability, and are out of scope. The overview tab follows TASysinfo.

### D9. Registry (Windows): read under the system information right, write under a new right

- **Read** (open a key, list values, search, export `.reg`) is authorised as **`sysinfo`** (owner: "read under sysinfo
  right"), with op `registry.read`. There is no new consent box; the sysinfo consent text names the registry.
- **Write** (new key, set or delete a value, delete an **empty** key, import `.reg`) is the new capability
  **`registry_write`**, under the new right **`right/registry_write`** (off by default for everyone, like O1). Attended
  sessions need employee approval **per change**, and per import batch, with a preview of the exact changes.
- **Before every change** the helper exports the affected key to a `.reg` backup on the PC:
  `%LOCALAPPDATA%\T-Assistance\RegistryBackups` attended, or `%ProgramData%\T-Assistance\RegistryBackups` unattended. The
  backups are kept 90 days, and the backup name goes to the audit record.
- **Hives:**
  - Attended: read HKCU, HKLM, HKCR, HKCC (HKU only the user's own SID); write HKCU only. HKLM fails without
    administrator rights, and the console says so before the attempt (TARegistry note).
  - Unattended as user: the same.
  - Elevated: read all; write HKLM and HKU too.
- **Always refused:** writes under `HKLM\SYSTEM\CurrentControlSet\Services\TAssist*`, `HKLM\SOFTWARE\T-Assistance`, and the
  policy key for the banner. A technician must never be able to switch off the banner or the audit through the registry.
- **Audit (the canvas: "with the old and new value"):** the key path, value name and type, `oldSha256` / `newSha256`, and
  the old and new **data** for REG_DWORD, REG_QWORD, REG_SZ, REG_EXPAND_SZ and REG_MULTI_SZ, up to 200 characters,
  after `redactCommand`. The data is replaced by `[REDACTED]` when the value name matches
  `/pass|pwd|secret|token|key|cred|auth/i`. Binary data: length and hash only. Each opened key is one
  `registry_read_authorized` record (path only).
- macOS has no registry. The tab is hidden there; macOS `defaults` stays out of scope.

### D10. Remote control and its banner

- `control` is a new capability, separate from `view`. Without `view` it is useless, so the console offers it only with
  `view`.
- **Server right: `right/commands`** (proposed default; **owner decision Q2**). Remote control lets the technician type
  any command into any window, so giving it with only the Sessions right would undo O1.
- The **banner** is a `ta-helper desk` top-most window on the employee's screen whenever `view` is active for any
  technician, attended or unattended. It shows who is connected, what they can do right now (TABanner: "Right now:
  viewing…"), **Stop** (attended; local-first revocation of `view` and `control` for everyone) or **End session**
  (unattended), and **Chat with IT**. The helper keeps it out of the capture with `WDA_EXCLUDEFROMCAPTURE` on Windows and
  `sharingType = .none` on macOS, so it does not cover what the technician needs to see.
- **The agent MUST NOT stream a frame while the banner window is not confirmed visible.** The helper reports
  `banner.shown`; if the banner window is closed or killed, the helper stops capture.
- **Special keys:**
  - Ctrl+Alt+Del uses `SendSAS` and is unattended-only: it needs SYSTEM and the GPO "Software Secure Attention
    Sequence = Services".
  - Win and Cmd keys and clipboard text are out of scope in v2.
  - "Restart computer", "Draw on screen" and "Record" (TAScreen) are **out of scope** in v2, and the buttons stay hidden.
- **Attended limits** (shown in the console, not bugs):
  - the UAC secure desktop shows as black and cannot be controlled;
  - input into elevated windows is blocked by UIPI;
  - macOS needs Screen Recording and Accessibility granted by the employee.

### D11. Installers: unsigned by default, optional self-signed company certificate

- **Windows:** an **MSI**, because Group Policy software installation needs one. It is built with WiX Toolset (free)
  on Windows, or `wixl` (msitools, free) on Linux, from a generated `.wxs`. It installs to
  `%ProgramFiles%\T-Assistance Agent\`: `node.exe`, `app\main.mjs`, `ta-helper.exe`, and the prebuilt `node-datachannel`
  native module. Properties:
  - `MODE=attended|unattended`;
  - `ENROLFILE=<path to enrol.json>` (unattended);
  - `CONFIGFILE=<agent.config.json>`.

  Unattended mode installs the service `TAssistAgent` (LocalSystem, automatic delayed start, `ta-helper svc` as the
  binary, with failure restart) and a per-user Run entry for `ta-helper desk --tray`.
- **macOS:** a **.pkg** (`pkgbuild` / `productbuild`, free with Xcode command line tools) containing
  `/Applications/T-Assistance Agent.app` (Node, the bundle and `ta-helper` inside `Contents/MacOS`, its own bundle ID
  `com.tassist.agent`). Unattended mode adds `/Library/LaunchDaemons/com.tassist.agent.plist` (root) and
  `/Library/LaunchAgents/com.tassist.agent.desk.plist` (per user, `LimitLoadToSessionType = Aqua`). A `postinstall` script
  reads `enrol.json` from `/Library/Application Support/T-Assistance/` or from the package's own folder.
  - The `.app` bundle matters: TCC (Screen Recording, Accessibility) attributes permissions to the **responsible app**.
    Started from Terminal, the permission would go to Terminal.
- **Unsigned is the default.** The Downloads page says so plainly and shows the SHA-256.
  - Windows SmartScreen shows "unknown publisher" for a downloaded MSI ("More info → Run anyway"). A GPO-deployed MSI
    has no Mark of the Web, so no warning.
  - macOS: a downloaded pkg is quarantined (right-click → Open, or System Settings → Open anyway). An MDM-deployed pkg is
    not quarantined.
  - Arm64 binaries get the linker's ad-hoc signature, which Apple Silicon requires.
- **Optional self-signed company certificate** (free; a guide in `docs/signing.md`, M8):
  - **Windows:** `New-SelfSignedCertificate -Type CodeSigningCert`. The certificate goes into Trusted Root and Trusted
    Publishers by GPO, and packages are signed with `osslsigncode` (Linux) or `signtool`. This makes AppLocker and WDAC
    publisher rules possible.
  - **macOS:** a self-signed code-signing identity, trusted by an MDM certificate payload, signed with `codesign`. The
    main benefit is that **TCC grants survive updates**: an ad-hoc signature changes with every build, so Screen
    Recording would be re-asked after each update. It also allows an MDM **PPPC** profile that pre-grants Accessibility.
    Screen Recording can only be set to "standard user may approve"; MDM cannot grant it silently.
  - The release script records `signing = 'none' | 'company'` and the certificate's SHA-256 thumbprint per file.
- This **replaces** integration D8 / checklist 20 ("unsigned builds are not listed"). Unsigned builds are listed and labelled
  (owner: no paid services).

### D12. TURN optional; STUN and direct by default

`turnFromEnv` already returns STUN only when no provider is set. v2 adds:
- a second free STUN server (`stun:stun.l.google.com:19302`) next to Cloudflare's;
- the console detecting `iceConnectionState === "failed"` and showing "Could not connect directly. One of the two networks
  blocks direct connections. A relay (TURN) can be added later in T-Assistance settings";
- a `turnConfigured` flag in `me`, so the page shows whether a relay exists.

The provider stays in function secrets. Nothing changes in the trust model: the relay sees only DTLS-encrypted bytes. Two
technicians and a PC on the same hotel LAN connect through host and peer-reflexive candidates. The browser's mDNS host
candidates are fine, because the agent's real host candidates reach the browser.

### D13. Protocol version 3 and compatibility

Every new capability, request and message is **protocol 3**.
- Endpoints declare their protocol at `join` or `device.enrol`. The server clips every capability list it sends to a
  protocol 1 or 2 endpoint to the v1 six (`capsForProtocol`), so old agents' strict schemas keep parsing.
- An older agent never gets `view` or `control` from a Talio session.
- The console reads `hello.protocol` (a new field, optional for old agents) and hides tabs the agent cannot serve.
- Talio re-vendors the protocol from the T-Assistance commit that ends each T-Assistance milestone (`scripts/tassist-sync.mjs`).

### D14. Technician desktop app (owner addition, M10): a Tauri 2 shell around the live console

| Option | Size | Unsigned distribution | Engine | Verdict |
| --- | --- | --- | --- | --- |
| Electron | 90–120 MB per platform | Works, but the standard auto-updater (Squirrel.Mac) **requires** a code-signed app on macOS, so updates would be manual | Bundled Chromium (most uniform) | **Rejected**: size, update path, and a second Chromium to keep patched |
| PWA install (Chrome or Edge "Install app", Safari "Add to Dock") | 0 MB | No installer and no warnings | The user's browser | **Kept as the zero-install alternative** (a manifest and icons only), but it is not a package IT can push, and it is not what the owner asked for |
| **Tauri 2** | **about 6–12 MB** | MSI or NSIS on Windows, `.dmg` or `.app` on macOS. Its updater verifies **its own Ed25519 signature** (a free key held by the owner), independent of OS code signing | WebView2 (Chromium, preinstalled on Windows 11 and evergreen on 10) / WKWebView (Safari engine) | **Chosen** |

- **The shell loads the live Talio console** (`https://<talio origin>/?app=tassist`), so the console updates with every
  Talio deploy, and the shell itself rarely changes. In `app=tassist` mode Talio renders only the IT Support module:
  Home, sessions, administration. Each live session opens in **its own window** (`window.open`, same origin, allowed by
  the shell), matching "opening a session opens a session window".
- **Sign-in is Talio's own**, with the same two-step and the same Supabase session rules. The shell stores nothing itself;
  WebView storage holds the Supabase session as in a browser.
- **Security:**
  - the remote origin gets **no Tauri IPC permissions at all** (Tauri 2 capabilities: an empty set for remote URLs);
  - navigation is locked to the Talio origin and the Supabase project, and other links open in the system browser;
  - devtools are off in release builds;
  - the CSP stays Talio's.

  The app adds no new server surface: the server sees the same calls as from a browser. The SAS, commit-before-reveal and
  device-key pinning are the same code (the pin store is the WebView's IndexedDB).
- **Update check:** at start and every 24 hours the Rust side fetches `latest.json` from the `tassist-downloads` bucket
  (written by the release script with the `ta.release` row) and verifies the Tauri update signature. It then asks "Update
  to x.y.z?" and installs only on yes. The Downloads page lists the same version.
- **WebKit check (macOS):** WKWebView supports RTCPeerConnection, `generateCertificate` with ECDSA, data channels and
  WebCodecs H.264 from Safari 16.4 / macOS 13.3. The app requires macOS 13.3+ and refuses older versions with a message.
  This needs verifying on hardware (section 11).

### D16. E-mail invitations for attended sessions (owner addition)

- **Where:** in the code dialog after **Start…** and in **Session key**, buttons **"E-mail the invitation"** and **"Copy
  invitation"** (and "Copy link").
- **Recipient:** chosen from the company directory, meaning Talio people of the session's company that have an e-mail
  address (`directory.people`, a new search like `directory.search` but not limited to technicians). A typed address is
  also accepted, validated with the `cleanSettings` e-mail rule, one address only, and refused when its domain is not one of
  the company's allowed domains if `ta.settings.invite_domains` is non-empty.
- **Sending:** through Talio's existing mail queue, `esign.queue_at(jsonb)`, the same call as the daily seal and T-Play.
  The function builds `{to: [addr], subject, text}` and adds `company` / `from` keys only if the staging check shows
  `queue_at` accepts them. The sender address and mail settings are the company's Mail Service settings, unchanged.
- **Content** (plain text, every value sanitised; one template per language through `tx`, in the technician's language
  with English below):
  - the technician's **verified** name, Talio account and company (from the sign-in record, never typed);
  - the 9-digit code, grouped `123 456 789`;
  - the expiry time in the company's time zone;
  - the web endpoint join link `https://<talio>/help.html#t=<tenant>` (the code is **not** put in the link: the employee
    types it, so a forwarded link alone does nothing);
  - download links for the agent: Talio's Downloads (`releases.latest`) and the configured
    `ta.settings.agent_download_url` (default `https://github.com/srayu2100-max/T-Assistance/releases`; Q6);
  - a safety paragraph: "IT will never ask you to install other remote tools. You decide what the technician may do, and
    you check the security code they read to you. If you did not expect this, do not continue and call IT."
- **Nothing in the e-mail grants access.** The code only lets the employee join, and the employee's consent and the typed
  security code (SAS) still gate everything. The code is single use and expires (v1 items 11–13).
- **Limits:**
  - only the session owner;
  - only while the session is `waiting_for_endpoint` and the code is unexpired;
  - 5 e-mails per session;
  - 20 per technician per hour and 100 per company per day (`ta.rate`);
  - the code is never stored in clear to make this possible (see below).
- **Where the code comes from:** the server keeps only the code's hash, so the **page** sends the code it already shows,
  and the server checks that `hashCode(code)` matches the session's live code before mailing. A technician cannot mail an
  arbitrary "code" under the company's name.
- **Audit `invitation_emailed`:** sessionId, recipient **domain** and `sha256(lowercase address)`, the source (`directory`
  or `typed`), and the language. **Never** the code or the full address.
- **Copy invitation:** the same text built in the page from the same template (`invite-text.ts`, shared by the function and
  the page) and copied to the clipboard. It is not sent to the server, apart from a `invitation_copied` audit record with
  no content.

**Update (owner decision, review L5):** the template is the short form. It holds the code, the expiry, the join link and four
install steps, with download links only on the Talio site (`/download/agent-windows`, `/download/agent-mac`,
`/download/agent-mac-intel`); `agent_download_url` and `downloadsUrl` are gone, and the join link must be on the Talio host.
Languages: English, Thai and Lao (Thai or Lao first, English below). Q6 is moot.

### D15. What stays exactly as in v1 and the integration

The two gates (server ceiling and the employee's or the device's local cap) stay. So do authorise-and-audit before every
operation, local-first revocation, SAS commit-before-reveal with the round limiter, per-company hash-chained audit with the
daily seal, the licence failing closed (O6), `right/commands` off by default (O1), two-step for senior actions (O2), and
3-year retention (O7).

---

## 2. Component map

### 2.1 T-Assistance repository

| Path | New / changed | Responsibility |
| --- | --- | --- |
| `packages/protocol/src/index.ts`, `schemas.ts`, `limits.ts`, `constants.ts`, `talio.ts` | changed | Section 3 |
| `packages/protocol/src/screen.ts` | new | Binary frame header encode/decode for `screen` (3.4); `normalizeInput`, input schemas |
| `packages/protocol/src/device.ts` | new | Device envelopes (enrol, heartbeat, poll, help, device commit signature) |
| `packages/rtc-client/src/agent-client.ts` | changed | `screen.*`, `input`, `fs.*`, `sysinfo.section`, `reg.*`; channels `screen`, `input`, `bulk:<id>`; device-key commit verification (`verifyDeviceCommit`) |
| `packages/rtc-client/src/screen-decoder.ts` | new | WebCodecs `VideoDecoder` (H.264) and JPEG paths to a canvas; feature detection |
| `packages/rtc-client/src/pins.ts` | new | `DeviceKeyPins` interface + IndexedDB implementation (browser) + memory (tests) |
| `agents/helper/` (Cargo workspace member next to `agents/core`) | new | `ta-helper` (D1): `src/{main,proto,desk/{win,mac},job_win,reg_win,trash,svc_win,runas_win,devkey}.rs`. Pure parts (frame protocol, `.reg` parser and writer, policy checks) are platform-independent with `cargo test` |
| `agents/node-agent/src/helper.ts` | new | Spawn and supervise `ta-helper desk`, length-prefixed framing, self-check, restart limits |
| `agents/node-agent/src/ops/screen.ts` | new | Screen session per participant: start, stop, flow control, keyframes, banner state |
| `agents/node-agent/src/ops/input.ts` | new | Validate and rate-limit `InputEvent`, map to the helper |
| `agents/node-agent/src/ops/fsmanage.ts` | new | list, stat, rename, mkdir, trash, roots and deny list (D7) |
| `agents/node-agent/src/ops/sysinfo-sections.ts` | new | Per-OS fixed collectors (D8) |
| `agents/node-agent/src/ops/registry.ts` | new | `reg.*` over `ta-helper reg`, backup, deny list (D9) |
| `agents/node-agent/src/ops/shell.ts` | changed | Windows: run through `ta-helper job` (D3); refuse `shell` if the self-check fails |
| `agents/node-agent/src/policy.ts` | changed | New capabilities; `localCap` for unattended; `AGENT_CAPABILITIES` adds `view`, `control`, `files_manage`, `registry_write`, `elevated` |
| `agents/node-agent/src/privilege.ts` | changed | Attended: unchanged refusal of root and admin. Service mode: requires SYSTEM or root and refuses anything else |
| `agents/node-agent/src/service/` | new | `device.ts` (enrol, heartbeat, doorbell, poll), `unattended.ts` (session accept, presence, policy ∩ local cap, consent via the helper), `runas.ts` |
| `agents/node-agent/src/realtime.ts` | new | A minimal Phoenix-channel client over `ws` for the public doorbell (join, heartbeat, broadcast); no Supabase SDK |
| `agents/node-agent/src/config.ts` | changed | `mode: "attended" \| "unattended"`, `unattended.{maxCaps, allowWhenNobody}`, `helperPath`; strict rules unchanged |
| `agents/node-agent/src/ui/*` | changed | Consent texts for the new capabilities; banner state to the helper |
| `apps/tech-desktop/` | new | Tauri 2 shell (D14): `src-tauri/{Cargo.toml,tauri.conf.json,capabilities/default.json,src/main.rs}` |
| `scripts/package-agent.mjs` | changed | Adds `ta-helper`, the macOS `.app` layout, the `.wxs` generation, and `--signing company --cert …` |
| `scripts/package-desktop.mjs` | new | Builds the Tauri app per platform; writes `latest.json` |
| `scripts/release.mjs` | new | Uploads to the bucket and prints the SQL `insert into ta.release …` (owner-run, service key) |
| `docs/signing.md`, `docs/deploy-gpo.md`, `docs/deploy-mdm.md` | new | Certificate, GPO MSI and MDM pkg + PPPC guides (M8) |
| `services/session-service` | changed (small) | Clip capabilities to the protocol; accept the new op types in `op_authorize` (the standalone server stays attended-only: no assets) |

### 2.2 Talio repository (module rules D0 still hold: only `src/tassist/`, `talio-tassist`, schema `ta`, `tests/tassist*`)

| Path | New / changed | What |
| --- | --- | --- |
| `supabase/functions/_shared/tassist/` | re-vendored | Protocol 3 and rtc-client (D13) |
| `supabase/functions/talio-tassist/handle.ts` | changed | New action tables (4.1): device caller kind **D**; new technician actions |
| `.../core/roles.ts` | changed | Rights → `rights[]`; `rightsCaps()`; new roles not needed (5.1) |
| `.../core/policy.ts` | changed | `ceilingFor(…, groupCaps?)`, `capsForProtocol()` |
| `.../core/sessions.ts` | changed | `kind: "unattended" \| "attended"`, `assetId`, `jump()`, `acceptQueueItem()`, `OP_TABLE` rows (4.3) |
| `.../core/assets.ts` | new | Enrolment, approval, groups, grants, policies, heartbeat, presence, removal sweep |
| `.../core/queues.ts` | new | Help requests, accept, decline, transfer, expiry |
| `.../core/device.ts` | new | Device proof, device mail, doorbell id |
| `.../core/export.ts` | new | Audit export pages |
| `.../core/memstore.ts`, `pgstore.ts`, `types.ts` | changed | The new tables |
| `supabase/sql/2026-12-13_tassist_v2.sql` + `_checks.sql` | new | Section 4.2 (additive only) |
| `src/tassist/Home.tsx` | new | Home: top bar, queue split, computer split, status bar (D6). Replaces the Overview body; the hero counters move to the top bar |
| `src/tassist/Computers.tsx` | new | Computers and groups (admin): groups, grants, policies, pending approvals, disable, remove |
| `src/tassist/Installers.tsx` | new | The installer wizard (TAAdmin) + list and revoke + `enrol.json` download |
| `src/tassist/Downloads.tsx` | changed | Two packages: "Agent (for staff computers)" and "Technician app", per platform, with version, size, SHA-256, signing status and install steps |
| `src/tassist/Live.tsx`, `livepanels.tsx` | changed | Tabs Screen, Shell, Files, System info, Registry (TAScreen…TARegistry), header chips ("Unattended · company computer" or "Employee present"), right rail |
| `src/tassist/panels/{Screen,FileManager,SysinfoTabs,Registry,TransferQueue}.tsx` | new | The panels |
| `src/tassist/Audit.tsx` | changed | Export (CSV, JSONL with hash fields), seal list |
| `src/tassist/Settings.tsx` | changed | Seal recipients, "Send a test seal", TURN status (read-only) |
| `src/tassist/Staff.tsx` | changed | Shows rights per person (commands, registry write, unattended, installers, elevate) |
| `src/tassist/system.ts` | changed | Menu: the `soonTop` entries become real pages; four new `right/*` lines (5.1) |
| `src/tassist/app-mode.ts` | new | `?app=tassist` chrome-less mode for the technician app (D14) |
| `public/tassist.webmanifest` + icons | new | PWA alternative (D14) |
| `src/i18n/{la,th,fr,zh}.ts` | changed | Every new phrase |
| `tests/tassist-*.mjs`, `tests/ta/*` | new / changed | Section 10 |

---

## 3. Protocol version 3 (`packages/protocol`)

### 3.1 Types (`index.ts`)

```ts
export type Capability =
  | "view" | "control" | "chat" | "sysinfo" | "shell"
  | "files_push" | "files_pull" | "files_manage"
  | "registry_write" | "elevated";
export const ALL_CAPABILITIES: readonly Capability[] =
  ["view", "control", "chat", "sysinfo", "shell", "files_push", "files_pull", "files_manage", "registry_write", "elevated"];
/** What protocol 1 and 2 endpoints understand; the server clips to this for them (D13). */
export const V2_CAPABILITIES: readonly Capability[] = ["view", "chat", "sysinfo", "shell", "files_push", "files_pull"];
/** Need the SAS (attended) or the verified device signature (unattended) before use. "view" and "control" are new here. */
export const SAS_GATED: readonly Capability[] =
  ["view", "control", "sysinfo", "shell", "files_push", "files_pull", "files_manage", "registry_write", "elevated"];
export function capsForProtocol(caps: readonly Capability[], protocol: number): Capability[] {
  return protocol >= 3 ? [...caps] : caps.filter((c) => V2_CAPABILITIES.includes(c));
}

export type SessionKind = "attended" | "unattended";
export interface Session {               // existing fields unchanged, plus:
  kind?: SessionKind;                    // absent = attended (old snapshots)
  assetId?: string;
  presence?: "present" | "nobody" | "unknown";
}
export interface EndpointInfo {          // plus:
  protocol?: number;
  mode?: "attended" | "unattended";
  runsAs?: "user" | "system";
}
export type UserRole = "technician" | "senior_technician" | "auditor";   // unchanged; rights are in Talio (5.1)

export type ErrorCode = /* v1 list */ | "permission_missing" | "helper_unavailable" | "unsupported" | "policy_denied" | "nobody_present" | "outside_hours";

// ---------- signaling additions ----------
// Commit from an enrolled device carries a signature by the device key (D4).
//   { type: "commit"; to: string; commitment: string; deviceSig?: string }      // ClientToServer (endpoint)
//   { type: "commit"; from: "endpoint"; commitment: string; deviceSig?: string } // ServerToClient (to technician)
// deviceSig = base64url ECDSA P-256 (IEEE P1363) over UTF-8
//   "tassist-device-commit-v1\n" + sessionId + "\n" + participantId + "\n" + commitment

export type OpName =
  | "sysinfo.get" | "sysinfo.section" | "shell.exec" | "file.push" | "file.pull" | "chat"
  | "screen.view" | "input.control" | "fs.list" | "fs.rename" | "fs.mkdir" | "fs.delete"
  | "registry.read" | "registry.write" | "registry.import";
export type OpSummary = /* v1 variants */
  | { op: "sysinfo.section"; section: SysinfoSection }
  | { op: "screen.view"; display: number }
  | { op: "input.control" }
  | { op: "fs.list"; path: string }
  | { op: "fs.rename"; from: string; to: string }
  | { op: "fs.mkdir"; path: string }
  | { op: "fs.delete"; path: string; kind: "file" | "folder"; size: number | null }
  | { op: "registry.read"; key: string }
  | { op: "registry.write"; action: RegAction; key: string; name: string | null; type: RegType | null;
      oldSha256: string | null; newSha256: string | null; oldShown: string | null; newShown: string | null; backup: string }
  | { op: "registry.import"; changes: number; sha256: string; backup: string };
// OpAuthorize gains `elevated?: boolean` (asks to run that op as administrator; needs the `elevated` capability).
// OpResult.detail gains: frames?: number; durationMs (exists); entries?: number; backup?: string.

// ---------- ctl additions (technician -> agent) ----------
export type SysinfoSection = "overview" | "os" | "hardware" | "disks" | "network" | "processes"
  | "services" | "programs" | "startup" | "events";
export type RegHive = "HKCR" | "HKCU" | "HKLM" | "HKU" | "HKCC";
export type RegType = "REG_SZ" | "REG_EXPAND_SZ" | "REG_MULTI_SZ" | "REG_DWORD" | "REG_QWORD" | "REG_BINARY" | "REG_NONE";
export type RegAction = "set_value" | "delete_value" | "create_key" | "delete_key";
export type CtlRequestV3 =
  | { t: "screen.displays"; id: string }
  | { t: "screen.start"; id: string; display: number; maxFps: number; maxWidth: number; codecs: Array<"h264" | "jpeg"> }
  | { t: "screen.stop"; id: string }
  | { t: "screen.keyframe" }
  | { t: "screen.quality"; maxFps: number; maxWidth: number }
  | { t: "control.start"; id: string }
  | { t: "control.stop"; id: string }
  | { t: "sysinfo.section"; id: string; section: SysinfoSection }
  | { t: "fs.roots"; id: string }
  | { t: "fs.list"; id: string; path: string; elevated?: boolean }
  | { t: "fs.rename"; id: string; from: string; to: string; elevated?: boolean }
  | { t: "fs.mkdir"; id: string; path: string; elevated?: boolean }
  | { t: "fs.delete"; id: string; path: string; elevated?: boolean }
  | { t: "file.pull.request"; id: string; path: string; elevated?: boolean }   // existing, + elevated
  | { t: "file.push.offer"; id: string; transferId: string; name: string; size: number; sha256: string;
      onExists?: "keep_both" | "skip" }                                      // existing, + onExists
  | { t: "reg.list"; id: string; hive: RegHive; path: string }
  | { t: "reg.search"; id: string; hive: RegHive; path: string; query: string; maxResults: number }
  | { t: "reg.write"; id: string; action: RegAction; hive: RegHive; path: string; name?: string;
      type?: RegType; data?: string | number | string[]; elevated?: boolean } // REG_BINARY data = hex string
  | { t: "reg.export"; id: string; transferId: string; hive: RegHive; path: string }
  | { t: "reg.import"; id: string; transferId: string; size: number; sha256: string; elevated?: boolean };
// shell.exec gains `elevated?: boolean`.

// ---------- ctl additions (agent -> technician) ----------
export type CtlEventV3 =
  | { t: "hello"; /* v1 fields */ protocol?: number; mode?: "attended" | "unattended"; runsAs?: "user" | "system";
      features?: Array<"screen" | "control" | "fs" | "sysinfo_sections" | "registry" | "elevated"> }
  | { t: "screen.displays"; id: string; displays: Array<{ id: number; name: string; width: number; height: number; primary: boolean }> }
  | { t: "screen.started"; id: string; display: number; width: number; height: number; codec: "h264" | "jpeg" }
  | { t: "screen.stopped"; reason: "technician" | "employee" | "revoked" | "permission" | "helper" | "secure_desktop" | "error" }
  | { t: "screen.state"; secureDesktop: boolean; locked: boolean }
  | { t: "permission"; kind: "screen_recording" | "accessibility"; state: "granted" | "denied" | "asking" }
  | { t: "control.started"; id: string } | { t: "control.stopped"; reason: string }
  | { t: "sysinfo.part"; id: string; section: SysinfoSection; seq: number; last: boolean; rows: SysinfoRow[]; warnings?: string[] }
  | { t: "fs.roots"; id: string; roots: FsEntry[] }
  | { t: "fs.list"; id: string; path: string; seq: number; last: boolean; entries: FsEntry[]; truncated: boolean }
  | { t: "fs.done"; id: string; op: "rename" | "mkdir" | "delete"; path: string; trashed?: boolean }
  | { t: "reg.list"; id: string; hive: RegHive; path: string; keys: string[]; values: RegValue[]; truncated: boolean }
  | { t: "reg.search"; id: string; hits: Array<{ path: string; name: string | null }>; truncated: boolean }
  | { t: "reg.done"; id: string; backup: string };
export interface FsEntry { name: string; path: string; kind: "file" | "folder" | "drive" | "link"; size: number | null;
  mtime: string | null; hidden: boolean; readOnly: boolean }
export interface RegValue { name: string; type: RegType; data: string | number | string[]; truncated: boolean }
export type SysinfoRow = Record<string, string | number | boolean | null>;

// ---------- input channel "input" (console -> agent), JSON text frames ----------
// Coordinates are integers 0..65535, relative to the displayed screen (x * width / 65536).
export type InputEvent =
  | { kind: "mouse_move"; x: number; y: number }
  | { kind: "mouse_button"; button: 0 | 1 | 2; down: boolean; x: number; y: number }
  | { kind: "wheel"; dx: number; dy: number }                              // -1200..1200
  | { kind: "key"; code: string; down: boolean }                           // KeyboardEvent.code, allow-list
  | { kind: "text"; text: string }                                          // ≤ 64 chars, IME and paste of short text
  | { kind: "special"; key: "ctrl_alt_del" };                              // unattended + SYSTEM only
// "touch" is removed (no touch endpoint in v2).
```

### 3.2 Schemas (`schemas.ts`)

- `CapabilitySchema = z.enum(ALL_CAPABILITIES)`. `CapabilityListSchema = z.array(CapabilitySchema).max(10)`.
  - **Compatibility rule:** a protocol 2 agent still has `.max(6)` and the old enum. The server and the console MUST send it
    only `capsForProtocol(…, 2)` (tested).
- `OpAuthorizeSchema`: `op` is `z.enum([...15 OpName])`, `capability` is `z.enum(ALL_CAPABILITIES minus "elevated")`, and
  `elevated: z.boolean().optional()`. `OpSummarySchema` adds the variants above:
  - every path is `text(LIMITS.pathChars)` and every key `text(LIMITS.regPathChars)`;
  - `oldShown` and `newShown` are `text(200).nullable()`, and `backup` is `text(260)`.
- `OP_CAPABILITY` table in protocol (the single source used by the agent and both servers):

| op | capability | extra rule |
| --- | --- | --- |
| `sysinfo.get`, `sysinfo.section`, `registry.read` | `sysinfo` | |
| `shell.exec` | `shell` | `elevated` requires the `elevated` capability |
| `file.push` | `files_push` | |
| `file.pull`, `fs.list` | `files_pull` | |
| `fs.rename`, `fs.mkdir`, `fs.delete` | `files_manage` | |
| `registry.write`, `registry.import` | `registry_write` | |
| `screen.view` | `view` | |
| `input.control` | `control` | requires `view` effective too |
| `chat` | `chat` | |

- `CtlRequestSchema` and `CtlEventSchema` add every variant above, `.strict()`, with these limits:
  - `maxFps` 1..30, `maxWidth` 320..3840;
  - `query` ≤ 200 characters, `maxResults` ≤ 500;
  - `data` strings ≤ `LIMITS.regDataChars`, `MULTI_SZ` ≤ 256 items;
  - `rows` ≤ 500 per part, with each row ≤ 32 keys and each value string ≤ 1 000 characters;
  - `entries` ≤ 500 per part;
  - `keys` ≤ 2 000 and `values` ≤ 1 000 per `reg.list` (with `truncated`);
  - `displays` ≤ 16.
- `InputEventSchema`: integers in range; `code` must match `/^[A-Za-z0-9]{1,24}$/` **and** be in `INPUT_KEY_CODES` (an
  allow-list of the US layout codes plus F1–F24, arrows, Home, End, Page keys, Insert, Delete, Escape, Tab, Enter, Backspace,
  Space, the modifier keys, Numpad keys and Intl keys); `text` ≤ 64 characters with C0/C1 control characters refused.
- `ServerToClientSchema` and `ClientToServerSchema` `commit` variants gain `deviceSig: z.string().regex(/^[A-Za-z0-9_-]{86}$/).optional()`.
- `SessionSchema` gains `kind`, `assetId` and `presence` (optional).

### 3.3 Limits (`limits.ts`, new keys)

```ts
screenMaxFps: 30, screenDefaultFps: 15, screenMaxWidth: 3840, screenDefaultWidth: 1920,
screenChunkBytes: 60 * 1024,            // a frame is split into chunks of at most this
screenBufferHighWater: 2 * 1024 * 1024, screenBufferLowWater: 512 * 1024,
screenKeyframeIntervalS: 5, screenMaxFrameBytes: 4 * 1024 * 1024,
inputEventsPerSecond: 250, inputBurst: 500, inputTextChars: 64,
helperStartTimeoutMs: 10_000, helperRestartsPerSession: 3,
bannerConfirmTimeoutMs: 3_000,
fsListMaxEntries: 5_000, fsListPartEntries: 500, fsOpsPerMinute: 60,
sysinfoSectionMaxRows: 5_000, sysinfoPartRows: 500, sysinfoSectionMinIntervalS: 2, sysinfoCollectorTimeoutMs: 30_000,
eventMessageChars: 300,
regPathChars: 1024, regDataChars: 16_384, regListMaxKeys: 2_000, regListMaxValues: 1_000, regWritesPerMinute: 30,
regImportMaxBytes: 1024 * 1024, regImportMaxChanges: 2_000, regBackupDays: 90,
unattendedAskTimeoutS: 60, presenceIdleMinutes: 10,
deviceHeartbeatMinutes: 15, deviceOnlineGraceMinutes: 16, enrolmentMaxDays: 7,
helpRequestChars: 500, queueItemTtlHours: 8,
```

### 3.4 Screen channel framing (`screen.ts`)

The `screen` channel is created by the **console** after `screen.started` (reliable, ordered); the agent accepts at most one
per participant. Binary messages: a 20-byte header (big-endian), then the payload chunk.

| Offset | Size | Field |
| --- | --- | --- |
| 0 | 2 | magic `0x5453` ("TS") |
| 2 | 1 | version `1` |
| 3 | 1 | flags: bit0 keyframe, bit1 last chunk of frame |
| 4 | 1 | codec: 1 = H.264 Annex B, 2 = JPEG |
| 5 | 1 | display id |
| 6 | 2 | width |
| 8 | 2 | height |
| 10 | 4 | frame sequence |
| 14 | 2 | chunk index |
| 16 | 4 | capture timestamp, ms modulo 2³² |

`decodeScreenChunk` refuses:
- a wrong magic or version;
- `chunk index > ceil(screenMaxFrameBytes / screenChunkBytes)`;
- a width or height of 0 or above 8192;
- a frame whose reassembled size would exceed `screenMaxFrameBytes`.

The console drops incomplete frames when a newer sequence starts, and requests a keyframe if it dropped a keyframe.

### 3.5 Device envelopes (`device.ts`, Talio transport)

```ts
TaEnrolRequestSchema = so({ token: z.string().regex(/^[A-Za-z0-9_-]{43}$/), tenant: tenantKey, protocol: z.literal(3),
  deviceKey: DeviceKeySchema, facts: so({ hostname: text(), platform: z.enum(["windows","macos"]), os: text(), osBuild: text(),
  serial: text().nullable(), domainJoined: z.boolean().nullable(), mdmManaged: z.boolean().nullable(), agentVersion: text(64) }) })
TaEnrolResponseSchema = so({ assetId: id(), state: z.enum(["pending"]) })
TaDeviceHeartbeatSchema = so({ agentVersion: text(64), user: text().nullable(), presence: z.enum(["present","nobody","unknown"]),
  uptimeS: nonNegInt(), os: text(), ips: z.array(text(64)).max(8) })
TaDeviceStateSchema = so({ state: z.enum(["pending","active","disabled","removed"]), doorbell: z.string().regex(/^[a-z2-7]{26}$/).nullable(),
  connection: z.enum(["always","standby"]), policy: DevicePolicySchema.nullable() })
DevicePolicySchema = so({ whenPresent: z.enum(["ask","notify"]), whenNobody: z.enum(["senior","nobody"]), caps: CapabilityListSchema,
  hours: z.array(so({ day: z.number().int().min(0).max(6), from: hhmm, to: hhmm })).max(14).nullable(), maxMinutes: z.number().int().min(5).max(720),
  requireReason: z.boolean() })
TaDeviceMailSchema = so({ msgs: z.array(so({ id: posInt, msg: z.discriminatedUnion("type", [
  so({ type: z.literal("jump"), sessionId: id(), participant: ParticipantSchema, technician: VerifiedTechnicianSchema,
       requested: CapabilityListSchema, reason: text(500).nullable(), queueItemId: id().nullable() }),
  so({ type: z.literal("policy"), policy: DevicePolicySchema }),
  so({ type: z.literal("help_update"), itemId: id(), state: z.enum(["accepted","declined","expired"]) }),
  so({ type: z.literal("revoke") }) ]) })).max(50), next: nonNegInt() })
TaDeviceHelpSchema = so({ problem: z.string().min(1).max(LIMITS.helpRequestChars), user: text().nullable() })
```

An accepted Jump makes the device call `device.session-accept { sessionId }`. That call creates the session's endpoint record
bound to the **device key** (no join code, no new key). From then on the device uses the existing `endpoint.poll`,
`endpoint.send` and `endpoint.ice-servers` with `X-TA-Session` and the same device key. The endpoint counter window is per
session, as today.

### 3.6 Helper protocol (`agents/node-agent/src/helper.ts` ↔ `ta-helper desk`)

- Frames are `u32 length (big-endian) | u8 kind | payload`. Kind 1 = JSON control (UTF-8, ≤ 64 KiB); kind 2 = video frame:
  a 16-byte header (codec, flags, display, width, height, seq, ts) followed by the bytes, ≤ `screenMaxFrameBytes`.
- Agent → helper: `hello {version}`, `displays`, `capture.start {display, fps, maxWidth, codecs}`, `capture.stop`,
  `capture.keyframe`, `capture.rate {fps}`, `input {event}`, `banner.show {lines[], buttons[]}`, `banner.hide`,
  `consent.ask {technician, caps, sasDigitsLength, timeoutS}`, `sas.ask`, `permission.check`, `permission.request {kind}`,
  `presence`, `tray.enable`.
- Helper → agent: `hello {version, platform, encoders[], features[]}`, `displays {list}`, `capture.started {…}`,
  `capture.stopped {reason}`, `banner.shown`, `banner.closed`, `banner.button {name: "stop"|"end"|"chat"}`,
  `consent.result {granted[]|null}`, `sas.typed {digits}`, `permission {kind, state}`, `presence {present, locked, idleS, user}`,
  `secure_desktop {active}`, `help.request {problem}`, `error {code, message}`.
- **The agent treats the helper as untrusted output:**
  - every JSON message is parsed with a schema;
  - frames are bounds-checked;
  - a malformed message kills and restarts the helper, at most `helperRestartsPerSession` times, after which view and
    control stop with `helper`.
- The helper is found only at the fixed install path (`helperPath` in the config, absolute), never through `PATH`.

---

## 4. Server changes (Talio `talio-tassist` + schema `ta`)

### 4.1 Actions

Caller kinds: **T** technician; **E** endpoint (session proof); **D** device (device proof, D4); **P** public.

| Action | Caller | Request → response | Rules |
| --- | --- | --- | --- |
| `device.enrol` | P (rate-limited: 10 failures per IP in 15 min, as `join`) | `TaEnrolRequest` → `{ assetId, state: "pending" }` | Token hash found, not expired or revoked, tenant matches, company licensed. Otherwise a generic 404. Creates `ta.asset` as pending with the device key. Audit `device_enrolled`. One asset per device key thumbprint (a repeat returns the same id) |
| `device.state` | D | → `TaDeviceState` | The doorbell id and policy only when active |
| `device.heartbeat` | D | `TaDeviceHeartbeat` → `TaDeviceState` | Updates `last_seen_at`, user, presence, version and IPs. At most 1 per 60 s (429 otherwise) |
| `device.poll` | D | `{after}` → `TaDeviceMail` | No hold (bell-driven); acks rows up to `after` |
| `device.help` | D | `TaDeviceHelp` → `{itemId}` | Asset active; max 3 open items per asset; 10 per hour per asset |
| `device.help-cancel` | D | `{itemId}` → ok | |
| `device.session-accept` | D | `{sessionId}` → `{sessionId, protocol, pollUrl}` | The session is unattended and for this asset, and still `waiting_for_endpoint`; binds the endpoint (device key) |
| `device.session-refuse` | D | `{sessionId, reason: "policy_denied"\|"nobody_present"\|"outside_hours"\|"declined_by_employee"\|"local_cap"}` → ok | Ends the session `declined`; audited |
| `assets.list` | T | `{groupId?, q?, view?: "recent"\|"personal"\|"all", filter?, after?}` → `{assets, counts:{total,online,offline,standby,pending}}` | Only groups the caller may **see** (grants); pending assets only for `right/installers` |
| `assets.get` | T | `{assetId}` → `{asset, deviceKey (JWK), thumbprint, policy, facts}` | Same visibility |
| `assets.jump` | T | `{assetId, requested, reason?}` → `{session}` | 4.4 |
| `assets.update` | T admin+installers | `{assetId, name?, comments?, tag?, groupId?}` | Audited |
| `assets.approve` / `assets.disable` / `assets.enable` / `assets.remove` | T admin+installers | `{assetIds[] (≤ 200)}` | Remove revokes the key, deletes the doorbell and ends live sessions; audited per asset |
| `assets.pin` / `assets.unpin` | T | `{assetId}` | The Personal tree (`ta_ui`-like table `ta.user_pref`) |
| `groups.list` / `groups.save` / `groups.delete` | T (list) / admin | `{group: {id?, name, parentId?, defaultQueue, policy}}` | Delete only when empty |
| `grants.list` / `grants.save` | admin | `{groupId, grants: [{kind: "user"\|"team"\|"right", target, see: bool, jump: bool}]}` | Audited with before and after |
| `installers.create` | admin+installers | `{groupId, days: 1\|7, platform: "windows"\|"macos", tag?, policy}` → `{installer, token (once), enrolFile (JSON text)}` | Policy ⊆ group ceiling ∩ company `caps_ceiling` |
| `installers.list` / `installers.revoke` | admin+installers | | Revoke stops new enrolments; enrolled computers stay |
| `queues.list` | T tech | `{q?}` → `{tree: [{queue, label, count}], items}` | Personal and my teams; central people see every team queue of the chosen company |
| `queues.accept` | T tech | `{itemId}` → `{session}` | Creates an attended session to that asset (4.4), with consent on the device |
| `queues.decline` / `queues.transfer` | T tech | `{itemId, to?: {kind:"user"\|"team", target}}` | Audited |
| `audit.export` | T auditor | `{from, to, afterSeq?}` → `{records (≤ 1000), nextAfterSeq?}` | Audited once per export start (`audit_exported`, with the range) |
| `seal.list` / `seal.test` | T admin | → `{anchors}` / sends today's seal now | `seal.test` is limited to 1 per hour |
| `sessions.email-invite` | T owner | `{id, code, to: {kind:"person", username} \| {kind:"address", email}, lang}` → `{queued: true}` | D16: session waiting, `hashCode(code)` equals the live code, recipient rules, rate limits, `esign.queue_at` inside the transaction, audit `invitation_emailed` |
| `sessions.invite-copied` | T owner | `{id}` → ok | Audit `invitation_copied` only |
| `directory.people` | T tech | `{q}` (≥ 2 chars) → `{people: [{username, name, department, emailDomain}] ≤ 20}` | Same company; the full address is not returned (the server resolves it at send time) |
| `releases.latest` | P | `{product: "agent"\|"desktop", platform}` → `{version, path, sha256, size, signing}` | For the update checks; no secrets |
| `downloads.list` | T | changed | Both products; unsigned rows listed with `signing` (D11) |
| `me` | T | changed | Adds `rights[]`, `turnConfigured`, and `features` (which v2 pages are on) |

Existing actions change as follows:
- `sessions.create`, `consent.request` and `invitations.*` use the new ceiling (5.1).
- `endpoint.send` accepts `commit.deviceSig`.
- `op_authorize` uses `OP_CAPABILITY` and the `elevated` rule (4.3).

### 4.2 Migration `supabase/sql/2026-12-13_tassist_v2.sql` (additive only; nothing dropped or renamed)

```sql
-- groups, computers, grants, installers, device mail, queues, user preferences
create table if not exists ta.asset_group (id uuid primary key, company integer not null, name text not null check (length(name) between 1 and 80),
  parent_id uuid, default_queue text not null default '', policy jsonb not null, created_at timestamptz not null default now(), unique (company, name));
create table if not exists ta.asset (id uuid primary key, company integer not null, group_id uuid not null references ta.asset_group (id),
  state text not null check (state in ('pending','active','disabled','removed')), name text not null, comments text not null default '', tag text not null default '',
  platform text not null check (platform in ('windows','macos')), facts jsonb not null, device_jwk jsonb not null, thumbprint text not null unique,
  doorbell text unique, connection text not null default 'always' check (connection in ('always','standby')),
  last_ctr bigint not null default 0, ctr_mask bigint not null default 0, invalid integer not null default 0, blocked_until bigint not null default 0,
  last_seen_at bigint, last_user text, presence text, agent_version text, last_accessed_at timestamptz, last_accessed_by text,
  enrolment_id uuid, approved_by text, approved_at timestamptz, created_at timestamptz not null default now());
create index if not exists asset_company_group on ta.asset (company, group_id, state);
create table if not exists ta.group_grant (company integer not null, group_id uuid not null references ta.asset_group (id) on delete cascade,
  kind text not null check (kind in ('user','team','right')), target text not null, see boolean not null, jump boolean not null,
  primary key (company, group_id, kind, target));
create table if not exists ta.enrolment (id uuid primary key, company integer not null, group_id uuid not null references ta.asset_group (id),
  token_hash text not null unique, platform text not null, tag text not null default '', policy jsonb not null,
  expires_at timestamptz not null check (expires_at <= created_at + interval '7 days'), revoked_at timestamptz, created_by text not null,
  created_at timestamptz not null default now(), used integer not null default 0);
create table if not exists ta.device_mail (id bigint generated always as identity primary key, company integer not null, asset_id uuid not null,
  msg jsonb not null, created_at bigint not null);
create index if not exists device_mail_box on ta.device_mail (asset_id, id);
create table if not exists ta.queue_item (id uuid primary key, company integer not null, asset_id uuid not null, queue text not null,
  requester text, problem text not null check (length(problem) <= 500), state text not null check (state in ('waiting','accepted','declined','cancelled','expired')),
  created_at timestamptz not null default now(), queued_at timestamptz not null default now(), accepted_by text, session_id uuid);
create index if not exists queue_open on ta.queue_item (company, queue, state, queued_at);
create table if not exists ta.user_pref (company integer not null, user_id uuid not null, pinned uuid[] not null default '{}', recent uuid[] not null default '{}',
  filters jsonb not null default '[]', primary key (company, user_id));
alter table ta.settings add column if not exists invite_domains text[] not null default '{}';
alter table ta.settings add column if not exists agent_download_url text not null default 'https://github.com/srayu2100-max/T-Assistance/releases'
  check (agent_download_url ~ '^https://');
alter table ta.release add column if not exists product text not null default 'agent' check (product in ('agent','desktop'));
alter table ta.release add column if not exists signing text not null default 'none' check (signing in ('none','company','public'));
alter table ta.release add column if not exists cert_sha256 text;
-- ta.release primary key stays (version, platform); desktop rows use platform names 'desktop-windows' and 'desktop-macos'.

-- RLS exactly as v1: enable + FORCE + policy ta_company using ta.scope_ok(company) on every new table; grants to ta_service only.
-- security definer, ta_service-executable, returning only (asset_id, company): ta.find_enrolment(token_hash), ta.find_asset(asset_id)
--   (the device proof needs the company before it is known, like find_endpoint).
-- ta.take_asset_counter(asset uuid, ctr bigint, now bigint): the same 32-counter window as ta.take_counter.
-- trigger device_mail_bell: after insert on ta.device_mail -> realtime.send('{}', 'bell', 'ta:d:' || asset.doorbell, false)
--   (public channel; empty payload; wrapped in exception handler like ta.bell).
-- ta.janitor() additions: device_mail older than 1 day; queue items waiting > 8 h -> expired; assets offline longer than their group's
--   removeOfflineDays -> state 'removed', doorbell null (and an audit row through ta.audit_append with type asset_removed_offline);
--   enrolments expired > 30 days deleted (the audit keeps the facts); user_pref.recent capped at 20.
```

The checks file adds:
- RLS on each new table (a cross-company select returns 0 rows);
- `ta.find_enrolment` and `ta.find_asset` not executable by `anon` or `authenticated`;
- `enrolment.expires_at` refusing more than 7 days;
- the counter window on assets.

### 4.3 Operation authorisation changes (`core/sessions.ts authorizeOp`)

`authorizeOp` keeps every v1 and integration check (session, participant, re-read rights (M2 review fix), ceiling,
recorded consent, SAS, rate limits, audit before the answer). In addition:
1. The capability comes from `OP_CAPABILITY[msg.op]`; a mismatch with `msg.capability` is `bad_request`.
2. `input.control` also needs `view` effective.
3. `msg.elevated === true` needs `elevated` in the participant's ceiling and consent (the device's policy consent when
   unattended), and two-step (O2). An attended session never has `elevated` in any ceiling.
4. For an unattended session, the "recorded consent" is the device's `consent` message, which the agent computes as
   `requested ∩ policy.caps ∩ localCap` (and the person's ticks under `ask`). "SAS confirmed" is set by the device's
   `sas_result` after **either** a typed code (`ask`) **or** `matched: true, via: "device_key"` once the console has sent
   `device_verified`. See 4.5.
5. For an unattended session, the policy is re-checked on every op: hours, `maxMinutes` since start, and the asset still
   active. When it fails: deny with `policy_denied` and end the session (`policy`).
6. New rate windows: `fs.*` 60 a minute per participant; `registry.write` 30 a minute; `sysinfo.section` 1 per 2 s per
   section.

New `OP_TABLE` rows map to the audit events in section 8.

### 4.4 Jump and queue accept

`assets.jump`:
1. Licence, role and `right/unattended`.
2. The group grant `jump` for the caller.
3. Asset `active`.
4. `requested ⊆ ceiling` (5.1).
5. Two-step if any requested capability is SAS-gated (O2: every unattended capability is).
6. A reason when `policy.requireReason`.
7. The policy hours (server clock in the company's time zone; Talio's company setting, default Asia/Vientiane).

Then it:
- creates a session with `kind: "unattended"`, `assetId`, and the owner participant `active`. There is no
  `pending_employee` step, because the device applies the policy;
- writes a `jump` message to `ta.device_mail` (the bell rings);
- audits `asset_jump_requested` (asset, reason, requested).

The device answers within 30 s with `session-accept` or `session-refuse`. Otherwise the sweep ends the session `expired`
("Not reachable"). A **standby** asset gets 16 minutes.

`queues.accept` does the same, but the session has `kind: "attended"`, `assetId`, and the owner `pending_employee`. The
device runs the attended consent through the helper dialog (typed code required). Ownership, invitations and transfer work as
for any session.

### 4.5 Device-key verification step (unattended MITM defence, D4)

1. The agent's `commit` carries `deviceSig`.
2. The server relays it unchanged; it cannot forge it.
3. The console:
   - verifies `deviceSig` with the asset's key from `assets.get`;
   - checks the key against its local pin (`DeviceKeyPins`);
   - checks the answer's fingerprint against the commitment (v1).

   On success the console sends `{t: "device_verified"}` on `ctl`. This is a new ctl request; the agent accepts it only
   after the DTLS association it committed to is up.
4. The agent then sends `sas_result {participantId, matched: true, via: "device_key"}`. The schema gains
   `via?: "typed" | "device_key"`, and the server records it in `sas_confirmed`.

Under `whenPresent: ask`, a typed code is **also** required (`via: "typed"` after the device-key step).

---

## 5. Permissions and consent

### 5.1 Rights, roles and ceilings (Talio, server-enforced)

New rights lines in the module's role page. Like O1, every one is `"none"` for every account type, owners and super
administrators included, until a role is given it:

| Rights line (`TASSIST_RIGHTS`) | Grants |
| --- | --- |
| `right/commands` (exists) | `sysinfo` (incl. registry read), `shell`, `files_push`, `files_pull`, `files_manage`, `control` (Q2) |
| `right/registry_write` (new) | `registry_write` (needs `right/commands` too) |
| `right/unattended` (new) | Jump and see computers in granted groups; unattended sessions |
| `right/installers` (new) | Installers, approving and removing computers, groups, grants and policies (needs an administrator account) |
| `right/elevate` (new) | `elevated` in unattended sessions (needs `right/unattended` + `right/commands`) |

```
rightsCaps(i) = (senior ? [sysinfo, shell, files_push, files_pull, files_manage, control] : [])
              ∪ (senior && rights.registry_write ? [registry_write] : [])
              ∪ (rights.unattended && rights.elevate && senior ? [elevated] : [])
roleCaps(i)   = (technician ? [view, chat] : []) ∪ rightsCaps(i)
ceiling(owner, attended)   = roleCaps ∩ settings.caps_ceiling − {elevated}
ceiling(owner, unattended) = roleCaps ∩ settings.caps_ceiling ∩ group.policy.caps
ceiling(guest)             = as v1 (∩ owner roleCaps ∩ invitation caps), plus the session's group term when unattended
endpointCaps(agent v3)     = all except none; endpointCaps(agent ≤ v2) = V2 caps minus view; endpointCaps(web) = [view, chat]
effective                  = ceiling ∩ consent ∩ endpointCaps ∩ (attended: employee ticks | unattended: policy ∩ localCap)
                             minus SAS_GATED until SAS (typed or device_key)
```

`me.rights` lists the rights. The pages only mirror; the server decides on every call, and re-reads rights on every op (the
existing M2 fix).

### 5.2 Permission matrix additions

| Action | technician | senior (commands) | + unattended | + installers (admin) | auditor |
| --- | --- | --- | --- | --- | --- |
| Screen view (attended) | yes | yes | | | no |
| Remote control | no | yes (Q2) | | | no |
| File manager browse/download/upload | no | yes | | | no |
| Rename/new folder/delete | no | yes | | | no |
| Registry read | no | yes | | | no |
| Registry write | no | with `right/registry_write` | | | no |
| See computers (granted groups) | no | no | yes | yes (all groups) | no |
| Jump | no | no (view/chat-only Jump is allowed for technician + unattended) | yes | | no |
| Run as administrator (unattended) | no | no | with `right/elevate` | | no |
| Queues: see, accept, transfer, decline | yes (own and team) | yes | | | no |
| Installers, approve, groups, grants, policies | no | no | no | yes | no |
| Audit export, seal list | no | no | no | admin: seal list | yes |

### 5.3 Consent (employee side, attended; enforced by the agent)

| Capability | Prompt text | Per-use confirmation |
| --- | --- | --- |
| view | "Let <name> see your screen. A banner shows while they can see it; click Stop at any time." | none (banner) |
| control | "Let <name> use your mouse and keyboard. They can do anything you can do on this computer." | none (banner says "controlling") |
| sysinfo | v1 text + "…and read settings in the Windows registry" | no |
| files_pull | "Let <name> see your folders and ask for files (you approve each file)" | **each file** |
| files_push | v1 | no |
| files_manage | "Let <name> rename files, create folders and delete files in your folders. Deleted files go to the Recycle Bin (Trash)." | **each delete** |
| registry_write | "Let <name> change Windows registry settings. You see and approve each change; a backup is kept." | **each change / import batch** |
| elevated | never offered attended | — |

- **Revocation is local-first, as in v1.** Stop on the banner revokes `view` and `control` for every participant. Revoking
  `control` alone (terminal `revoke control`, or the banner's "Stop control" button) keeps `view`.
- **macOS permissions:** when `view` is granted and the helper reports `screen_recording: denied`, the agent asks the helper
  to request it, shows the employee "Open System Settings › Privacy & Security › Screen Recording, turn on T-Assistance
  Agent, then reopen it", and tells the console (`permission` event), which shows "Waiting for the employee to allow screen
  recording". Accessibility works the same way for `control`.

### 5.4 Unattended rules (device side; enforced by the agent)

| Situation | Policy | Outcome |
| --- | --- | --- |
| Someone present | `ask` | Helper dialog: verified technician, company, caps (untickable), reason, typed code. 60 s timeout → refused (`declined_by_employee`) |
| Someone present | `notify` | Connect; banner "IT Support is connected… Connected without asking, by company policy for this computer"; **End session** always available to the person; a toast at start |
| Nobody present | `senior` | Connect if the technician is senior (the server enforces it; the agent checks `participant.technician.roles` includes `senior_technician`) |
| Nobody present | `nobody` | `session-refuse nobody_present` |
| Outside hours / over max minutes | any | Refused or ended (`outside_hours` / `policy`) |
| Capability not in `localCap` | any | Never granted, whatever the server says |
| Person signs in during a nobody-present session | any | Banner appears at once. Under `ask`, view and control **pause** until the person allows them (non-screen operations go on) |
| Person ends from the banner | any | Session ends for everyone (`endpoint`), audited `ended_by_person` |

---

## 6. UI changes in `src/tassist` (Talio) and the technician app

- **Home** (D6 layout) replaces the Overview body for technicians. Auditors and admins without technician rights see the
  old Overview counters. The top bar keeps "Start…" and "Session key". The canvas's "Waiting for help", "My live
  sessions", "Computers online" and "Need an update" counters move into small chips in the top bar.
- **Live session window:**
  - header chips: "Encrypted · code checked" or "Encrypted · computer key checked" (unattended), "Employee present" or
    "Unattended · company computer";
  - tabs Screen, Shell, Files, System info, Registry (Windows only), with each tab hidden when the agent's `features` lack
    it, and locked with a reason when not effective;
  - right rail: people, "Allowed by the employee" chips (now including Control and Files: ask), chat, and session facts.
- **Screen tab** (TAScreen):
  - a display picker, a "Control: on/off" toggle (requests `control` consent when missing), Fit / Full screen, a quality
    choice (auto, 5/15/30 fps), and "Send Ctrl+Alt+Del" (unattended + SYSTEM only);
  - stats (resolution, fps, delay, bitrate) and "Direct connection" or "Through relay";
  - keyboard capture only while the canvas has focus and control is on; `Escape` held for 1 s releases focus;
  - mouse moves are coalesced per animation frame.
- **Files tab** (TAFiles): left pane "This computer" (the technician's files via `<input type=file>` and drag and drop; the
  browser has no file system access, by design), right pane the remote computer, and a transfer queue with an "If a file
  exists" choice (keep both / skip), progress, speed, time left, status and SHA-256 result. Delete needs a confirmation
  dialog that names the file. Then "Waiting for <employee> to approve" when attended.
- **System info tab** (TASysinfo): tabs Overview, Hardware, Disks, Network, Processes, Services, Programs, Startup, Events;
  Refresh and Export (CSV or JSON generated in the browser; never sent to the server).
- **Registry tab** (TARegistry): tree, values table, search, Export .reg (download), Import .reg (preview list of changes,
  then authorise), New key, New value, Edit, Delete. Editing controls are disabled with the reason text when
  `registry_write` is not effective.
- **Administration:**
  - **Computers and groups:** groups, grants, policy editor (TAAdmin fields), pending approvals with bulk approve, disable,
    remove.
  - **Agent installers:** the wizard (TAAdmin), the installers made (with revoke), and the `enrol.json` download (shown
    once, with the warning "Anyone with this file can ask to enrol a computer until it expires; each computer still needs
    approval").
  - **Downloads** (D11, M8): two sections, "Agent (for staff computers)" and "Technician app", with Windows and macOS rows,
    version, size, SHA-256, a signing badge ("Unsigned" / "Signed with your company certificate"), install steps, and
    attended / unattended command lines (`msiexec /i … MODE=unattended ENROLFILE=…`).
  - **People and roles:** rights columns.
  - **Audit log:** Export, Seals.
  - **Settings:** seal recipients, "Send a test seal", relay (TURN) status.
- **Technician app mode** (`?app=tassist`, D14): no Talio sidebar or Hub; the IT Support menu as a slim left rail; live
  sessions in new windows; the update banner comes from the shell.
- All text through `tx()`, in four languages. No `innerHTML` or `dangerouslySetInnerHTML` (grep test). Day and night
  themes. The teal accent from the canvas.

---

## 7. Security checklist (the reviewer answers each item)

Numbering continues the integration checklist (1–25).

26. The server never receives screen frames, input events, file bytes, directory listings' contents beyond the audited
    path, command text beyond `commandRedacted`, registry data beyond the redacted `oldShown` / `newShown`, or sysinfo rows.
    A grep test asserts that no `talio-tassist` code path reads a `screen`, `input` or `bulk:` channel type or any
    `sysinfo.part` / `fs.list` / `reg.list` shape.
27. `view`, `control` and every new capability are SAS-gated. Unattended, the device-key step (4.5) replaces the typed code
    only when no one present was asked; under `ask` both are required.
28. The console verifies `deviceSig` against the asset key **and** a local pin before sending `device_verified`; a pin
    change needs an explicit, audited technician action. The agent accepts `device_verified` only on the committed
    association.
29. The agent streams no frame unless the helper has reported `banner.shown` within `bannerConfirmTimeoutMs`, and stops
    capture on `banner.closed`. No configuration or policy can hide the banner (no field exists).
30. Stop on the banner revokes view and control locally before anything is sent to the server (local-first).
31. Input events are schema-checked, rate-limited (250/s, burst 500), dropped unless `control` is effective, and never
    logged anywhere (not locally, not in the audit). Only `control_started` and `control_stopped` with durations are
    audited.
32. `ta-helper` is spawned only from the absolute configured path; its output is parsed with schemas; malformed output kills
    it; restarts are capped.
33. Windows shell commands run only inside a Job Object (`ta-helper job`), with no breakaway; if the self-check fails,
    `shell` is unavailable (fail closed). Cancel, revoke, end and signaling loss kill the job.
34. Enrolment tokens: 32 random bytes, shown once, stored as SHA-256, ≤ 7 days, revocable, rate-limited, tenant-checked,
    generic 404. Each enrolled computer is **pending** until an administrator with `right/installers` approves it.
35. Device proofs use their own domain (`tassist-device-v1`), the action, the asset, a sliding counter and the body hash;
    removing or disabling a computer revokes its key at once and ends its live sessions.
36. The agent enforces `server policy ∩ localCap` for unattended sessions; `localCap` is read only from the installed
    config file (writable only by administrators or root) and never from the server.
37. Service mode runs only as SYSTEM or root. Operations run as the signed-in user unless `elevated` is effective;
    `elevated` is never in an attended ceiling.
38. Unattended rules of 5.4 hold, including the 60 s `ask` timeout (refuse, never downgrade) and pausing view and control
    when a person signs in under `ask`.
39. Jump checks the licence, roles and `right/unattended`, the group grant, asset state, ceiling, two-step, reason and
    hours, and audits before ringing the device.
40. The device doorbell is public but carries an empty payload, and its topic is 128 random bits per asset, rotated on
    re-approval.
41. File manager: browse roots and the deny list (D7) are enforced in the agent after `realpath`; UNC and device paths are
    refused; delete goes only to the Recycle Bin or Trash, or is refused; every list and change is authorised and audited.
42. Registry: writes refused for the agent's own keys and service; backup before each change; per-change employee approval
    when attended; values redacted by name pattern and capped; HKU of other users only when elevated.
43. Sysinfo collectors are fixed scripts with no technician input; process command lines are not collected; event messages
    are capped and sanitised.
44. New rights default to "none" for every account type (O1 rule extended), and the server re-reads them on every op.
45. Protocol ≤ 2 endpoints only ever receive v2 capability lists (tested with the old strict schema).
46. Installers: packages are immutable and versioned with SHA-256 shown; `signing` is shown truthfully; `enrol.json` is
    never stored in the bucket.
47. The technician app grants no Tauri IPC to remote content, locks navigation to Talio and Supabase origins, and accepts
    updates only with a valid Tauri update signature.
48. Free-plan budget (section 9) is asserted by a unit test that computes calls per month from the configured intervals.
49. E-mail invitations (D16):
    - only the owner of a waiting session can send one;
    - the code sent must hash to the live code;
    - one recipient per e-mail, either from the directory or a validated typed address (allowed domains when set);
    - the rate limits hold;
    - the code is not in the join link, nor in the audit, nor in any log;
    - the e-mail text grants nothing by itself and carries the safety paragraph.
50. The invitation template sanitises every value (name, company, URLs) and is plain text; the tenant key in the link is
    non-secret, and no token or secret is ever in an e-mail.
51. No "Coming in v2" placeholder remains at the web checkpoint; every menu entry opens a working page or is absent.

---

## 8. Audit events (new)

All events keep the v1 and integration fields (`company`, actor, source, outcome).

| Type | Source | Detail |
| --- | --- | --- |
| `screen_view_authorized` / `screen_view_denied` | server | opId, participantId, display, reason |
| `screen_view_finished` | endpoint | opId, outcome, durationMs, frames, stoppedBy (`technician`/`employee`/`revoked`/`permission`/`helper`) |
| `control_authorized` / `control_denied` / `control_finished` | server / endpoint | opId, participantId, durationMs (no keys, no positions) |
| `sysinfo_section_authorized` / `_denied` | server | opId, section |
| `file_list_authorized` / `_denied` | server | opId, path |
| `file_rename_authorized` / `file_mkdir_authorized` / `file_delete_authorized` (+ `_denied`, `_finished`) | server / endpoint | opId, path(s), kind, size, trashed |
| `registry_read_authorized` / `_denied` | server | opId, key |
| `registry_write_authorized` / `_denied` / `_finished` | server / endpoint | opId, action, key, name, type, oldSha256, newSha256, oldShown, newShown, backup |
| `registry_import_authorized` / `_finished` | server / endpoint | opId, changes, sha256, backup |
| `elevated_op` (detail flag on the op's own event: `elevated: true`) | server | — |
| `device_enrolled` | server | assetId, enrolmentId, hostname, platform, thumbprint, domainJoined, mdmManaged |
| `device_enrol_failed` | server | ip, reason (`not_found` / `expired` / `revoked` / `tenant`) |
| `asset_approved` / `asset_disabled` / `asset_enabled` / `asset_removed` / `asset_removed_offline` / `asset_updated` | server | assetId, by, before/after |
| `device_proof_failed` | server | assetId, reason |
| `asset_jump_requested` | server | sessionId, assetId, reason, requested, presence |
| `unattended_session_started` / `unattended_session_refused` | server (from device) | sessionId, assetId, policy outcome (`ask`/`notify`/`nobody`), granted, refusalReason |
| `ended_by_person` | endpoint | sessionId |
| `device_key_verified` / `device_key_pin_changed` | server (from endpoint / console) | participantId, thumbprint |
| `installer_created` / `installer_revoked` | server | enrolmentId, groupId, days, platform, policy |
| `group_saved` / `group_deleted` / `grants_changed` / `policy_changed` | server | groupId, before, after |
| `help_requested` / `queue_accepted` / `queue_declined` / `queue_transferred` / `queue_expired` | server | itemId, assetId, queue, to, sessionId (no problem text: it may hold personal data; length only) |
| `invitation_emailed` | server | sessionId, recipientDomain, recipientSha256, source (`directory`/`typed`), lang (never the code or address) |
| `invitation_copied` | server | sessionId |
| `audit_exported` | server | from, to, by |
| `seal_test_sent` | server | by, recipients count |

The local agent log (v1 item 29) mirrors the endpoint-side events. In service mode it lives in
`%ProgramData%\T-Assistance\logs` or `/Library/Logs/T-Assistance`, readable by administrators only.

---

## 9. Free-plan budget (Supabase Free, owner pays nothing now)

| Item | Per unit | Example: 3 companies, 60 computers (all "always"), 6 technicians, 40 sessions/day of 20 min |
| --- | --- | --- |
| Device heartbeat every 15 min | 2 880 calls / computer / month | 172 800 |
| Jumps, help requests, enrol | ~5 calls each | ~10 000 |
| Live session: endpoint long-poll 20 s + sends + technician fetches | ~60 + ~150 + ~120 per 20 min | 40 × 30 × 330 ≈ 396 000 |
| **Function calls / month** | | **≈ 580 000: over 500 k** |

So the defaults are tuned:
- The endpoint long-poll becomes **25 s** (the owner's limit).
- The technician fetch is bell-driven only, with a 20 s fallback, not 10 s.
- Heartbeats for standby computers are every 30 min.

That brings the example to **about 420 k**. The test (item 48) fails if the defaults exceed 450 k for this reference load.

Other limits:
- **Realtime:** 200 concurrent connections. Every always-ready computer and every open technician page is one. About
  150 always-ready computers fit.
- **Database:** 500 MB. The audit is about 600 B a record; 3 years of the example is about 150 MB.
- **Storage:** 1 GB. Keep the 2 newest versions of each package (about 8 files × 40 MB).
- **Egress:** 5 GB.
- **Pausing:** Free projects pause after 7 days without requests; heartbeats prevent that.

The Settings page shows "Estimated calls this month" from `ta.rate` counters, so the owner sees when to upgrade.

---

## 10. Build milestones

Rules (both repositories):
- Each milestone ends green from a clean install. In T-Assistance: `npm run typecheck && npm test`, plus `cargo test -p
  ta-helper` when the helper changed. In Talio: `npm run bundle && npm test`.
- Tests use only in-process servers, MemStore, the fake backend, the **fake helper** and temporary folders. There is no
  network and no external service.
- Playwright specs (Talio `tests/tassist-*.mjs`, T-Assistance `e2e/`) use the locally installed Chrome, as today, and skip
  cleanly without it.
- Each T-Assistance milestone that changes the protocol ends with a resync of Talio's vendored copy (`tests/tassist-vendor.mjs` green).
- Items marked **[HW]** can only be verified on real Windows or Mac hardware; they are listed again in section 11 and
  become the release gate for that platform.

### 10.0 Order (owner priority: the web module first)

Every milestone below has a **W part** (Talio: `src/tassist`, `talio-tassist`, schema `ta`, `tests/tassist*`, tested with
MemStore, the fake backend and the **in-page fake endpoint**, which is extended to speak protocol 3: screen frames from
fixtures, `fs.*`, `sysinfo.part`, `reg.*`) and an **A part** (T-Assistance: agent, `ta-helper`, packaging). The fake
endpoint answers exactly as the protocol says, so the web module can be finished and tested before any native code exists.
The A parts later make the same flows work with a real agent, with no change to the pages.

| Step | Milestone part | Depends on |
| --- | --- | --- |
| 1 | **P0** Protocol 3 (types, schemas, limits, `OP_CAPABILITY`, `screen.ts`, `device.ts`, `invite-text.ts`) in T-Assistance, pure code only; re-vendor into Talio | — |
| 2 | **ME** E-mail invitations (W) | P0 |
| 3 | **M8a-W** Downloads page: "Agent (for staff computers)" and "Technician app" sections; `downloads.list`, `releases.latest`, release columns | P0 |
| 4 | **M3-W** Computers and groups, tags, status, Home with queues (Accept, Decline, Transfer) and Jump; **remove every "Coming in v2" placeholder** (`soonTop` entries become pages) | P0 |
| 5 | **M4-W** Server side of enrolment, approval, policies, device actions, installer wizard, device-key verification in the console (tested with a scripted fake device) | M3-W |
| 6 | **M5-W, M6-W, M7-W** Session view: two-pane files, the nine system info tabs, registry, all against the fake endpoint | P0 |
| 7 | **M1-W** Screen tab (view and control) against the fake endpoint (JPEG and H.264 fixtures); the web endpoint's existing browser screen share keeps working | P0 |
| 8 | **M9-W** Admin portal: rights columns, policies, audit export, seals, budget estimate | M3-W, M4-W |
| ✔ | **Checkpoint: "Web module complete"** (10.1) | 2–8 |
| 9 | **M10** Technician desktop app (Tauri shell around the finished web module) | checkpoint |
| 10 | **M2-A** Windows Job Object and the `ta-helper` skeleton | — |
| 11 | **M1-A** Screen and control in the agent and the helper ("as soon as the agent supports it", the Screen tab simply lights up) | M2-A |
| 12 | **M5-A, M6-A, M7-A** Agent file manager, collectors, registry | M2-A (M7 needs the helper) |
| 13 | **M8a-A** Packages: MSI and pkg for the attended agent, release script | M2-A |
| 14 | **M4-A + M8b** Unattended service, LaunchDaemon, enrolment on the device, GPO/MDM guides | M1-A, M8a-A |
| 15 | **M17** Team chat in sessions, technician notes, canned messages, satisfaction survey (mostly web; the survey needs a small agent/web-endpoint part) | checkpoint |
| 16 | **M12** Auto-start connections (web) | M4-A |
| 17 | **M13** Session-end action: lock or sign out | M4-A |
| 18 | **M11** Process and service actions | M6-A, M4-A |
| 19 | **M14** Session extras: clipboard, annotations, reboot and reconnect, PTY shell tabs, saved scripts | M1-A, M2-A, M4-A |
| 20 | **M15** Session recording, encrypted in the technician's console to the auditors' keys | M1-A |
| 21 | **M16** Credential vault (last; high risk; see section 14.8) | M4-A, M14 |

Steps 15–21 follow the owner's decision to match the reference console fully (section 14). M17 and M12 have the
largest web share, so they come first; M16 comes last by design.

Within each milestone section below, acceptance items in **Talio** (`tests/tassist-*.mjs`) belong to the W part. Items in
**T-Assistance** (vitest, `cargo test`, `e2e/`) belong to the A part.

### 10.1 Checkpoint: "Web module complete"

The web module is complete when **all** of these pass in Talio from a clean `npm ci` (`npm run bundle && npm test`, no
network) **and** a reviewer walk-through on a staging project with the fake endpoint page (`tests/ta/fake.mjs --serve`)
shows the same:

1. `tests/tassist-invite.mjs` (ME) is green.
2. Menu: SUPPORT (Home, Live sessions, Invitations, Session history) and ADMINISTRATION (Computers and groups, Agent
   installers, Downloads, People and roles, Audit log, T-Assistance settings) all open working pages. A grep test finds
   **no** `soonTop` and no "Coming in v2" string in `src/tassist/` or the i18n files (checklist 51).
3. Home (D6): Start… → code dialog with E-mail / Copy; Session key; the queue split (Accept, Decline, Transfer, search,
   My queues tree with counts, the nine columns, the empty state); the computer split (Jump, Create ▾, Copy, Remove,
   Properties, Export ▾, Add filter, search, Save, the trees, the nine columns); the status bar counts. All are driven by
   MemStore seeds.
4. Jump to a seeded unattended computer with the scripted fake device: `device_verified` after the device-key check; the
   "Unattended · company computer" chip; a pin change warning when the seeded key changes.
5. Queue item → Accept → attended session with consent and the typed code on the fake device.
6. Live session against the fake endpoint, every tab:
   - Screen: frames render; the Control toggle asks for consent; input goes only after the grant;
   - Shell;
   - Files: two panes, upload, download with approval, rename, new folder, delete with confirmation to "Recycle Bin";
   - System info: nine tabs and Export;
   - Registry: read, an edit with approval, and the import preview;
   - chat, people, and the "Allowed by the employee" chips.
7. Downloads: both sections, both platforms, SHA-256, the "Unsigned" badge, install steps, and the generated
   `agent.config.json`.
8. Administration: installer wizard → `enrol.json` once; pending approval → approve; group policy editor; grants;
   People and roles shows the five rights; Audit log export verifies its own chain; seal list and "Send a test seal".
9. Rights: each of the five rights defaults to "No access" for Admin on the role page, and each gated action answers 403
   without it (one test per right).
10. Day and night themes, Thai headings, no console errors, and no `innerHTML` / `dangerouslySetInnerHTML` (grep).
11. `tests/tassist-boundary.mjs`, `tassist-vendor.mjs`, `tassist-pg.mjs` (when `TASSIST_PG_URL` is set) and every
    earlier T-Assistance test in Talio are green.

### ME. E-mail invitations (W)

- **Owner decision (binding for ME and every later invitation change):**
  - The invitation e-mail must be short: only the code or link and how to install (3 or 4 steps), with no long
    explanation.
  - Download links are Talio URLs (`talioenterprisesuite.cloud/download/...`), never GitHub.
- **Scope:**
  - D16: `sessions.email-invite`, `sessions.invite-copied`, `directory.people`, the template in the vendored
    `invite-text.ts`, the settings fields `invite_domains` and `agent_download_url`;
  - the code dialog's "E-mail the invitation" (directory picker or typed address) and "Copy invitation" / "Copy link";
  - the audit events.
- **Accept (offline):**
  - `tests/tassist-invite.mjs` (Node, `handle()` + MemStore with a recording `queueMail` stub in place of
    `esign.queue_at`):
    - the owner of a waiting session with the right code → one queued mail whose `to` has exactly the resolved address,
      and whose text contains the grouped code, the expiry, the verified name, the Talio account, the company, the
      join link **without** the code, both download links and the safety paragraph;
    - a wrong code → 400 and no mail;
    - a non-owner → 403;
    - an ended or connected session → 409;
    - a typed address outside `invite_domains` → 400;
    - a malformed address, or two addresses, → 400;
    - the 6th mail for one session, the 21st per technician per hour (fake clock) → 429;
    - the audit row has the domain and SHA-256 and does **not** contain the code or the local part (a string search over
      the whole audit table);
    - `directory.people` never returns full addresses and never people of another company;
    - a name containing control or bidi characters is sanitised in the text.
  - `tests/tassist-pages.mjs`:
    - Start… shows E-mail and Copy;
    - picking a person from the directory and sending shows "Invitation sent to …@<domain>";
    - Copy puts the same text on the clipboard (`navigator.clipboard` stub) and records `invitation_copied`;
    - Thai UI → Thai text first, English below.
  - The checks SQL notes the staging check that `esign.queue_at` delivered one real message (go-live).
- **[HW]** none (staging: the real mail arrives from the company's sender).

### M8a. Packages and Downloads (attended agent + Downloads page with both products)

- **Scope:**
  - `scripts/package-agent.mjs` produces the **attended** agent as an MSI (from a generated `.wxs`) and a macOS `.pkg`
    with the `.app` bundle (D11), unsigned by default, with `--signing company` support.
  - `scripts/release.mjs` adds `product` and `signing`.
  - In Talio: migration columns `product`, `signing`, `cert_sha256`; `downloads.list` lists unsigned rows and both
    products; `releases.latest`; the Downloads page with the two sections and install steps.
  - `docs/signing.md`.
- **Accept (offline):**
  - T-Assistance unit tests of the package script's pure parts:
    - the generated `.wxs` has the install folder, `MODE` and `CONFIGFILE` properties, and no service component in
      attended mode;
    - the macOS `Info.plist` has `CFBundleIdentifier com.tassist.agent` and `LSUIElement`;
    - `postinstall` refuses a world-writable `enrol.json`;
    - SHA-256 is computed and written into the release manifest;
    - `--signing none` writes `signing:"none"`.
  - Talio `tests/tassist-release.mjs`: an unsigned agent row and a desktop row are both listed with their badges; the
    `enrol.json` path never appears in any release row.
  - `tests/tassist-pages.mjs`: Downloads shows the "Agent (for staff computers)" and "Technician app" sections with
    Windows and macOS rows, the SHA-256, and "Unsigned".
- **[HW]** The MSI installs and uninstalls on Windows 11; the pkg installs on macOS 14/15; the Gatekeeper and SmartScreen
  texts in the guide match reality.

### M10. Technician desktop app (Tauri 2 shell)

- **Scope:**
  - `apps/tech-desktop` (D14): a main window loading `https://<talio>/?app=tassist`, new windows for sessions, navigation
    lock, external links to the system browser, no IPC for remote content, the update check against `latest.json`
    (Ed25519, Tauri updater) with a prompt, and a "macOS 13.3 or newer" guard.
  - `scripts/package-desktop.mjs`.
  - In Talio: `app-mode.ts` (a chrome-less IT Support module; Home and every page are already finished at the web
    checkpoint), and the PWA manifest.
- **Accept (offline):**
  - `cargo test -p tech-desktop`:
    - the navigation filter allows only the configured Talio origin, its Supabase origin and `blob:`;
    - an external `https://` link is handed to the opener;
    - the capability file grants nothing to remote URLs (parse `capabilities/*.json` and assert an empty permission set
      for `remote`);
    - the update check accepts a manifest signed by the test key and refuses a tampered one and an older version.
  - Talio `tests/tassist-app.mjs` (Playwright, fake backend):
    - `?app=tassist` hides Talio's sidebar and Hub and shows the IT Support rail;
    - Home shows Start…, Session key, both splits, the queue columns and the computer columns in the D6 order, and the
      status bar text;
    - opening a session calls `window.open` with a same-origin URL;
    - the PWA manifest is valid JSON with `display: "standalone"`.
- **[HW]** Install the unsigned MSI/NSIS on Windows 10 and 11 (WebView2 present or installed by the bootstrapper) and the
  `.dmg` on macOS 13.3+. Sign in with two-step. Open a live session window. Verify WebRTC, `generateCertificate` (ECDSA)
  and the SAS flow in **WKWebView**. Run an update from x.y.z to x.y.z+1.

### M2. Windows Job Object (v1 N3) and the `ta-helper` skeleton

- **Scope:**
  - The Cargo member `agents/helper`, with `main` and the `proto` framing, and `job` (Windows).
  - The agent's `shell.ts` on win32 spawns `ta-helper job -- <cmd.exe|powershell.exe> <args>`, with a self-check at
    start (`ta-helper job --selftest` returns `ok job` after creating and closing a job).
  - The helper path comes from the config.
  - The consent text lists the remaining escapes.
  - CI builds the helper for `x86_64-pc-windows-gnu` (cross) and runs `cargo test` on Linux.
- **Accept (offline):**
  - `cargo test -p ta-helper`: the argument passthrough is exact (no re-quoting of `cmd.exe /d /s /c` verbatim arguments,
    tested on the pure function that builds the Windows command line).
  - `cargo check --target x86_64-pc-windows-gnu -p ta-helper` passes.
  - vitest:
    - with `platform: "win32"` and a fake spawn, the agent spawns the helper with exactly
      `["job", "--", "<SystemRoot>\\System32\\cmd.exe", "/d", "/s", "/c", "chcp 65001>nul & <command>"]` and
      `windowsVerbatimArguments: true`;
    - a failed self-check removes `shell` from `hello.shells` and from the effective caps, and `shell.exec` answers
      `helper_unavailable`;
    - cancel, revoke and end kill the helper process (fake records the signal);
    - posix behaviour is unchanged (existing shell tests green).
- **[HW]** Windows 11: `start /b ping -t 127.0.0.1` and `cmd /c start "" notepad` are gone after cancel, revoke, end, and
  after killing the agent. The exit codes are kept. PowerShell's UTF-8 output is intact.

### M1. Screen view and remote control

- **Scope:**
  - `ta-helper desk` for Windows (DXGI, MF H.264, WIC JPEG, `SendInput`, the banner window, displays) and macOS
    (ScreenCaptureKit, VideoToolbox, ImageIO JPEG, `CGEventPost`, the banner `NSPanel`, the permission checks and
    requests).
  - The agent: `helper.ts`, `ops/screen.ts`, `ops/input.ts`, the policy with `view` and `control`, the consent texts, and
    the banner rules (items 29–31).
  - Protocol: `screen.ts`, the new ctl variants, `InputEventSchema`, `capsForProtocol`.
  - rtc-client: the `screen` and `input` channels and `screen-decoder.ts`.
  - The standalone session-service: the new op types and capability clipping.
  - Talio: re-vendor; `OP_TABLE` rows; the ceiling with `control`; the Screen tab (TAScreen); the consent chips; the audit
    events.
- **Accept (offline):**
  1. Protocol unit tests:
     - `encode`/`decodeScreenChunk` round-trip; refusal of a bad magic, an oversize frame, and width 0 or above 8192;
     - `InputEventSchema` refuses unknown key codes, coordinates outside 0..65535, `text` with control characters, and
       `touch`;
     - `capsForProtocol([…all], 2)` equals the V2 list;
     - the protocol 2 `CapabilityListSchema` (kept in a test fixture copy of the old schema) parses every snapshot the
       server sends to a v2 agent.
  2. Agent e2e with the **fake helper** (`test/helpers/fake-helper.mjs` emits a 64×64 test pattern: a recorded H.264
     clip fixture `test/fixtures/pattern.h264` and JPEG frames; it records input events). Technician side `AgentClient`
     over node-datachannel:
     - (a) no `screen.start` is accepted before SAS → `sas_required`;
     - (b) after consent for `view` + SAS, `screen.start` → `screen.started` and ≥ 10 chunks are reassembled into frames
       whose bytes equal the fixture;
     - (c) without `control` consent, input events are dropped and the fake records 0;
     - (d) with `control`, 300 mouse moves in 1 s → the fake records ≤ 250 + burst, in order;
     - (e) the fake withholds `banner.shown` → no frame is sent and `screen.stopped {reason: "helper"}` after 3 s;
     - (f) the fake emits `banner.button stop` → `view` and `control` are revoked locally before the next server message
       (assert the order in the local log), and the console gets `caps` without `view`;
     - (g) the fake sends malformed JSON 4 times → it is restarted 3 times, then `screen.stopped {reason: "helper"}`;
     - (h) channel `bufferedAmount` above the high water → the agent sends `capture.rate` and `capture.keyframe`;
     - (i) audit has `screen_view_authorized` before the first frame and `screen_view_finished` with frames > 0;
       `control_*` has no positions or keys.
  3. `cargo test -p ta-helper`: the frame encoder, banner state machine and input mapping tables (code → Windows VK and
     macOS keycode) cover every `INPUT_KEY_CODES` entry.
  4. Talio `tests/tassist-live.mjs` (fake endpoint in page): it streams the JPEG fixture frames on a real `screen` data
     channel → the canvas shows 64×64 content; with the H.264 fixture and WebCodecs present the canvas renders (skip with
     a reason if `VideoDecoder` is unsupported). The Control toggle sends a consent request; before the fake grants it,
     no `input` channel is opened. The audit list shows the screen events.
  5. T-Assistance `e2e/specs/agent-screen.spec.ts` (local Chrome, real agent + fake helper): console Screen tab shows the
     pattern; clicking sends a normalised `mouse_button` that the fake records.
- **[HW]** Real capture and encoding on Windows 11 (Intel, AMD, NVIDIA or a VM without H.264 → JPEG fallback) and macOS
  14/15 (Apple Silicon and Intel):
  - frame rate, latency and multi-monitor;
  - keyboard layouts (US, Thai, Lao, French);
  - UIPI and secure desktop behaviour;
  - the TCC prompts for Screen Recording and Accessibility attributed to "T-Assistance Agent" (not Terminal);
  - the banner stays visible and is excluded from capture;
  - macOS 15's periodic re-confirmation prompt.

### M3. Computers, groups, queues and Jump (Home)

- **Scope:**
  - Migration tables `asset_group`, `asset`, `group_grant`, `queue_item`, `user_pref`, `device_mail`.
  - `core/assets.ts`, `core/queues.ts`.
  - The actions `assets.*` (list, get, update, pin, approve, disable, enable, remove), `groups.*`, `grants.*`,
    `queues.*`, and `assets.jump` (server side, returning the session; the device side comes in M4).
  - Remove the `soonTop` "Coming in v2" entries from `system.ts` and `Suite.tsx`'s module rendering; add the menu pages
    Home, Computers and groups, and Downloads (checklist 51).
  - The Home page fully wired (D6): trees, tables, search, filters, saved filters, Export (browser-side), Properties
    dialog, status bar counts.
  - For tests, MemStore seeds of assets (no enrolment yet).
- **Accept (offline):**
  - `tests/tassist-core.mjs`:
    - grants: a technician sees only granted groups; `jump` without the grant → 403 and an `access_denied` row in the
      caller's own company (N1 rule);
    - `right/unattended` missing → 403;
    - a pending or disabled asset → 409;
    - a reason is required when the policy says so;
    - outside hours → `outside_hours` (fake clock);
    - two-step missing → `mfa_required`;
    - Jump writes exactly one `device_mail` row and the audit `asset_jump_requested` first;
    - queue: accept by a team member creates an attended session with `assetId`; a second accept → 409; transfer to a
      user moves it to their Personal; decline notifies the device (a mail row); expiry after 8 h (fake clock);
    - cross-company: no asset, group or queue item of company 2 is visible to company 1 (every action).
  - `tests/tassist-pg.mjs` (when `TASSIST_PG_URL` is set): RLS and the new checks.
  - `tests/tassist-pages.mjs`:
    - Home renders both splits with seeded data; the status bar reads "3 computers. 2 online. 1 offline. 0 standby.";
    - selecting an offline computer disables Jump with the reason;
    - the queue "All queues are empty." empty state;
    - search filters both tables; Save stores a filter and it reappears after reload;
    - the split position persists.
- **[HW]** none.

### M4. Unattended access (with M8b: service and LaunchDaemon)

- **Scope:**
  - Server: `ta.enrolment`; the actions `installers.*`, `device.*`, the doorbell trigger, the device proof and counter
    window; 4.3 items 3–5; 4.5; the janitor additions.
  - Agent: service mode (`service/device.ts`, `unattended.ts`, `runas.ts`, `realtime.ts`), the local cap, presence,
    5.4 rules, `deviceSig`, `elevated`.
  - Helper: `svc` (Windows), `runas-user`, `devkey`, the consent and SAS dialog, the tray "Get help", and presence.
  - **M8b:** the MSI service component and properties `MODE=unattended ENROLFILE=`; the pkg LaunchDaemon and LaunchAgent;
    `docs/deploy-gpo.md` and `docs/deploy-mdm.md` (with a sample PPPC profile for Accessibility).
  - Console: device-key verification and the pin store; the "Unattended · company computer" chip.
  - Admin: the installer wizard, pending approvals, and the policy editor.
- **Accept (offline):**
  - `tests/tassist-core.mjs` / `tassist-http.mjs`:
    - enrol with a valid token → pending, with a single `device_enrolled`;
    - with an expired, revoked or other-tenant token, or an unlicensed company → the same 404, counted;
    - an 11th failure from one IP → 429;
    - a pending device's `device.poll` returns no jump;
    - approve → `device.state` gives the doorbell;
    - the device proof with a wrong key, a replayed counter or a changed body → 401 and `device_proof_failed`;
    - remove → the next device call 401s and live sessions end;
    - the enrolment `expires_at` above 7 days is refused (Pg check);
    - `installers.create` with policy caps above the group ceiling → clipped.
  - The agent (vitest, MemStore-backed in-process `handle()` on `node:http`, as `tests/tassist-agent.mjs` does today, plus
    a fake Realtime server speaking the Phoenix frames):
    - service start → enrol → pending → (approve via the store) → subscribes to `ta:d:<doorbell>`;
    - a bell → poll → jump;
    - policy `nobody` with fake presence `nobody` → `session-refuse nobody_present` and the audit
      `unattended_session_refused`;
    - `notify` + present → session starts, the fake helper gets `banner.show` before any op, and `ended_by_person` when
      the fake presses End;
    - `ask` + no answer in 60 s (fake timers) → refused;
    - `ask` + a grant → the typed code is also required;
    - `localCap` lacking `shell` while the server policy allows it → `shell` is never effective (the op is refused
      locally, `not_granted`);
    - a technician without senior under `senior` + nobody → refused;
    - `deviceSig` verifies with `verifyDeviceCommit`; a console with a different pinned key refuses and sends no
      `device_verified`;
    - after `device_verified`, sysinfo works without a typed code; without it → `sas_required`;
    - person signs in during a session under `ask` → view paused, shell continues;
    - `elevated: true` without the capability → refused; with it, a `runas` fake records `system`; otherwise `user`.
  - `tests/tassist-pages.mjs`: the wizard renders the TAAdmin fields; "Make installer" downloads `enrol.json`
    (`window.__saves`) containing the token and tenant and no other secret; the token is not shown again on reload;
    pending approvals bulk-approve 3 computers.
  - T-Assistance: package script unit tests for the unattended `.wxs` (ServiceInstall `TAssistAgent`, LocalSystem,
    delayed auto start, failure actions) and the LaunchDaemon and LaunchAgent plists (owner root:wheel 0644, `RunAtLoad`,
    `KeepAlive`, `LimitLoadToSessionType Aqua` for the agent).
- **[HW]**
  - MSI by GPO to a domain-joined Windows 11 PC; pkg by MDM to a macOS 15 Mac.
  - Enrol and approve; Jump with a user present (`ask` and `notify`), the PC locked, nobody signed in, and at the Windows
    sign-in screen (Ctrl+Alt+Del via SendSAS with the GPO set).
  - Run as user vs elevated (`whoami`).
  - Reboot persistence; the device key survives an agent update.
  - Removing the computer stops it within one call.
  - The Realtime doorbell latency.
  - macOS: the daemon runs as root, the LaunchAgent in Aqua sessions, and screen only after Screen Recording is granted
    locally once (MDM cannot pre-grant it).

### M5. Two-pane file manager

- **Scope:** `ops/fsmanage.ts` (roots, list with paging, rename, mkdir, trash, deny list), `ta-helper trash`,
  `onExists`, the `elevated` paths, protocol and server rows, the Files tab (TAFiles), and the transfer queue.
- **Accept (offline):**
  - vitest with temp "home" folders:
    - `fs.roots` lists home and known folders;
    - `fs.list` pages 1 200 entries as 3 parts, with `truncated` above 5 000;
    - listing `~/.ssh`, the agent log folder, a symlink pointing into them, `\\host\share` or `\\?\C:\` → one generic
      `unsafe_path`;
    - rename refuses an existing target (no overwrite) and names failing v1 item 40;
    - mkdir refuses existing names;
    - delete calls the fake `trash` and never `fs.rm` (spy); with the trash helper failing → `helper_unavailable` and
      the file still exists;
    - attended delete without employee approval (ScriptedUi says no) → `declined_by_employee`;
    - `onExists: "skip"` with an existing name → `exists` and no bytes written;
    - `keep_both` → `a (1).txt`;
    - each list and change has an authorised audit record before it happens (MemoryAuditLog order).
  - Talio `tests/tassist-live.mjs`: both panes render; the delete dialog names the file; a 300 kB upload and a download
    show "Done · hash matches"; "Waiting for <name> to approve" for a pull.
- **[HW]** The Recycle Bin and Trash really receive the item; known folders under OneDrive redirection; non-ASCII (Thai,
  Lao) file names.

### M6. Full system information tabs

- **Scope:** `ops/sysinfo-sections.ts` (Windows CIM scripts, macOS `system_profiler`/`ps`/`launchctl`/`log`), paging,
  limits, `sysinfo.section`, and the System info tabs (TASysinfo) with Export.
- **Accept (offline):**
  - vitest:
    - each section parser is tested against **recorded fixture outputs** (`test/fixtures/sysinfo/win/*.json`,
      `mac/*.json`, made once on real machines with personal data replaced) → schema-valid rows;
    - processes rows have no `commandLine` key;
    - event messages are capped at 300 and sanitised (a fixture with ANSI and bidi characters);
    - a collector that hangs is killed at 30 s (fake timers) with a warning, not a crash;
    - on Linux CI the `overview` section works from `os` (as v1);
    - 6 000 programs → 5 000 rows + `truncated` warning, in 10 parts;
    - two calls within 2 s → `rate_limited`.
  - Talio: all nine tabs render fixture data; Export produces CSV with a header row (`window.__saves`); nothing is sent
    to the fake backend except `op_authorize` summaries (spy on `__TA_BACKEND.call`).
- **[HW]** The collectors run as a standard user and as SYSTEM on Windows 11 and Server 2022/2025, and as a user and as
  root on macOS 14/15, within 30 s.

### M7. Registry viewer and editor (Windows)

- **Scope:**
  - `ta-helper reg` (list, search, set, delete, create, export, import, backup) with pure `.reg` parse and write
    functions.
  - `ops/registry.ts` (deny list, redaction, approval, rate limits).
  - The protocol rows; the server `registry.*` op rows and `right/registry_write`; the Registry tab (TARegistry).
- **Accept (offline):**
  - `cargo test -p ta-helper`:
    - the `.reg` parser round-trips every type (incl. `hex(2)`, `hex(7)`, `hex(b)`, deletion lines `-` and `"name"=-`,
      UTF-16 files with a BOM);
    - it refuses files above 1 MiB or above 2 000 changes;
    - the deny list blocks `HKLM\SYSTEM\CurrentControlSet\Services\TAssistAgent\…` in any case or with `/` separators.
  - vitest with a **fake registry** behind the helper protocol:
    - read is authorised as `sysinfo`;
    - write without `registry_write` → `not_granted`;
    - with it, attended without approval → `declined_by_employee`;
    - with approval → a backup is written first (the fake records the order: export, then set), and the audit has
      `oldShown`/`newShown`;
    - a value named `DefaultPassword` → `[REDACTED]` with hashes present;
    - an import of 3 changes shows one approval with a 3-line preview;
    - HKLM write in attended mode → refused with the clear "needs administrator rights" error, without calling the
      helper;
    - macOS hides the tab (`features` lacks `registry`).
  - Talio: the TARegistry layout with fixture data; editing controls are disabled with the right's reason text when
    `registry_write` is missing; `right/registry_write` defaults to "No access" for Admin on the role page.
- **[HW]** Reads and writes in HKCU as the user; HKLM in an elevated unattended session; export and import round trip in
  `regedit`; the backups exist.

### M9. Admin portal completion

- **Scope:**
  - Computers and groups: groups, grants, policy editor and removal, completed and polished.
  - People and roles with the rights columns.
  - `audit.export` + Audit page Export (CSV and JSONL with `seq`, `prevHash`, `hash`).
  - `seal.list`, `seal.test`; the Settings seal section and "Estimated calls this month" (section 9).
  - The budget test (item 48).
  - The README "v2" section; checklist answers in the PR.
- **Accept (offline):**
  - `tests/tassist-core.mjs`:
    - export pages of 1 000 across 2 500 records chain-verify in the browser helper (`verifyExport` recomputes hashes);
    - export is audited once per start;
    - a non-auditor gets 403;
    - `seal.test` twice within an hour → 429;
    - `grants.save` writes `grants_changed` with before and after;
    - a policy change mails a `policy` message to every active computer in the group (device mail rows).
  - `tests/tassist-pages.mjs`: the rights columns; the export download (`window.__saves`) has a header and as many rows as
    records; the seals list shows the anchor hash and mailed count.
  - The budget unit test computes ≤ 450 k for the reference load.
  - `tests/tassist-boundary.mjs` and every earlier test are green.
- **[HW]** The daily seal e-mail arrives at a real mailbox through `esign.queue_at` on staging (go-live item).

---

## 11. Manual tests on real hardware (release gate per platform)

Run against a staging Talio project with the real migration applied. Record results in `docs/design/v2-hw-results.md`.

**Windows 10 22H2 and Windows 11 24H2 (one Intel, one AMD or NVIDIA, one VM without an H.264 encoder):**
1. MSI attended install/uninstall, unsigned (SmartScreen path) and company-signed (GPO-trusted certificate: no warning,
   AppLocker publisher rule works).
2. Job Object (M2 tests); `whoami` in attended = the user; the agent refuses to start elevated (attended).
3. Screen: H.264 and the JPEG fallback; 1 and 2 monitors, 100 % and 150 % scaling; latency under 300 ms on a LAN; UAC
   secure desktop black in attended with the console message; in unattended visible and controllable; Ctrl+Alt+Del via
   SendSAS with the GPO set.
4. Input: US, Thai, Lao and French layouts; AltGr; IME text; UIPI into an elevated window (attended: blocked, message).
5. The banner: always on top, excluded from capture, Stop revokes within 1 s, killing the helper stops capture.
6. Unattended: GPO deployment, enrol, approve, Jump in each presence state, `ask` 60 s timeout, `notify` End, elevated
   shell `whoami` = `nt authority\system`, reboot, removal.
7. Files: Recycle Bin, OneDrive-redirected Documents, UNC refusal, Thai names.
8. Registry (M7 [HW]).
9. Sysinfo as user and as SYSTEM (M6 [HW]); Windows Server 2022/2025.
10. Technician app (Tauri, WebView2): install, sign-in with two-step, session windows, update.
11. STUN only: two different home networks (direct works); a network with UDP blocked (clear failure message, no hang).

**macOS 13.3, 14 and 15 (Apple Silicon and Intel):**
1. The pkg unsigned (quarantine path) and company-signed via MDM (no quarantine; PPPC pre-grants Accessibility).
2. Attended: the agent app (not Terminal) owns the Screen Recording and Accessibility prompts; the "reopen the app" flow;
   TCC grants survive an update with the company signature and are lost with ad-hoc (documented).
3. Screen: ScreenCaptureKit; Retina scaling; multi-display; VideoToolbox H.264; the banner panel excluded from capture.
4. Input: key mapping incl. Cmd, Option and the Thai layout; Accessibility missing → message.
5. Unattended: LaunchDaemon as root, LaunchAgent per user; nobody signed in (sysinfo, shell and files work; screen
   unavailable at the login window); macOS 15's periodic screen recording re-confirmation (document what the person
   sees).
6. Files: Trash; Sysinfo collectors within 30 s.
7. Technician app (WKWebView): WebRTC, `generateCertificate` ECDSA, data channels, WebCodecs H.264, the SAS flow,
   updates; refuses below 13.3.

**Browsers for the in-Talio console:** Chrome, Edge, Safari 17+, and Firefox 130+ (WebCodecs H.264 decoding; JPEG fallback
when it is missing).

---

## 12. Out of scope for v2 (listed so nobody builds them by accident)

These items moved **into scope** in section 14 (M11–M17): the credential vault, session recording, drawing on the screen,
remote restart (unattended), clipboard sync (text), PTY shells and tabs, saved scripts, killing processes and controlling
services, the session-end lock or sign-out, team chat, notes, canned messages, and the satisfaction survey.

Still out of scope:
- File drag and drop into the remote screen, audio, and clipboard formats other than plain text.
- Push URL and nudge.
- Second-person approval for sensitive groups; maintenance windows beyond the weekly hours.
- RDP or terminal-server sessions (console session only); the macOS login window screen.
- Linux agents for unattended mode; mobile agents.
- A desktop technician console other than the M10 shell; a global team chat outside sessions.
- Apple Developer ID notarisation, EV or OV Windows certificates, managed TURN, and paid storage (all paid; the design
  works without them).

## 13. Owner decisions needed (each with a proposed default)

| # | Question | Proposed default |
| --- | --- | --- |
| Q1 | Unattended sessions have no person to type the security code. Accept the device-key check plus a pin in each technician's app or browser (D4) as the protection, knowing that someone who controls the Talio database **and** reaches a technician before that technician's first connection to a computer could still intercept? | **Accept.** Under "Ask the person first" the typed code is still required too. |
| Q2 | Remote **control** lets a technician do anything the employee can, including typing commands. Should it need the existing "Commands, files and system information" right, or a separate new right? | **The existing Commands right**, so O1 cannot be bypassed through the keyboard. View alone stays with the Sessions right. |
| Q3 | Offer "Run as administrator" (SYSTEM or root) in unattended sessions? It is needed for HKLM registry changes, installing drivers and fixing services. | **Build it behind a new right that is off for everyone** (like O1), plus the group policy and two-step. Never in attended sessions. |
| Q4 | The Supabase Free plan caps live Realtime connections at 200 and function calls at 500 k a month. Accept that about 150 "always ready" company computers is the limit before an upgrade (more can run as "standby", which connects within 30 minutes)? | **Accept**; the Settings page shows the monthly estimate. |
| Q5 | On macOS 15, Apple asks the signed-in person to re-confirm screen recording periodically for remote-support tools without a paid Apple entitlement. Accept this for unattended Macs? | **Accept**, and document it; everything else (shell, files, system info) works without it. |
| Q6 | (Moot: the owner decided the invitation uses Talio download URLs only; see D16 update.) | — |
| Q7 | Recordings (M15): how long to keep them, and how much space? The Free plan has 1 GB of storage in all, and the downloads use about 300 MB. | **30 days, and 600 MB for the whole project, shared between companies** (about 4 hours of recording at 1280 px and 5 frames a second; a company quota can be set lower), with the oldest deleted first. Recordings are **not** kept for the audit's 3 years; the audit log keeps the facts. |
| Q8 | A recording made in the technician's console (owner's choice) cannot be enforced against a technician who modifies their own console. Accept, with the server flagging sessions where a required recording never started? | **Accept** and flag (`recording_missing`). Under "required", the session stops authorising operations after 60 s without a recording. Recording in the agent is the stronger option for later. |
| Q9 | If every auditor loses the recording private key file, the recordings can never be played. Accept? | **Accept.** At least two auditors register keys, and the page warns while only one exists. |
| Q10 | Where may the credential vault type a password (M16)? | **Only into the Windows sign-in and UAC credential prompts on the secure desktop** (and the macOS login window when it is supported), where the technician's tools cannot run. Never into ordinary windows, where a technician with shell or control could read it. |
| Q11 | Interactive shells (M14) are audited line by line from the typed keys (redacted). A password typed at a prompt is hidden on Mac when the terminal turns echo off, but Windows cannot tell, so it may reach the audit as typed. Accept? | **Accept** with a warning in the shell tab ("Do not type passwords here; use the vault or the employee"), and `redactCommand` on every line. The one-command shell stays the default tab. |
| Q12 | Saved scripts (M14) are stored on the server in full text. This is an exception to "the server never sees command text": the script library is company material, not session content. Accept? | **Accept.** Editing needs the new right `right/scripts`; each run is audited with the script id, version and SHA-256. |
| Q13 | Satisfaction survey comments (M17) are the employee's own words, stored on the server. How long? | **1 year**, then deleted; the star ratings are kept for reports. |

---

## 14. Reference-console parity (owner decision: follow the reference console fully): M11–M17

All of this comes **after** the "Web module complete" checkpoint (order: section 10.0, steps 15–21). Nothing is paid. The
invariants stand:
- the server never sees screen pixels, keystrokes, command text typed in a session, command output, or file bytes (the
  only exception is the saved-script library, Q12);
- every action is authorised before it runs and audited;
- the employee's consent or the device's local cap is the last word;
- the banner is never hidden.

### 14.1 New capabilities and rights

| Capability (protocol 3.1) | What | Talio right (default **none** for every account type, O1 rule) | Attended consent | Unattended |
| --- | --- | --- | --- | --- |
| `system_manage` | Kill a process; start, stop or restart a service | `right/system_manage` (needs `right/commands`) | consent box + **employee confirms each action** | policy caps; services need `elevated` |
| `clipboard_in` | Technician's clipboard text to the PC | `right/commands` (typing text is already in `control`) | separate box | policy caps |
| `clipboard_out` | The PC's clipboard text to the technician | `right/commands` (data off the PC, like `files_pull`) | separate box | policy caps |
| `power` | Reboot and reconnect | `right/elevate` + group policy `allowReboot` | never (unattended only) | policy, and nobody present or `notify` |
| — (annotations) | Draw on an overlay on the employee's screen | none: part of `view` | text added to the `view` box: "…and draw on your screen to point at things" | with `view` |
| — (PTY tabs) | Interactive shells | `right/commands` (it is `shell`) | the `shell` box, plus the line audit warning | with `shell` |
| — (end action) | Lock or sign out at the end | none: the group policy + the owner's per-session choice | sign-out asks the employee at the end (30 s, default **Cancel**) | policy |
| — (scripts) | Saved scripts library | `right/scripts` to edit; running one is `shell` | — | — |
| — (recording) | Encrypted recording | group policy `recording`: `off` / `optional` / `required`; auditors play | the consent prompt says "This session will be recorded"; declining refuses `view` | banner "Recorded" |
| — (vault) | Credential vault | `right/vault_manage` (edit), `right/vault_use` (inject), both + two-step | never in attended sessions | secure desktop only (Q10) |

`MFA_GATED` gains `system_manage`, `clipboard_out`, `power`. `SAS_GATED` gains all four new capabilities, and
`V2_CAPABILITIES` is unchanged, so `capsForProtocol` clips them for old endpoints. `CapabilityListSchema` goes to
`.max(14)`. `OP_CAPABILITY` gains the rows:

| op | capability | extra |
| --- | --- | --- |
| `proc.kill` | `system_manage` | |
| `svc.control` | `system_manage` | `elevated` for services outside the user's own (all of them on Windows; system ones on macOS) |
| `clipboard.in` | `clipboard_in` | |
| `clipboard.out` | `clipboard_out` | |
| `power.reboot` | `power` | requires `elevated` |
| `pty.open` | `shell` | one authorisation per tab |
| `pty.line` | `shell` | one authorisation per entered line (14.5) |
| `script.run` | `shell` | summary carries `scriptId`, `version`, `sha256` |
| `annotate.start` | `view` | |
| `session.end_action` | `view` (any live grant) | detail `lock` / `signout` |
| `vault.inject` | `elevated` | 14.8 |

### 14.2 M11: process and service actions

- **Requests:**
  - `proc.kill {id, pid, name, startTime}`: the agent re-reads the process and refuses with `conflict` if the name or
    start time changed (PID reuse);
  - `svc.control {id, name, action: "start" | "stop" | "restart"}`.

  The results are `proc.done` and `svc.done`.
- **Refused in every case**, matched on the resolved image path, not the name only:
  - the agent's own processes and service (`TAssistAgent`, `ta-helper`, `node` under the install folder);
  - on Windows: `System`, `smss`, `csrss`, `wininit`, `winlogon`, `services`, `lsass`, `svchost` hosting `RpcSs` or
    `DcomLaunch`, and `MsMpEng`;
  - on macOS: `launchd`, `kernel_task`, `WindowServer`, `loginwindow`, and services under `com.apple.` (read-only);
  - services `EventLog`, `RpcSs`, `Winmgmt`, and the Windows Defender and firewall services.
- **As user**, only the user's own processes can be killed. Services need `elevated`. On Windows they are controlled
  through `ta-helper svc-control` (the SCM API, no `sc.exe` string building); on macOS through
  `launchctl kickstart -k system/<label>` or `launchctl bootout` (root), with the label checked against `launchctl list`.
- **Audit:** `process_kill_*` (pid, name, image path, user) and `service_control_*` (name, action, previous state,
  new state).
- **Accept (offline):**
  - vitest with a fake process table: PID reuse → `conflict`; a deny-listed image under a different name → refused;
    attended without employee confirmation → `declined_by_employee`; as user, another user's process → `forbidden`;
    a service without `elevated` → `not_authorized_by_server`; the audit order is authorised before the action.
  - Talio: buttons in the Processes and Services tabs (TASysinfo) are hidden without the right, confirm dialogs name the
    target, and `right/system_manage` defaults to "No access".
- **[HW]** Kill notepad as user; restart the spooler elevated; deny-list checks on Windows 11 and macOS 15.

### 14.3 M12: auto-start connections

- `ta.user_pref.autostart` holds up to **10** `{assetId, requested caps}` per technician and company. It is managed from
  the computer tree's "Auto-start connections (n/10)" node (reference layout).
- When the console (web or app) starts, for each entry it calls `assets.jump` with reason `"auto-start"`, two seconds
  apart. Each is a normal Jump: grant, right, two-step, hours and policy, each audited (`asset_jump_requested` with
  `autostart: true`).
- An entry is **skipped**, with a note in the tree, when:
  - the group requires a reason;
  - the computer is offline or on standby;
  - the technician lacks the rights.
- **Defaults:** `view` + `chat` only; more capabilities must be chosen per entry. Auto-start sessions use the idle
  timeout (60 min) like any other, so a forgotten console does not hold sessions open.
- **Budget:** each live session costs about 1 000 calls an hour (section 9). The Settings page shows the effect, and
  the per-company cap is 10 auto-started sessions live at once.
- **Accept (offline):** `tests/tassist-core.mjs`: an 11th entry → 409; a skipped entry for `requireReason`; Jumps are
  spaced and audited with `autostart`. `tests/tassist-pages.mjs`: the tree node shows "(3/10)", and starting the page
  with the fake backend opens three session windows (`window.open` spy).

### 14.4 M13: session-end action (lock or sign out)

- **Setting:** group policy `endAction: "none" | "lock" | "signout"` (default `none`) and `ownerMayChange: boolean`.
  The session owner may pick a stricter or equal action in the session menu ("When the session ends"): none, then lock,
  then sign out.
- **The agent stores the action when it is set** (ctl `session.end_action {action}`, authorised op
  `session.end_action`). It performs it locally when the session ends **for any reason**: owner, employee, timeout, or
  signaling loss. The server cannot cancel it by going silent.
- **Sign-out with a person present** (attended, or unattended `ask` / `notify`): a dialog "IT will sign you out to finish.
  Save your work." with OK and Cancel. After 30 s the default is **Cancel**, so unsaved work is never lost without
  consent. Lock needs no prompt.
- **How:**
  - Windows: lock through `LockWorkStation` (helper in the user session); sign-out through `WTSLogoffSession` (SYSTEM)
    or `ExitWindowsEx(EWX_LOGOFF)` as the user.
  - macOS: sign-out through `launchctl bootout gui/<uid>` (root). Lock **only where supported without private APIs**
    (start the screen saver with "require password immediately" when that is configured). Otherwise lock is shown as
    "not available on this Mac" (**[HW]**).
- **Audit:** `session_end_action_set`, `session_end_action_done` (action, outcome: `done` / `cancelled_by_person` /
  `failed`).
- **Accept (offline):** vitest: the stored action runs on signaling loss (fake timers), and Cancel / timeout under
  sign-out → `cancelled_by_person`. Talio: the menu offers only actions allowed by the policy.

### 14.5 M14: session extras

**Clipboard (text only).**
- ctl `clipboard.in {id, text}` (≤ 32 768 characters after NFC; the agent sets the clipboard through the helper) and
  `clipboard.out.request {id}` → `clipboard.out {id, text}`.
- Optional auto-sync per direction: the console watches `navigator.clipboard` only while the session window has focus;
  the agent polls the PC clipboard sequence number every second and sends only changes.
- Each transfer is authorised (`clipboard.in` / `clipboard.out`), rate-limited to 30 a minute, and audited with
  **length and SHA-256 only**.
- The employee's banner shows "Clipboard shared". Revoking either direction stops auto-sync at once.

**Annotations.**
- The console draws on its own canvas and sends strokes on ctl `annotate {id, strokes: [{color, width, points[≤ 256]}]}`
  (normalised 0..65535 coordinates, ≤ 20 a second).
- The helper draws them on a click-through, top-most, **capture-excluded** overlay, which fades after 5 s;
  `annotate.clear` removes them.
- Only `annotate.start` and `annotate.stop` are audited.

**Reboot and reconnect (unattended).**
- `power.reboot {id, reason}` needs `power` + `elevated`. With a person present under `notify`, the banner counts down
  60 s with **Cancel**; under `ask` the person must allow it.
- The server stores a **reconnect intent** (`ta.reconnect`: asset, technician, caps, until = now + 15 min). When the
  device's next heartbeat arrives, the console Jumps again automatically. That is a new session, re-checked and audited
  (`asset_jump_requested` with `reconnect: true`).

**Interactive shell tabs (PTY).**
- `ta-helper pty` uses ConPTY on Windows (inside a Job Object) and `forkpty` on macOS (a process group). Each tab is a
  binary channel `pty:<id>` with input up and output down. Ctl `pty.open {id, shell, cols, rows}`, `pty.resize`,
  `pty.close`. At most 4 tabs per participant and 6 per agent.
- **Audit per line:**
  1. The agent buffers input bytes until Enter.
  2. It builds a "typed line" (printable characters, backspace applied, escape sequences dropped).
  3. It sends `op_authorize pty.line` with `redactCommand(line)`, the SHA-256 of the raw bytes and the length, **then**
     forwards the Enter.
  4. A refusal discards the line (Ctrl+U is sent to the PTY).
- On macOS the agent checks `tcgetattr` on the PTY: input typed while echo is off is audited as `[hidden input]`. On
  Windows that is impossible (Q11).
- Output is never logged. The one-command shell (v1) stays the default tab. The PTY tab needs a click: "Open an
  interactive shell".

**Saved scripts.**
- `ta.script(company, id, name, shell, body ≤ 8 KiB, version, updated_by, updated_at)`, edited by `right/scripts`
  (audited `script_saved` with SHA-256 and the version diff size).
- Running a script sends the body to the agent over `ctl` (`shell.exec` with `scriptId` and `version`). The agent's
  `op_authorize` summary carries `scriptId`, `version` and `sha256`, and the server checks that the SHA-256 equals
  the stored version (so a modified copy is refused).

**Accept (offline):**
- vitest:
  - clipboard: the length and hash in the audit, never the text (search the audit store); the rate limit;
  - annotations: stroke schema bounds;
  - PTY with a fake helper: a line is authorised before the Enter reaches the PTY, a refused line sends Ctrl+U, an
    echo-off line is audited as `[hidden input]` (posix fake), and 5 tabs → `busy`;
  - reboot: no `elevated` → refused; reconnect intent → exactly one new Jump after the heartbeat;
  - scripts: a SHA mismatch → `not_authorized_by_server`.
- Talio: shell tabs with "+ New shell" (the TASession board); the saved scripts picker; clipboard buttons and auto-sync
  toggles appear only with consent.
- **[HW]** ConPTY and forkpty with vim, PowerShell and zsh; clipboard with Thai text; overlay capture exclusion; reboot
  of a domain PC and its automatic reconnection.

### 14.6 M15: session recording (in the technician's console, encrypted for auditors)

- **Recording keys:**
  - Each auditor who wants to play recordings creates a **recording key pair** in their browser: ECDH P-256 through
    WebCrypto.
  - The private key is exported only as a **password-protected file** (PBKDF2-SHA-256, 600 000 iterations, then
    AES-256-GCM) that the auditor downloads and keeps. It is never uploaded.
  - The public key is stored in `ta.recording_key(company, id, auditor, public_jwk, created_at, revoked_at)` and is
    shown with its thumbprint.
  - At least two keys are recommended (Q9).
- **Recording:**
  - The session owner's console (web or app) records the decoded screen canvas with `canvas.captureStream(5)` and
    `MediaRecorder` (WebM VP8, 1280 px wide at most, about 300 kbit/s, which is about 2.3 MB a minute).
  - Chat lines, op names, and start and stop markers go in a JSON side track. No command text, no output, no file
    names beyond what the audit already has.
  - The data is cut into 4 MiB parts. Each part is encrypted with AES-256-GCM under a fresh **recording key** (one per
    recording) with a counter nonce, and the part index and recording id as AAD.
  - The recording key is wrapped for **every active auditor public key** (ECDH with an ephemeral key, HKDF-SHA-256,
    then AES-KW).
- **Upload:**
  - `recordings.upload-url {sessionId, part, size, sha256}` → a Supabase Storage **signed upload URL** for the private
    bucket `tassist-recordings` (no public read; no policy for API roles).
  - The function checks the company quota (Q7), the session, and that the caller is the owner.
  - `ta.recording(company, id, session_id, parts, bytes, sha256s[], wrapped_keys jsonb, started_at, ended_at, state)`.
  - The server stores only ciphertext and never holds a key that opens it.
- **Policy:** group or company `recording: off | optional | required`.
  - **Optional:** the owner ticks "Record".
  - **Required:** the console starts recording before it opens `screen`. The server expects `recording_started` within
    60 s of `screen_view_authorized`, and otherwise flags `recording_missing` and stops authorising further ops (Q8).
  - Under **any** recording, the agent's consent prompt and the banner say **"This session is recorded"**. An employee
    who declines keeps chat but not `view`.
- **Playback:**
  - Auditors only (`audit.recordings`).
  - The auditor picks a recording; the browser fetches signed download URLs (60 s), loads the auditor's key file
    locally (password prompt), unwraps the recording key, decrypts and verifies each part, and plays it in a `<video>`
    from a Blob.
  - Every playback is audited (`recording_played`).
- **Retention:** default 30 days and 600 MB for the project, with optional per-company quotas (Q7). The janitor deletes expired objects through the Storage API
  from a cron-called function and audits `recording_deleted`. Over quota, the oldest are deleted first, and if a single
  live recording would exceed the quota, recording stops with a banner on the console.
- **Accept (offline):**
  - vitest (protocol helper `recording-crypto.ts`, WebCrypto in Node):
    - round-trip with two auditor keys; the wrong password on the key file fails;
    - a flipped ciphertext bit fails authentication;
    - parts reordered across recordings fail (AAD);
    - the key file never contains the private key in clear.
  - `tests/tassist-core.mjs`:
    - upload URLs only for the owner, only within quota;
    - `required` without `recording_started` → ops refused after 60 s (fake clock);
    - playback only for auditors and audited.
  - `tests/tassist-live.mjs`: a fake `MediaRecorder` produces parts; the uploads are ciphertext (no WebM magic bytes
    `1A 45 DF A3` at the start of any uploaded body); the banner text reaches the fake endpoint.
- **[HW]** A 30-minute recording on a real session stays within about 70 MB and plays in Chrome, Edge and Safari.

### 14.7 M17: team chat, technician notes, canned messages, satisfaction survey

- **Team chat (in session, technicians only):**
  - the "Technicians" tab of the chat panel (TAScreen: Everyone / Technicians / Notes);
  - relayed through the session mailbox to the other participants **only**: never to the endpoint, deleted on ack and
    within 2 minutes, **not stored**;
  - `signal.send` gains `team_chat {text ≤ 2000}`;
  - audit `team_chat_message` with the length only.
- **Notes:**
  - `ta.note(company, id, session_id, asset_id, author, text ≤ 4000, created_at)`;
  - visible to the session's technicians, to technicians who can see the computer, and to auditors;
  - kept with the session record (90 days, the integration L4 rule), or 3 years when attached to a computer;
  - audit `note_added` with the length.
- **Canned messages:** `ta.canned(company, id, title, text ≤ 2000, order)`, edited by administrators; inserted into the
  chat box locally (the employee still gets it through the E2E chat).
- **Satisfaction survey:**
  - After an attended session ends, the agent and the web endpoint show 1–5 stars and an optional comment (≤ 500
    characters).
  - It is sent once with `endpoint.survey {stars, comment}`. That is allowed within 10 minutes of the end, with the
    endpoint token kept alive for this one action only.
  - Stored in `ta.survey(company, session_id, stars, comment, at)`. Comments are deleted after 1 year (Q13); the
    stars are kept.
  - Reports go on the admin page (average per technician, per group, per month).
  - Audit `survey_submitted` with the stars only.
- **Accept (offline):**
  - `tests/tassist-core.mjs`:
    - team chat never reaches the endpoint mailbox, and no row remains after ack;
    - a note is visible to an auditor and invisible to a technician of another company;
    - the survey is accepted once, refused after 10 min or twice, and the comment is sanitised.
  - `tests/tassist-pages.mjs`: the three chat tabs; the canned picker; the survey report.
  - Agent vitest: the survey prompt after end (ScriptedUi).

### 14.8 M16: credential vault (last; high risk)

**Goal:** the "Vault accounts" tab and the "Started by / Initiating credentials" column of the reference. A stored
account (typically a local administrator or a domain helpdesk account) is typed by the **agent** into a credential prompt,
so that the **technician never sees the password and the server never sees it either**.

- **Keys:**
  - Each enrolled computer gets a second key, an **ECDH P-256 exchange key** (`devkey-kx`, the same storage as the device
    key; D4). Its public key is in `ta.asset.kx_jwk` and is pinned by the console like the device key.
  - The company also has a **vault custodian key pair** (ECDH P-256), made like the recording keys: the private key is a
    password-protected file held by vault administrators, never uploaded.
- **Storing an entry:**
  - A technician with `right/vault_manage` and two-step types the username and password in the browser. The browser
    encrypts the secret (AES-256-GCM, a fresh key per entry and computer), wrapped:
    - (a) for **each computer** in the entry's scope (a group or a list), with that computer's `kx` public key;
    - (b) for the custodian key.
  - `ta.vault_entry(company, id, name, username_shown, scope, version, created_by, updated_at)` and
    `ta.vault_blob(entry_id, asset_id, version, ciphertext, wrapped_key)`. The server stores only ciphertext.
- **New computers in scope:** a vault administrator opens the vault page, loads the custodian key file (local), and the
  page re-wraps pending entries for the new computers. Until then the entry shows "Not yet available on N computers".
- **Use** (unattended only; `right/vault_use`; two-step; group policy `vaultAllowed`):
  1. The technician picks the entry in the session ("Sign in with …").
  2. `vault.inject` is authorised and audited.
  3. The server mails the ciphertext for **this** computer to the device mailbox.
  4. The agent decrypts locally with its `kx` key.
  5. **Q10:** the helper types it **only** when the active desktop is the secure desktop (Winlogon: the sign-in screen,
     Ctrl+Alt+Del, or a UAC credential prompt) **and** the focused element is a password field (UI Automation
     `IsPassword`). On macOS it is not available in v2 (no login-window session).
  6. Otherwise the agent refuses (`vault_inject_refused`, reason).
  7. The plaintext is zeroed after use; it never touches disk, logs or the data channels.
- **Rotation and deletion:** a new version re-wraps everything. Deleting an entry deletes all blobs. Removing a computer
  deletes its blobs.
- **Audit:** `vault_entry_saved`, `vault_entry_deleted`, `vault_rewrapped`, `vault_used` (entry, asset, session,
  outcome), `vault_inject_refused`.
- **Open risks (the owner should read these before M16 starts):**
  1. **A compromised computer reveals every password scoped to it** (its `kx` key decrypts them). Keep scopes small; one
     entry per group, like LAPS.
  2. **The browser of whoever stores or re-wraps an entry sees the plaintext** (or holds the custodian key). An XSS in
     Talio at that moment would leak it (integration S1: the strict CSP is still only a preview).
  3. **The secure-desktop rule depends on the helper's checks.** A bug that types into a normal window would show the
     password to a technician watching the screen. It needs a dedicated test pass on hardware.
  4. **The server could mail an old ciphertext version** (rollback to a revoked password). The agent refuses a version
     lower than the highest it has seen for that entry.
  5. **Custodian key loss** means entries can no longer be extended to new computers. They must be re-entered.
  6. **Domain accounts typed at a sign-in screen start a real session** as that account on the PC. What the technician
     then does is audited only through the normal session ops.
  7. A vault is a high-value target. If the company already has LAPS or a password manager, using that instead remains
     the safer choice (v1-fixes §8.3).
- **Accept (offline):**
  - vitest:
    - wrap and unwrap round-trip per computer;
    - a computer outside the scope gets no blob;
    - the agent refuses injection when the fake helper reports a normal desktop or a non-password field;
    - a version rollback is refused;
    - the plaintext never appears in the local log, the audit store, or ctl traffic (search all captured bytes);
    - two-step and the right are enforced.
  - Talio: the Vault accounts tab (entries, scope, availability); the "Initiating credentials" column shows the entry
    **name** only.
- **[HW]** Sign-in screen and UAC prompt injection on Windows 11; refusal in Notepad; LAPS-style local account rotation.

### 14.9 Component map additions

| Path | What |
| --- | --- |
| `packages/protocol/src/index.ts`, `schemas.ts`, `constants.ts`, `limits.ts` | 14.1 capabilities and ops; ctl `proc.*`, `svc.*`, `clipboard.*`, `annotate*`, `power.reboot`, `pty.*`, `session.end_action`, `vault.inject`; `team_chat`; limits (`clipboardChars 32768`, `ptyTabsPerParticipant 4`, `annotationPoints 256`, `recordingPartBytes 4 MiB`) |
| `packages/protocol/src/recording-crypto.ts`, `vault-crypto.ts`, `keyfile.ts` | WebCrypto ECDH/HKDF/AES-KW/AES-GCM helpers and the password-protected key file format (shared by Talio and tests) |
| `agents/helper/src/{pty,svc_control,overlay,lock,vault_win}.rs` | ConPTY and forkpty, SCM control, the annotation overlay, lock and sign-out, secure-desktop password injection |
| `agents/node-agent/src/ops/{proc,clipboard,pty,endaction,power,vault,survey}.ts` | The agent side of each feature |
| Talio `core/{scripts,recordings,vault,notes,survey}.ts`; `handle.ts` actions `scripts.*`, `recordings.*`, `vault.*`, `notes.*`, `canned.*`, `survey.report`, `endpoint.survey`, `autostart.*` | Server |
| Talio `src/tassist/panels/{Pty,Scripts,Annotate,Clipboard,Recording,VaultUse}.tsx`, `Vault.tsx`, `Recordings.tsx`, `Survey.tsx` | Pages and panels |
| Migration `2026-12-xx_tassist_v2b.sql` (additive) | `ta.script`, `ta.recording`, `ta.recording_key`, `ta.vault_entry`, `ta.vault_blob`, `ta.note`, `ta.canned`, `ta.survey`, `ta.reconnect`; `ta.asset.kx_jwk`; `ta.user_pref.autostart`; bucket `tassist-recordings` (private, no policies); RLS + FORCE + `ta_service` grants as for every `ta` table; janitor additions (recordings, survey comments, reconnect intents) |

### 14.10 Checklist additions (continuing section 7)

52. `system_manage` actions check PID reuse and the deny list (by resolved image path), and need per-action employee
    confirmation when attended.
53. Clipboard text, annotation strokes, PTY output, chat and team chat never reach the audit or any server table; only
    lengths and hashes do. Team chat never reaches the endpoint.
54. Every PTY line is authorised before its Enter reaches the shell; echo-off input is `[hidden input]` on posix.
55. Saved scripts run only when the SHA-256 matches the stored version; editing needs `right/scripts`.
56. A reboot needs `power` + `elevated` + policy. Reconnection is a new, fully checked Jump.
57. The end action is stored by the agent and done locally on any end. A sign-out with a person present defaults to Cancel.
58. Recordings are encrypted in the technician's browser before upload. The server stores only ciphertext and wrapped
    keys, and no private key ever leaves an auditor's file. Playback is auditor-only and audited.
59. Under any recording policy, the employee is told and the banner says "Recorded". Under `required`, a missing
    recording stops authorisation.
60. Recording storage stays within quota and retention (janitor); the bucket is private with signed URLs of ≤ 60 s.
61. Vault secrets are encrypted per computer in the browser and decrypted only by the agent. Injection happens only into
    a password field on the secure desktop; plaintext never reaches the logs, the disk or the data channels; version
    rollback is refused.
62. The new rights (`system_manage`, `scripts`, `vault_manage`, `vault_use`) default to "No access"; vault actions and
    `system_manage` need two-step.
63. Auto-start Jumps are real Jumps (rights, grants, policy, two-step, audit); at most 10 per technician and 10 live per
    company.
64. Survey comments are sanitised, accepted once within 10 minutes of the end, and deleted after 1 year.

### 14.11 Audit events (additions to section 8)

`process_kill_authorized` / `_denied` / `_finished`; `service_control_authorized` / `_denied` / `_finished`;
`clipboard_in_authorized`, `clipboard_out_authorized` (length, sha256); `annotate_started` / `_stopped`;
`power_reboot_authorized` / `_finished`; `reconnect_scheduled`; `pty_opened` / `pty_closed`; `pty_line_authorized` /
`_denied` (commandRedacted, sha256, length, hidden); `script_saved` / `script_deleted`; `script_run_authorized`
(scriptId, version, sha256); `session_end_action_set` / `_done`; `recording_key_added` / `_revoked`;
`recording_started` / `recording_finished` / `recording_missing` / `recording_played` / `recording_deleted`;
`vault_entry_saved` / `_deleted`; `vault_rewrapped`; `vault_used`; `vault_inject_refused`; `team_chat_message` (length);
`note_added` (length); `canned_saved`; `survey_submitted` (stars); and the `autostart` / `reconnect` flags on
`asset_jump_requested`.

### 14.12 Free-plan budget additions (section 9)

| Item | Cost | Note |
| --- | --- | --- |
| Auto-start (10 sessions for 8 h a day) | about 10 × 8 × 1 000 ≈ 80 000 calls a day if all ten stay active | **The idle timeout and the cap of 10 live per company are essential.** One technician using all 10 daily would need the paid plan; the Settings estimate shows it |
| PTY line authorisations | 1 call per entered line | A busy hour of 200 lines = 200 calls |
| Recording uploads | 1 call per 4 MiB part (signed URL) + Storage | **600 MB for the whole project** (the 1 GB Free storage minus the downloads), with optional lower per-company quotas (Settings) |
| Recording playback | Storage egress | Within the 5 GB a month only if playback stays occasional |
| Clipboard auto-sync | 1 call per change (authorise) | Rate-limited to 30 a minute |
| Survey, notes, canned | Negligible | |

The budget test (checklist 48) gains these at the reference load (one technician with 3 auto-starts, 20 recorded
sessions a month) and must stay ≤ 450 k calls and ≤ 900 MB storage.

