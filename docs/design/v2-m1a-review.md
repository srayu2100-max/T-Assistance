# Review of M1-A (agent-side screen view and remote control), branch `feature/v2-m1a`

HEAD f86fac0, which includes the merged `feature/v2-m2`. Reviewer: advisor, the author of `v2-complete.md`.
Date: 12 Dec 2026. This review is read-only: this file is my only change, and it is left untracked.

## What I ran

| Check | Result |
| --- | --- |
| `npm run typecheck` | exit 0 |
| `npx vitest run`, twice | **44 files, 815 passed**, both times |
| `cargo test --workspace` | `ta-helper` **48 passed**, core 1 passed |
| `cargo check --target x86_64-pc-windows-gnu -p ta-helper` | Finished |
| `cargo check --target aarch64-apple-darwin -p ta-helper` | Finished |
| Flaky push hunt: the 3 MiB push test (`e2e.test.ts` (c)) run 4 times **in parallel** under CPU contention, plus the 2 full runs | 6 of 6 passed; not reproduced (see L3) |

## Verdict

**Ready to merge as M1-A.**

The security properties hold:
- **Consent:** view and control are separate consents, with v2-complete §5.3 texts. Control is effective only together
  with view, revoking view also revokes control, and every input event is re-checked against the policy rather than
  remembered.
- **Banner gate, enforced twice:**
  - the agent streams no frame until `banner.shown`;
  - the helper itself refuses capture and input while its banner gate is closed, holds the gate while writing each
    frame, and turns any close other than `hide()` into a loss;
  - the banner is top-most, never takes focus, and is excluded from capture (`WDA_EXCLUDEFROMCAPTURE` on Windows,
    `sharingType = none` on macOS).
- **One-click Stop and Stop control:** both revoke locally first; that order is tested.
- **Input:** strict schema; the key allow-list is covered 1:1 by the helper's key tables (fixture test); rate limit
  250/s with a burst of 500 and coalescing; `special` (Ctrl+Alt+Del) is refused in attended mode; input is never logged.
- **Authorisation:** `screen.view` and `input.control` are authorised and audited before they start; the server
  gates both behind the SAS using the endpoint's own protocol (`sasGatedFor(kind, endpoint.protocol)`).
- **The server never sees pixels:** frames travel only on the peer-to-peer `screen` channel.
- **M2 L4 is closed:** helper display, capture and permission messages are parsed strictly.

M1 as a whole is **not** finished until M1-B (the console Screen tab, the Talio embedding, and the Chrome e2e acceptance
items 4 and 5). The macOS and wide-area rollouts are gated by M1 and M2 below.

## Deviations

| Deviation | Decision |
| --- | --- |
| JPEG only in the helper (pure Rust `jpeg-encoder`, not WIC or ImageIO); no H.264 encoder yet | **Accept for M1-A, with conditions (M2 below).** The protocol, framing and console decoder already handle H.264, tested with fixtures, so adding the OS encoders later is helper-only work. Using a pure Rust encoder instead of WIC or ImageIO is fine: it is free, and the output is the same. |
| Windows GDI `BitBlt` instead of DXGI Desktop Duplication | **Accept.** It is the design's own fallback (D1). Decide on DXGI after hardware item 1 (CPU use at 10–15 fps on 1080p and 4K). Unattended capture of the secure desktop (M4) will need DXGI or a SYSTEM-side path anyway. |
| macOS `CGDisplayCreateImage` instead of ScreenCaptureKit | **Accept for M1-A only; blocks the macOS rollout (M1 below).** |
| One viewer at a time | **Accept for M1-A** (L4). |
| macOS `DisplayInfo` mixes points (x, y) and pixels (width, height) | **Accept.** `mac/input.rs` maps normalised coordinates over `w_pt`/`h_pt` in points, which is correct for Retina. Keep the comment. |
| M1-B (UI, Talio, Chrome e2e) not done | Expected: M1-B is a separate step. |

## Findings

### Medium (do not block merging M1-A; they gate rollouts)

**M1. macOS capture uses a deprecated API; ScreenCaptureKit is required before any macOS rollout**
- **Where:** `agents/helper/src/mac/capture.rs`, `mac/cg.rs` (`CGDisplayCreateImage`).
- **Problem:** Apple deprecated the CoreGraphics screenshot functions in favour of ScreenCaptureKit. They still link at
  runtime (declared by hand, so no SDK availability check stops the build), and they work on macOS 15 with the Screen
  Recording permission. However:
  - on macOS 15 they are the path that triggers the recurring "allow screen recording" re-confirmation (Q5);
  - Apple can remove or degrade them in any release, and failure would come at runtime, on employees' Macs.
- **Required:** before the macOS rollout (and before M4-A on Mac), add a ScreenCaptureKit capture (macOS 12.3+, through
  `objc2` / `screencapturekit`, which is free). Keep CoreGraphics only as the fallback below 12.3. Add hardware checks:
  macOS 14 and 15 (prompts, frame rate), and the next macOS beta when available.

**M2. JPEG-only frames are heavy for wide-area links without TURN; H.264 is required before rollout outside the LAN**
- **Where:** `agents/helper/src/encode.rs`; the helper advertises `encoders: ["jpeg"]`.
- **Problem:** full-frame JPEG at 1080p and 10–15 fps is several MB a second whenever the screen changes. On a hotel
  uplink this means lag and frame drops. Change detection helps only on static screens. It works and is safe, but the
  design chose H.264 as the primary codec (D1/D2) for this reason.
- **Required:** an M1-A2 step adding Media Foundation H.264 (Windows) and VideoToolbox (macOS), keeping JPEG as the
  fallback. Hardware item 1 measures bandwidth and latency on a LAN and over a home-internet path with both codecs.
  Ship to staff outside the IT LAN only after it.

### Low

| # | Where | Problem | Fix |
| --- | --- | --- | --- |
| L1 | `services/session-service/src/sessions/policy.ts:30-31` | `effectiveCaps` still uses `ENDPOINT_CAPABILITIES[kind]` and `sasGatedFor(kind, 2)`, so session snapshots never list `view` or `control` as effective for a protocol 3 agent. Authorisation (`manager.ts:1012`, `:1015`) is correct; only the snapshot is inconsistent, which may confuse the console's chips. | Use `endpointCaps(endpoint)` and `sasGatedFor(kind, endpoint.protocol ?? 2)` in `effectiveCaps`; add a test with a protocol 3 agent. Talio does the same at its resync. |
| L2 | `agents/node-agent/src/ops/screen.ts:374-378` | `controlStart` sends `control.started` and accepts input **before** the banner text changes from "viewing" to "controlling" (`void this.showBanner(pid, "controlling")`). For a moment the employee is controlled while the banner says "viewing". | Await `showBanner(pid, "controlling")` (with the banner-confirmed check) before storing `this.control` and sending `control.started`. If the update fails, deny `control` with `helper_unavailable`. Add a test with a fake helper that delays the banner update: no input is forwarded before it. |
| L3 | `agents/node-agent/src/requests.ts:388-399` (push receive), `packages/rtc-client/src/agent-client.ts:827-829` (pull receive) | Flaky "3 MiB push checksum" (reported; not reproduced in 6 runs). The receivers keep a **view** over `e.data` (`new Uint8Array(d.buffer, d.byteOffset, …)`) and process it later in an async queue. If node-datachannel's polyfill reuses or pools the delivered buffer, a queued chunk can change before it is hashed and written, giving an occasional `hash_mismatch`. That fits a rare, load-dependent failure; the sender already copies (`slice()`). | Copy each chunk on arrival (`chunk = new Uint8Array(d.slice(…))`, or `Uint8Array.from`) in both receivers, and the `screen` receive path the same way. Add a stress test: 10 sequential 3 MiB pushes and 10 pulls under an artificial 5 ms delay in the write queue, with every hash matching. If the flake persists after this, capture the failing seed and the `.partial` file for analysis. |
| L4 | `ops/screen.ts` (one viewer) vs the TAScreen board ("Dara · watching") | A second technician gets `busy` with no explanation in the UI. | In M1-B, show "Somchai is viewing this screen". Later, fan the same encoded frames out to each viewer's `screen` channel (cheap: no re-encode), with each viewer separately consented, authorised and banner-listed. |

### Info

- `WDA_EXCLUDEFROMCAPTURE` needs Windows 10 2004 or later. Earlier builds fall back to showing the banner as black in
  the capture. That is acceptable, but record it on the hardware list.
- `CAPTUREBLT` makes the mouse cursor flicker on some Windows systems; check during hardware item 1.
- "Banner shown" means the window was created and shown; another top-most full-screen window could still cover it. This
  is a known limitation of every overlay; note it in the hardware checklist (play a full-screen video, then start
  viewing).

## Hardware

`docs/design/v2-m1a-hw-checklist.md` is complete for M1-A. Add:
- L2's case (the banner must say "controlling" before the first click arrives);
- the full-screen video cover case;
- Windows 10 before 2004 (`WDA_EXCLUDEFROMCAPTURE` fallback);
- the macOS ScreenCaptureKit items from M1;
- WAN bandwidth with JPEG and H.264 from M2.

---

## Re-review after fixes

HEAD 805e52e (six fix commits on top of f86fac0: cc5806c L1, dc6ec5b L2, beace3a L3, b53b4af L4, f33082a M2,
805e52e M1). The endpoint `protocol` fix is in 9a6b914, which was already in the first review's HEAD. I read it again
here. Reviewer: advisor. This section is my only change, and the file stays untracked.

### What I ran (myself)

| Check | Result |
| --- | --- |
| `npm run typecheck` | exit 0 |
| `npm test` (`vitest run`) | **45 files, 818 passed** |
| `agents/node-agent` e2e, screen-e2e and screen-busy, 3 runs **in parallel** | 3 x 42 passed (includes the new L2 and L3 tests) |
| `cargo test --workspace` | `ta-helper` **53 passed** (5 new: 3 H.264 encoder tests, 2 desk codec tests), core 1 passed |
| `cargo check --target x86_64-pc-windows-gnu -p ta-helper` | Finished, no warnings |
| `cargo check --target aarch64-apple-darwin -p ta-helper` | Finished, no warnings (this compiles `sck.rs`; it does not run it) |
| `cargo tree -p ta-helper -e features` (normal edges) | `openh264-sys2` has `libloading` only. **`source` is not in the shipped build** (resolver 2; it comes in only as a dev-dependency), so no OpenH264 compiled from source is linked into the helper. |

### Verification of each fix

| Item | Verdict | Notes |
| --- | --- | --- |
| L1 | Fixed as asked, but it has no effect | `policy.ts:26-34` is now right for protocol 3, and the tests cover protocol 2 and 3. However, `effectiveCaps` has **no production caller**: the server's authorisation (`manager.ts:1012-1015`) was already right. The console chip text that I was worried about is in `apps/console/src/lib/capabilities.ts:40` (`sasGatedFor("agent", 2)`), and `:27` hides `view`. See L5. |
| L2 | Fixed for the normal case; a race remains (L6, L7) | `screen.ts:380-403` awaits the "controlling" banner before setting `this.control` and sending `control.started`; a timeout gives `helper_unavailable` and puts "viewing" back. `controlStarting` stops two control starts running together. The test delays the confirmation by 400 ms and checks that no input reaches the helper. |
| L3 | Fixed | Both receivers and the console's `screen` receiver copy each chunk on arrival (`requests.ts:392-393`, `agent-client.ts:519`, `:829-830`). The stress test is smaller than I asked for: 4 parallel and 4 sequential pushes, 3 pulls, and no artificial delay in the write queue. Taken with the copy, that is enough; nothing failed in 3 parallel runs. |
| L4 | Fixed (agent side) | `screen.ts:219-223` names the other technician, cleaned with `sanitizeForDisplay(…, 80)`. The console still has to display `error.message` (M1-B). |
| M2 | Done at code level; new rollout gates M3 and M4 | OpenH264 0.9.10, `libloading` only. Use `ScreenContentRealTime`, rate control, a keyframe on request and every 5 s, SPS and PPS with every IDR, even sizes, an upper limit of 3840x2160, and JPEG when the library is missing or the size cannot be encoded. The encoder output decodes in the tests. This **replaces the design's OS encoders** (Media Foundation and VideoToolbox, D1). That is a design deviation, and the owner must accept it (decision 3). |
| M1 | Done for macOS 14 and later; rollout still gated on hardware | `sck.rs` uses `SCScreenshotManager` (macOS 14 and later), found at run time with `AnyClass::get`. CoreGraphics is used below 14 and whenever ScreenCaptureKit fails. `objc2-screen-capture-kit` links `ScreenCaptureKit.framework` **strongly** (`#[link(kind = "framework")]`), so the helper does not start on macOS older than 12.3. The design's minimum is macOS 13.3 (v2-complete §8 and the hardware list), so this is acceptable **if** the agent package enforces it (decision 1). On 12.3 to 13.x, CoreGraphics capture is used; it is deprecated but works on those releases, which are no longer changing. That is acceptable. |
| Protocol field (9a6b914) | Safe | `manager.ts:369` stores the declared `protocol`, which the schema limits to integers 1–16 (`schemas.ts:119`). Claiming a higher protocol only adds `view` and `control` to the **endpoint** capabilities (`roles.ts:19`). Those are still intersected with the technician's role ceiling and the employee's consent. `sasGatedFor(kind, ≥3)` returns `SAS_GATED`, which contains everything in `SAS_GATED_V2`, so a higher claim **adds** SAS gates and removes none. A lower claim removes `view` and `control` altogether. `web` endpoints always get the v2 set. A lying agent can only expose its own machine, which it could do anyway. There is no escalation. |

### Findings

No Critical or High findings.

#### Medium (they do not block merging M1-A; they gate the H.264 and macOS rollouts)

**M3. Loading OpenH264 can inject code into a process that holds Screen Recording and Accessibility rights**
- **Where:** `agents/helper/src/encode.rs:104-118`; `openh264-sys2` `from_blob_path`.
- **Problem:**
  - **Path:** the library path comes from `TA_OPENH264`, or from the first `*openh264-*` file the helper finds next to
    itself (the order is undefined if there are two). `childEnv` passes `TA_OPENH264` to the helper (only `TASSIST_*`
    variables are removed), so anything that can set the agent's environment chooses the file. On macOS that includes
    `launchctl setenv` and the user's LaunchAgent plist.
  - **Hash:** the check is the crate's list of **28 hashes** (every platform, OpenH264 2.6.0 and 2.7.0), not a hash we
    pin. A `cargo update` of `openh264-sys2` silently changes which files we trust.
  - **Check-then-load gap:** the crate reads and hashes the file, then `dlopen`s **the path again**. Anyone who can
    write that file or its folder can swap the file between the hash and the load.
  - **Who would do it:** malware running as the employee. Once inside the helper, it inherits the helper's TCC grants
    (screen recording and input injection on macOS).
  - **No trace:** a hash mismatch becomes `.ok()` → `None`, and the helper quietly falls back to JPEG. No log entry and
    no audit event record it.
- **Required:**
  1. Release builds load only from the install folder. Ignore `TA_OPENH264`, or allow it only in debug builds or the
     synthetic platform.
  2. Before hashing, check that the file and its folder are owned by root or an administrator and are not writable by
     the user (Program Files ACL; on macOS a root-owned folder in the `.app` or `/Library`). Refuse otherwise.
  3. Pin **our own** expected SHA-256 for each platform and architecture, for one OpenH264 version, in `encode.rs`, and
     keep the crate's check as well.
  4. Report a missing library, a bad hash, or a bad owner in `hello` (for example `features: ["h264_unavailable:<reason>"]`),
     so the agent logs why JPEG was used.
  5. Load the library once per helper process. Today it is loaded at `hello`, at each `capture.start` probe and at
     each encoder reopen, and every load is another chance to swap the file.

**M4. macOS: Cisco's dylib and the hardened runtime, plus Cisco's licence conditions**
- **Where:** packaging (not in this branch); the hardware checklist does not cover it.
- **Problem:**
  - **Hardened runtime:** a notarised helper runs with the hardened runtime. Library validation then refuses a dylib
    that is not signed by our Team ID or Apple. Cisco's binary is neither.
  - **No good way round it:** re-signing the dylib changes the file, so the hash fails and it is no longer Cisco's
    unmodified binary. Adding `com.apple.security.cs.disable-library-validation` weakens exactly the process that holds
    the TCC grants, and it turns M3 into a straight injection path.
  - **Untested:** on a signed, notarised build, H.264 may simply never load on macOS. Nothing tests this.
  - **Licence:** Cisco's binary licence applies only when the binary is downloaded separately to the end user's device
    and is not bundled beforehand. The end user must be able to enable, disable and re-enable its use, and the software
    must show "OpenH264 Video Codec provided by Cisco Systems, Inc." and reproduce the licence text. None of this
    exists yet: there is no download step, no setting, and no notice in the agent or the documentation. An
    MDM/GPO-pushed agent also has to give the *employee* that control.
- **Required:**
  - Decide per platform (decision 3).
  - My recommendation for macOS: use VideoToolbox, as the design says. The OS encoder needs no licence and needs no
    library-validation exception. Use OpenH264 at most on Windows, or use Media Foundation there too.
  - If OpenH264 stays on any platform:
    - the installer downloads it from Cisco's URL for that exact version;
    - it checks our pinned hash;
    - it puts it in the admin-owned folder from M3;
    - an agent setting ("Use Cisco OpenH264", on by default only if the owner accepts that) and the tray "About" show
      the notice;
    - the licence text goes in the third-party notices.
  - Add hardware items: a notarised macOS build loads, or deliberately refuses, the dylib; a Windows install through
    GPO downloads it; turning the setting off gives JPEG.

**M5. macOS ScreenCaptureKit: one screenshot call per frame, and the banner is not excluded explicitly**
- **Where:** `agents/helper/src/mac/sck.rs:76-109`, `:92`.
- **Problem:**
  - **Frame rate:** `SCScreenshotManager` is Apple's one-shot screenshot API. Each call sets up a capture and answers
    on its own queue, so 10–15 fps on Retina may not be reachable, or may cost a lot of CPU. Apple's API for a
    continuous stream is `SCStream`, which also gives only changed frames and less copying.
  - **Banner in the frames:** the filter is `excludingWindows: []`, so keeping the banner out of the frames depends on
    `sharingType = none` being honoured by ScreenCaptureKit. Recent macOS releases are reported not to guarantee this.
- **Required:**
  - Exclude the helper's own windows in the filter: `excludingApplications` with our own `SCRunningApplication`, or the
    banner's `SCWindow`.
  - On hardware, measure fps and CPU at 5, 10 and 15 fps (checklist item already added). If 10 fps on Retina is not
    met, move to `SCStream` before the macOS rollout.
  - The CoreGraphics fallback on a one-frame failure is fine, but log it once a minute or less often, so that a Mac
    running mostly on CoreGraphics is visible.

#### Low

| # | Where | Problem | Fix |
| --- | --- | --- | --- |
| L5 | `apps/console/src/lib/capabilities.ts:27`, `:40`; `services/session-service/src/sessions/policy.ts:26` | The L1 fix changed a function that only tests call. The console still explains blocked tools with the v2 SAS set, so for a protocol 3 agent before the SAS, `view` and `control` show "Not available right now" instead of "Waiting for the employee to confirm the security code". `agentCapabilities` also still removes `view`. | In M1-B: pass the endpoint's `protocol` into `toolState` (`sasGatedFor("agent", protocol)`) and stop removing `view` for protocol 3. Either use `effectiveCaps` for the snapshot or delete it, so that it is not mistaken for the code that decides. |
| L6 | `agents/node-agent/src/ops/screen.ts:329`, `:476`, `:428` | **Banner confirmation race (L2).** `banner.shown` carries no id, and `onHelper` resolves **every** waiting `banner.shown` waiter. Example: Stop control sends "viewing" (`:428`, not awaited), or an earlier "controlling" timed out. A new control start then sends "controlling" before the helper has answered the earlier update. The **earlier** `banner.shown` then counts as confirming "controlling". On macOS the helper changes the banner asynchronously on the main thread (`mac/banner.rs:198-201`) but injects input on the desk thread, so a click can act while the banner still says "viewing". The window is short and needs a slow helper, but it is exactly the guarantee L2 promised. | Give each `banner.show` a sequence number (`seq`, a u32) and have the helper echo it in `banner.shown`. The helper's strict parser has to accept the field. The agent then accepts only the confirmation with its own `seq`. Simpler alternative: chain `showBanner` calls, so an update is sent only after the previous one is confirmed or the helper has been restarted. Test: a fake helper that delays the first confirmation, then Stop control followed at once by Start control; no input before the "controlling" confirmation. |
| L7 | `screen.ts:393-397` | If the "controlling" banner **is** confirmed but control is then refused (consent or role revoked during the wait, or the view gone), "viewing" is restored only when `!told`. The banner keeps saying "controlling", with a Stop control button that does nothing. This errs on the safe side but is wrong. | Restore "viewing" whenever control did not start and `this.stream?.pid === pid`. |
| L8 | `agents/helper/src/desk.rs:380-403` | If rate control skips a frame (`FrameType::Skip`) for which a keyframe was forced, the request is lost: `keyframe` was already swapped to false and `last_fp` is set. A viewer that just opened its channel then waits for the heartbeat plus the periodic key, up to about 5 s of black screen. | On `Skip` with `forced`, set `keyframe` back to true (or leave `last_fp` unchanged). |
| L9 | `desk.rs:385-391` | If the display changes size mid-stream to one that OpenH264 cannot open (above 3840x2160), the capture ends with `error` instead of continuing in JPEG. | Accept for M1-A (the agent reports the stop). Later, switch to JPEG and send `capture.started` again. |
| L10 | `agents/helper/src/mac/sck.rs:60` | Every `getShareableContent` failure is reported as `Permission`, so a temporary ScreenCaptureKit error sends the employee to System Settings. | Map to `Permission` only when `CGPreflightScreenCaptureAccess()` is false (or by the `SCStreamErrorUserDeclined` code). Otherwise return `Failed`, which falls back to CoreGraphics. |
| L11 | `agents/helper/src/mac/capture.rs:1-3` | The module comment still says ScreenCaptureKit is not used. | Update the comment. |

### Verdict

**Ready to merge as M1-A.** All four Low items are fixed. L1 changed only an unused function; the real chip fix is in
M1-B (L5). The fixes create no new merge blocker, and the protocol field cannot be used to gain rights. L6 and L7 should
be fixed before control is used on real employee machines; both are small agent-side changes.

Rollout gates after this re-review:
- **Windows WAN:** M3, plus decision 3 for Windows, plus the bandwidth item.
- **macOS:** M3 (if OpenH264), M4, M5, and the macOS hardware items.
- **The first review's M1 and M2** are closed in code. They now depend on M3, M4, M5 and hardware.

### Decisions for the owner

1. **Minimum macOS for the agent.** I recommend 13.3, the same as the design. Set it in the pkg
   (`LSMinimumSystemVersion` and the installer check) and in `MACOSX_DEPLOYMENT_TARGET`, so that an older Mac gets a
   clear refusal and not a helper that does not start. With 13.3, the strong link to ScreenCaptureKit is fine and no
   weak link is needed. 13.x uses CoreGraphics capture; 14 and later use ScreenCaptureKit.
2. **Whether installers download OpenH264 from Cisco** (at install time, per platform, pinned version and hash). Cisco's
   patent cover depends on that download, on a user-facing enable/disable setting, and on the notice. Also decide who
   counts as the "end user" for MDM/GPO installs.
3. **The H.264 encoder for each platform.** Options:
   - (a) OpenH264 everywhere, as built: a deviation from design D1, with M3 and M4 to do;
   - (b) VideoToolbox on macOS and OpenH264 on Windows (my recommendation);
   - (c) the OS encoders everywhere (Media Foundation and VideoToolbox), as designed.
4. **`disable-library-validation` on the macOS helper.** I recommend never using it. The decision follows from 3.
5. **Whether to accept `SCScreenshotManager`, or require `SCStream`,** for the macOS rollout. Decide after the
   hardware fps and CPU measurement.

## Review of OS encoders (effc4aa, e26b1af)

HEAD e26b1af. Also covers fe4d8e5 and 93bfdef (L6, L7, L10, L11), which no earlier section reviewed. Owner decisions
being implemented: H.264 from the OS encoders (Media Foundation on Windows, VideoToolbox on macOS), OpenH264 removed,
JPEG as the fallback; minimum macOS 13.3; the helper's own windows excluded from ScreenCaptureKit capture (M5); L8.
Reviewer: advisor. This section is my only change, and the file stays untracked.

### What I ran (myself)

| Check | Result |
| --- | --- |
| `npm run typecheck` | exit 0 |
| `npm test` | **45 files, 823 passed** |
| `screen-e2e.test.ts`: 3 runs one after another, then 3 runs in parallel | 5 of 6 passed. Run 2 failed **(h)** ("timed out waiting for frame rate lowered", 15 s). See L17. |
| Test (h) on its own (`-t "(h)"`), 4 runs | **3 of 4 failed** with the same timeout |
| `cargo test --workspace` | `ta-helper` **65 passed**, core 1 passed |
| `cargo check -p ta-helper --target x86_64-pc-windows-gnu` | Finished, 0 warnings |
| `cargo check -p ta-helper --target aarch64-apple-darwin` | Finished, 0 warnings |
| `cargo tree -p ta-helper --target all -e normal,build` and `Cargo.lock` | no `openh264` and no `libloading` anywhere: **OpenH264 is gone** |

Nothing here was run on Windows or macOS. `mf.rs` and `vt.rs` have been compiled but never run.

### Verification of each item

| Item | Verdict | Notes |
| --- | --- | --- |
| Decision 3 (OS encoders) | Done in code. Windows has a defect (H1). | `h264.rs` holds the traits and the pure helpers. Backends: `win/mf.rs` (synchronous software MFT) and `mac/vt.rs`. A mock encoder tests selection, the fallback reason, keyframe and skip handling, the 4K limit and the OS gate. |
| M3, M4 | Closed | No library is loaded or downloaded. `TA_OPENH264` and the hash list are gone. No Cisco notice and no library-validation exception are needed. |
| M5 (exclusion part) | Fixed. See L20 for one gap. | `sck.rs` looks up our own `SCRunningApplication` by PID and builds the filter with `excludingApplications`. The banner uses `Accessory` activation policy, so the app is in the list. If the app is missing from the list, the list is read again after 1 s. The fps and CPU part of M5 stays a hardware item, as agreed. |
| L8 | Fixed | `need_key` stays set until a keyframe actually goes out (`desk.rs:398-418`). JPEG clears it. Two tests cover it (encoder skip, skipped first frame). One remaining gap is in M7: an encoder that never honours a forced key. |
| macOS gate | Correct | `macos_refusal` compares (major, minor, patch) tuples, and its tests cover 12.7.6 to 15.2. The check runs before the protocol version check. The agent puts the sanitised message in the start error, which goes to the employee's log. The technician gets only `helper_unavailable` (L16). `LSMinimumSystemVersion` is not in this branch yet (decision 3 below). |
| `h264Unavailable` sanitisation | Correct | Helper side: `reason_text` keeps printable ASCII and at most 160 characters. Agent side: `isStr(…, 200)`, then `sanitizeForLog` in `LocalLog.append`. The reason is written only to the employee's local log. It is never sent to the server or the console. |
| Software MFT for M1-A | Acceptable | Microsoft's software MFT is present wherever Media Foundation is. Its synchronous model is simple and has no unlock or event-loop risk. CPU use at 1080p and 4K is a hardware item already. If the budget is missed, a simple step before the async hardware MFTs is to cap H.264 at 1920 wide on the software path. The design text ("hardware when present") is a deviation, and e26b1af records it. |
| L6 | Fixed | Each `banner.show` carries a `seq`. The helper echoes it from the place where the text is actually on screen (Windows `build`, macOS `update`, on the main thread). The agent accepts only `m.seq === seq`. An old helper without `seq` fails closed (confirmation timeout). The test delays updates 3 and 4. |
| L7 | Fixed | `screen.ts:403`: "viewing" is put back whenever the view is still ours and control did not start. Tested. |
| L10 | Fixed | `-3801` (`SCStreamErrorUserDeclined`) or a missing grant gives `Permission`. Anything else gives `Failed` with the code. |
| L11 | Fixed | Comment updated. |

### Findings

#### High

**H1. Windows: the helper imports `mfplat.dll` at load time, so it does not start at all where Media Foundation is missing**
- **Where:** `agents/helper/src/win/mf.rs:16`, `:43`, `:57`, `:97`, `:132`, `:138`, `:155-156`. These are the calls
  `MFStartup`, `MFShutdown`, `MFCreateMediaType`, `MFCreateMemoryBuffer` and `MFCreateSample` from the `windows` crate.
  `windows-link` 0.101 declares them with `#[link(name = "mfplat.dll", kind = "raw-dylib")]`, which is a load-time
  import.
- **Failure:** some systems have no `mfplat.dll`:
  - Windows N and KN editions without the Media Feature Pack, which are exactly the case this commit is meant to handle;
  - Windows Server without the Media Foundation feature, and Server Core.

  On those systems the loader refuses `ta-helper.exe` with `STATUS_DLL_NOT_FOUND` before `main` runs. The agent then
  sees a helper that cannot start, so there is no screen view and no control, not even in JPEG. Before this commit,
  JPEG worked there. The REGDB_E_CLASSNOTREG path in `MfEncoder::new` (`:89-91`) and the `h264Unavailable` reason can
  never be reached on those systems. The CI job only runs `cargo check`, which does not link, and the gnu target cannot
  use `/DELAYLOAD`.
- **Required fix:**
  - Resolve the five functions at run time, once (`OnceLock`), with
    `LoadLibraryExW("mfplat.dll", LOAD_LIBRARY_SEARCH_SYSTEM32)` and `GetProcAddress`. Call them through the
    function-pointer types. COM methods go through the vtable and need nothing more.
  - When the DLL or a symbol is missing, `MfFactory::availability` returns "Media Foundation is not installed
    (Windows N edition without the Media Feature Pack, or Windows Server without Media Foundation)".
  - Add a CI step that links the Windows exe and checks that `mfplat.dll` is not in its import table, for example
    with `llvm-readobj --coff-imports` or `objdump -p`.
  - Keep the hardware item for an N edition.

#### Medium (they do not block merging M1-A; they gate the Windows and macOS H.264 rollouts)

**M6. An encoder failure during a stream ends the capture, and VideoToolbox callback failures look like skipped
frames**
- **Where:**
  - `desk.rs:403-412`: a failed reopen, or any `encode` error, returns `"error"`;
  - `mac/vt.rs:58-66`, `:72`, `:78`, `:199`;
  - `desk.rs:427-429`.
- **Failure:**
  - **(a) Capture ends.** OS encoders fail during a stream for ordinary reasons: a VideoToolbox session after
    sleep and wake or a GPU switch (`kVTInvalidSessionErr`, -12903), or a Media Foundation error after a display
    mode change. Capture then stops with `error`, and the technician has to start again. This is L9 widened: it no
    longer needs a display above 4K.
  - **(b) Frozen picture with no error.** The VideoToolbox callback ignores `status != 0`. A block buffer that is
    not contiguous (`at != total`) or a format description without parameter sets also leaves the slot empty. `encode`
    then returns an empty unit, and the desk treats that as a rate-control skip. If it happens on every frame, the
    stream stays frozen while the capture reports that it is running. No error is sent and nothing is logged.
- **Required fix:**
  - On an `encode` error, drop the encoder, reopen it once at the same size with `need_key`, and end with `error`
    only if that also fails.
  - In `vt.rs`, store the callback result as `Result` in the slot. Treat only a dropped frame
    (`kVTEncodeInfo_FrameDropped`, or a null sample with status 0) as a skip. A non-zero status or a parse failure
    becomes `Err`. Use `CMBlockBufferCopyDataBytes` when the buffer is not contiguous.
  - In the desk, end the stream (or reopen) after about 2 x fps empty outputs in a row.
  - A switch to JPEG during a stream needs a second `capture.started` that the agent accepts. Leave that for later
    (decision 4).

**M7. Media Foundation: one `ProcessOutput` per input, and the tuning is fire-and-forget**
- **Where:** `win/mf.rs:197-200`, `:148-178`, `:117-123`, `:192-196`; `desk.rs:399`.
- **Failure:**
  - **Output not drained.** `pull` is called once after each `ProcessInput`. Suppose the MFT has more than one
    output ready, or returns `MF_E_TRANSFORM_STREAM_CHANGE`. The next `ProcessInput` then returns
    `MF_E_NOTACCEPTING`, or the change is treated as fatal. Either way the capture ends with `error`.
  - **One frame of latency.** If the software MFT holds one frame despite low-latency mode, each sent unit shows the
    previous screen. The last change before a still screen then appears only at the 2 s heartbeat.
  - **Ignored settings.** `ICodecAPI` errors are ignored, and the properties are set after the media types. Microsoft
    documents that some encoder properties take effect only when set before the output type; check which ones.
  - **Forced keys.** If the encoder ignores `CODECAPI_AVEncVideoForceKeyFrame`, or `api` is `None`, no forced key ever
    comes out. `need_key` and `periodic` then stay true, and the desk encodes on every tick even when the screen is
    still (`desk.rs:399`), which costs CPU and bandwidth.
- **Required fix:**
  - After `ProcessInput`, call `ProcessOutput` in a loop until `MF_E_TRANSFORM_NEED_MORE_INPUT`. Join the units, and
    mark the result a keyframe if any unit has an IDR.
  - Handle `MF_E_TRANSFORM_STREAM_CHANGE` by setting the output type again and retrying.
  - Set rate control, low latency and `CODECAPI_AVEncMPVGOPSize` (5 x fps) before `SetOutputType`. With a GOP size
    set, periodic keyframes no longer depend on the force call alone.
  - Hardware item: confirm one output per input on the software MFT, and that a forced key comes out on the next
    frame.

#### Low

| # | Where | Problem | Fix |
| --- | --- | --- | --- |
| L12 | `mac/vt.rs:139-140` | If the RealTime or profile setting is refused, `?` returns without `fail()`. The `Arc` behind the callback's refcon leaks, and the session is released without being invalidated. This happens once per open: at `hello`, at each probe and at each reopen. | Use `fail()` after `session.invalidate()`, as on the prepare path. |
| L13 | `mac/vt.rs:149-172` | Each frame gets a new `CVPixelBuffer` that is not IOSurface-backed, so VideoToolbox copies it again. | Use `VTCompressionSessionGetPixelBufferPool`. Measure together with the M5 CPU item. |
| L14 | `mac/vt.rs:186`, `win/mf.rs:140-141` | Timestamps come from a frame counter at the nominal fps, but frames are encoded only when the screen changes. Rate control therefore sees the wrong time base (bursty bitrate after a still period). | Use the capture time (`start.elapsed()`) for PTS and duration. |
| L15 | `desk.rs:427-429` | A rate-control skip of a **changed** frame sets `last_fp`. The change is then sent only at the 2 s heartbeat. This existed before these commits. | On a skip, leave `last_fp` unchanged so that the next tick tries again. |
| L16 | `node-agent/src/ops/screen.ts:196-198` | On macOS 12.3 to 13.2 the technician sees only `helper_unavailable`. The "needs macOS 13.3" text exists only in the employee's log. | In M1-B, map the `os_unsupported` start error to its own error code so that the console can say why. |
| L17 | `node-agent/test/screen-e2e.test.ts:297-303` | Test (h) is timing-dependent: 1 failure in 6 runs of the file, and 3 failures in 4 runs on its own. It was added in 9a6b914, these commits do not touch it, and the product code is not at fault. It will make CI flaky. | Make it deterministic: a sink whose `bufferedAmount` the test controls, or a reader that is paused. |
| L18 | `h264.rs:96-105` | An empty NAL (`00 00 01 00 00 01`) is reported with the type read from the next start code. It is safe (no panic, all indexing is in bounds) but wrong. | Skip units with `end == s`. |
| L19 | `win/mf.rs:105` | `eAVEncH264VProfile_Base` is used, but the design and the docs say Constrained Baseline. | Use `eAVEncH264VProfile_ConstrainedBase` (Windows 8 and later), or record that Baseline is what is sent. |
| L20 | `mac/sck.rs:91` | If the cached list was read before the banner existed, frames in the first second or less rely on `sharingType` alone. The CoreGraphics path (macOS 13.x, and SCK one-frame failures) always relies on it, which is acceptable because CoreGraphics honours it. | Clear the cache at `capture.start`, which is cheap. The hardware item already checks the frames for the banner. |

I checked the FFI for memory safety and found no use-after-free, double release or out-of-bounds access:
- **Media Foundation:** `MFT_OUTPUT_DATA_BUFFER` takes back both `pSample` and `pEvents`, so each is released exactly
  once. `Lock` and `Unlock` are paired. Struct field order releases the COM objects before `MFShutdown` and
  `CoUninitialize`. Each encoder is created and dropped on one thread. `S_FALSE` and `RPC_E_CHANGED_MODE` are handled.
- **VideoToolbox:** the refcon `Arc` is given back after `invalidate`, and the struct's own `slot` keeps the memory
  alive until the session is released. `CompleteFrames` makes each frame synchronous, and the callback cannot panic.
  `CVPixelBuffer` copies respect `stride >= row` and the source length.
- **Parsers:** `nals`, `avcc_to_annexb` (lengths of 1 to 4 bytes, checked against the remaining data, refuses 0) and
  `bgra_to_nv12` (even sizes, exact length) are bounds-safe on any encoder output. No new `unwrap` or `expect` was
  added outside tests.

### Verdict

**Ready to merge after fixing H1.** The change does what the owner decided:
- OpenH264 is gone, so M3 and M4 are closed;
- the macOS 13.3 gate and the M5 exclusion are correct;
- L6, L7, L8, L10 and L11 are fixed and tested.

H1 is small and local to `mf.rs`, but without it the helper cannot start on systems without Media Foundation, so no
JPEG fallback happens there. M6 and M7 gate the H.264 rollouts, together with the hardware items. L17 should be fixed
soon, because CI will fail intermittently.

Rollout gates after this review:
- **Windows:** H1, M6 (reopen), M7, hardware items (software MFT CPU, N edition, one output per input).
- **macOS:** M6, the M5 fps and CPU measurement, `LSMinimumSystemVersion` in the bundle, the macOS hardware items.

### Decisions for the owner

1. **Windows systems without Media Foundation:**
   - which ones the agent must support with JPEG (N editions, Windows Server, Server Core). I assume all of them, as
     design D1 says, which is why H1 is High;
   - whether a server without Media Foundation is in scope for unattended M4.
2. **Software MFT for the Windows rollout:** accept the software MFT, cap it at 1920 wide, or require the asynchronous
   hardware MFTs. Decide after the CPU hardware item.
3. **Who adds `LSMinimumSystemVersion` 13.3 and the installer check on `feature/agent-packages`,** and when, relative
   to the macOS rollout.
4. **Mid-stream encoder failure (M6):** is reopen-then-stop enough, or do you want a switch to JPEG during a stream?
   The switch needs a second `capture.started` that the agent and the console accept.

## Re-review of encoder fixes (1e9b591, bf2bb35, 0563a14)

HEAD 0563a14. Covers the fixes for H1, M6, M7, L12, L16, L19 and L20 from the section above. Reviewer: advisor. This
section is my only change, and the file stays untracked.

### What I ran (myself)

| Check | Result |
| --- | --- |
| `npm run typecheck` | exit 0 |
| `npm test` | **45 files, 825 passed** |
| `cargo test --workspace` | `ta-helper` **68 passed** (3 new reopen tests), core 1 passed |
| `cargo check -p ta-helper --target x86_64-pc-windows-gnu` | Finished, 0 warnings |
| `cargo check -p ta-helper --target aarch64-apple-darwin` | Finished, 0 warnings |
| Release object of `ta-helper` for `x86_64-pc-windows-gnu` (fat LTO, so it holds every crate), built in a scratch target dir with `llvm-dlltool` standing in for the mingw `dlltool`; `llvm-nm -u` | **No undefined `MF*`, `DXVA*`, `Ro*` or other Media Foundation symbol.** The only COM/OLE imports are `CoCreateInstance`, `CoInitializeEx`, `CoUninitialize`, `VariantClear`. The exe itself could not be linked here (no mingw `gcc`), so the CI step is the final proof. |
| `scripts/check-win-imports.selftest.sh` | "selftest ok: mfplat import caught, clean exe accepted" |
| `ci.yml` parsed with a YAML parser | valid; the four new steps run in `agents/`, so `scripts/...` and `target/...` paths are right |
| Tools on Ubuntu 24.04 (the `ubuntu-latest` image) | `llvm` gives `llvm-readobj` and `llvm-dlltool`, `lld` gives `lld-link`, `clang` gives `clang`: the selftest runs in CI, it does not skip |

### Verification of each item

| Item | Verdict | Notes |
| --- | --- | --- |
| H1 | **Fixed** | No call to a `windows`-crate `MF*` free function is left anywhere in `helper/src` (grep). `windows-link` 0.101 uses `raw-dylib`: rustc makes an import library for every declared DLL (I saw `mfplat`, `mf`, `mfreadwrite`, `evr`, `dxva2` and others generated), but the linker takes only members that are referenced, and the object references none of them. Signatures match `mfapi.h`: `MFStartup(ULONG, DWORD)`, `MFShutdown()`, `MFCreateMediaType(IMFMediaType**)`, `MFCreateMemoryBuffer(DWORD, IMFMediaBuffer**)`, `MFCreateSample(IMFSample**)`, all `STDAPI` = `extern "system"` returning `HRESULT` (`repr(transparent)` `i32`). The transmute is from `FARPROC`'s inner `unsafe extern "system" fn() -> isize`, same size. `out()` takes the +1 pointer with `from_raw` and checks null. `LoadLibraryExW(..., LOAD_LIBRARY_SEARCH_SYSTEM32)` (no planting); the module is never freed, so the pointers in the `OnceLock` stay valid for the process; an `Err` is cached too, which is right (the DLL does not appear at run time). `availability()` returns `NOT_INSTALLED` before anything else. Drop order still releases the COM objects before `MFShutdown`/`CoUninitialize`, including on the error paths of `new` (`rt` is the first local). CI: links the gnu exe and fails on any `mf*.dll`, `evr`, `wmvcore`, `msmpeg2*` import; the selftest proves the script sees an `mfplat` import. |
| M6 (a) reopen | **Fixed** | `desk.rs:414-426`: on `Err`, the old encoder is dropped first, one new one is opened at the same size and fps, and the frame is encoded as a key. A failed open or a failed retry returns `"error"`. There is no loop inside a tick: the retry result is not retried. Tests cover the three cases. |
| M6 (b) VideoToolbox | **Fixed** | `Out::{Frame, Dropped, Failed}`. Only `FrameDropped` or a null sample with status 0 is a skip; a non-zero status, an unreadable block buffer, missing SPS/PPS or bad AVCC are errors with a stderr line. `CMBlockBufferCopyDataBytes` into a buffer of `data_length()` handles non-contiguous buffers. No callback at all is an error unless the submit flags say dropped. |
| M6 (c) empty-output guard | **Not done**, see M8 | |
| M7 | **Fixed** | `drain` calls `ProcessOutput` until `MF_E_TRANSFORM_NEED_MORE_INPUT`; at most 16 iterations and at most 4 stream changes, then `Failed`. `MF_E_NOTACCEPTING` drains then retries the input once (a second refusal is `Failed`, which the desk turns into one reopen), so it cannot loop. A stream change sets our type again, then the first offered type. `pSample`/`pEvents` are still taken back on every path. `ICodecAPI` is applied before `SetOutputType`, with GOP = 5 x fps, no B-frames, low latency, rate control and bitrate; each refusal is logged. Hardware items 12 to 14 cover one-output-per-input and the forced key. |
| L12 | Fixed | The tuning error path now calls `invalidate()` and then `fail()`, which gives the `Arc` back. |
| L16 | Fixed | `osRefusal` matches only `the helper refused to start: os_unsupported: ...`. The text was already `sanitizeForLog(…, 200)` in `helper.ts:457` and is `sanitizeForDisplay(…, 200)` again before it goes out; the protocol schema caps `message` at 500, and the console shows it as React text (`live.ts:248`). Other start failures stay bare. Tested. |
| L19 | Fixed (Windows) | `eAVEncH264VProfile_ConstrainedBase`, then `eAVEncH264VProfile_Base` with a stderr line if refused. See L24 for macOS. |
| L20 | Fixed | `Capture::reset()` (default no-op) runs at `capture.start` after the banner gate; macOS clears the SCK cache. |

### Findings

No High.

#### Medium (does not block merging M1-A; gates the H.264 rollouts, as M6 did)

**M8. Endless empty encoder output still freezes the stream without an error (the third required fix of M6)**
- **Where:** `agents/helper/src/desk.rs:442-444` (`if data.is_empty()` treats every empty output as a rate-control
  skip); sources of empty output: `win/mf.rs:390-391` (`drain` hit `NEED_MORE_INPUT` with no output),
  `mac/vt.rs` `Out::Dropped` and `None if FrameDropped`.
- **Failure:** an MFT that keeps answering `MF_E_TRANSFORM_NEED_MORE_INPUT` (holds frames, or is wedged after a
  display mode change), or VideoToolbox dropping every frame (thermal pressure, a broken session that reports
  drops), gives an empty unit on every tick. The desk sends nothing, `need_key` stays set, the capture reports
  running, and the technician sees a frozen picture with no error and nothing in the log.
- **Fix:** count consecutive empty H.264 outputs in the capture loop; after about 2 x fps in a row, treat it as an
  encode error (the same one-reopen path), and end with `error` if the reopened encoder also stays empty. Log it.
  Add a mock-encoder test that returns empty forever.

#### Low

| # | Where | Problem | Fix |
| --- | --- | --- | --- |
| L21 | `desk.rs:414-426` | The reopen has no budget across ticks. An encoder that fails on every frame after its first one (or a reopened one that works once) is reopened on every tick: on Windows each reopen is `MFStartup` + `CoCreateInstance` + tuning, on macOS a new session. Not a hot loop (one per tick), but sustained CPU churn, a stderr line per frame, and a stream of keyframes only, with no error to the technician. | Allow one reopen per, say, 30 s (or 3 per capture); beyond that, end with `error`. Add a mock test "fails on every second frame". |
| L22 | `agents/scripts/check-win-imports.selftest.sh:6-8` | A missing tool makes the selftest print "skipped" and exit 0. It runs on today's `ubuntu-latest`, but if an image change drops a tool, CI stays green without the proof. | Fail instead of skipping when `CI` is set. |
| L23 | `agents/scripts/check-win-imports.sh:16-18` | The comment says only the normal import table is checked, but `llvm-readobj --coff-imports` also prints `DelayImport` names, so a delay-loaded MF DLL fails the check too (the `objdump` fallback may not list delay imports). Harmless today; the comment and the two paths disagree. | Fix the comment to say what happens, or filter delay imports explicitly in both paths. |
| L24 | `mac/vt.rs:148-151` | The comment says Constrained Baseline, but the profile is `kVTProfileLevel_H264_Baseline_AutoLevel`. VideoToolbox output without B-frames is in practice constrained, so nothing breaks; the text and the code differ. | Use `kVTProfileLevel_H264_ConstrainedBaseline_AutoLevel` (macOS 12 and later; the minimum is 13.3), or correct the comment. |
| L25 | `node-agent/src/ops/screen.ts:81-89` | `osRefusal` and its JSDoc were inserted under the `ScreenService` class comment, so the class lost its doc comment (two JSDoc blocks in a row, the first now attaches to nothing). | Move the class comment down to `export class ScreenService`. |

#### Info

- `mf.rs:378-381`: on `MF_E_NOTACCEPTING`, the output of the previous input and of this one are joined into one unit
  with one timestamp. Since `drain` now runs after every input, the MFT should never refuse, so this path is
  practically unreachable; if it is ever logged on hardware, send the two units as separate frames.
- `eAVEncCommonRateControlMode_LowDelayVBR` may be refused by the software MFT (the documented set for it is CBR,
  quality and the VBR modes). The refusal is logged and harmless; add "look for refused settings in stderr" to
  hardware items 12 to 14.

### Verdict

**Ready to merge.** H1 is fixed the way it was asked, and I confirmed at object level that nothing in the helper or
its dependencies references a Media Foundation export; the new CI step links the exe and would fail on an `mfplat`
import (its selftest proves the check works). M6 (a, b), M7, L12, L16, L19 and L20 are fixed, and the reopen cannot
loop within a tick.

Before the H.264 rollouts (not before merge): M8 (the empty-output guard that M6 asked for), L21 (reopen budget), and
the hardware items, which still include the N edition start test and items 12 to 14. L22 to L25 are small and can go
with the next change.
