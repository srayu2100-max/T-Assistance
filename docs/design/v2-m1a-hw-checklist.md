# M1-A: what must be verified on real hardware

Status of the M1-A build (agent side of screen view and remote control). Everything under "Automated" runs offline in
CI (`npm test`, `cargo test --workspace`). Everything under "Real hardware" has only been compiled
(`cargo check --target x86_64-pc-windows-gnu` and `--target aarch64-apple-darwin`), never run on that OS.

## Deviations from the design text

- Encoding: H.264 (Annex B, Constrained Baseline) from the OS encoder, as the design says (owner decision, M1-A
  re-review decision 3): Media Foundation on Windows (`win/mf.rs`), VideoToolbox on macOS (`mac/vt.rs`). No codec library
  is shipped, downloaded or loaded, so there is no licence or library-validation question. The Windows build uses
  Microsoft's synchronous software H.264 MFT; hardware encoders are asynchronous MFTs and are a measured follow-up (see
  the CPU item below). JPEG (pure Rust `jpeg-encoder`, not WIC/ImageIO) is the fallback where there is no OS encoder
  (Windows N editions, Linux, a failed open) and above 3840x2160. `hello` carries `h264Unavailable` with the reason,
  and the agent writes it to the employee's log as `h264_unavailable`.
- Windows capture is GDI `BitBlt`, not DXGI Desktop Duplication.
- macOS capture is ScreenCaptureKit (`SCScreenshotManager`, macOS 14 and later). Below 14 it uses
  `CGDisplayCreateImage` (works to macOS 13, deprecated in 15), and also when ScreenCaptureKit fails for one frame.
  The minimum is macOS 13.3 (owner decision 2): the helper answers `hello` on an older macOS with the error
  `os_unsupported` and a message naming both versions. ScreenCaptureKit is linked strongly, so on macOS before 12.3 the
  system itself refuses to start the helper; the app's `LSMinimumSystemVersion` 13.3 must catch that case (see below).
  The helper's own windows (the banner) are excluded from the capture filter explicitly, by application, in addition to
  `sharingType = none` (review M5).
- One viewer at a time. `screen.quality` changes the frame rate while capturing; the width applies at the next start.
- macOS `DisplayInfo` mixes units: `x`, `y` in points, `width`, `height` in pixels of the captured image.
- Not in this step (M1-B): the console UI, Talio embedding, and the Chrome end-to-end spec (acceptance items 4 and 5).

## Automated (offline)

Helper: banner gate (no frame or input without a confirmed banner), key table covers every allow-listed code,
JPEG encoder and scaling, capture loop on the synthetic source, input validation and error rate limit.
Agent: input gate (rate, coalescing, release on end), screen service, flow control, banner Stop revokes locally first,
audit order and content. Full stack over loopback WebRTC with a fake helper: frames byte-identical to fixtures
(H.264 and JPEG), SAS gating, control without consent dropped, 300 moves in a second.

## Real hardware: Windows 10 and Windows 11

1. JPEG frames from a 1080p and a 4K display reach the console; measure end-to-end latency (target under 300 ms on LAN)
   and CPU use of GDI capture at 5, 10 and 15 fps. Decide whether DXGI is needed.
2. One and two monitors; the display list order (primary first); picking the second display.
3. Display scaling 100 % and 150 % (DPI awareness): picture size and mouse position line up exactly.
4. `WDA_EXCLUDEFROMCAPTURE` on the banner: the banner is visible to the employee and absent from the captured frames.
   Confirm it also holds with GDI `BitBlt` (it is documented for DWM based capture). Windows 10 before 2004 shows a
   black box instead; record what happens.
5. Banner: always on top, never takes the keyboard focus, buttons work with one click, Stop ends capture and input in
   under 1 s, killing the helper process stops capture, moving it across monitors, with fullscreen video running.
6. UAC prompt and lock screen (secure desktop) while viewing: the stream pauses with a clear state, resumes by itself;
   in attended mode the view shows a message, not stale or black frames mistaken for a live screen.
7. UIPI: input into an elevated window is refused with the "runs as administrator" message, not silently ignored.
8. Keys by scan code with US, Thai, Lao and French layouts, AltGr combinations, dead keys; Caps Lock, Num Lock;
   Print Screen, Pause; held keys are released when control stops (including when the helper is killed mid press).
9. Typed text through `text` events: Thai, Lao, accented French, emoji, and an IME composition in progress.
10. Mouse: all three buttons, wheel (direction), horizontal wheel, drag, double click timing.
11. Helper under a standard user and under a standard user with the agent running elevated.
12. Windows N or KN edition without the Media Feature Pack, and Windows Server (with and without Media Foundation, and
    Server Core): `ta-helper.exe` starts, `hello` says why H.264 is unavailable ("Media Foundation is not installed
    ..."), and the stream is JPEG. (`mfplat.dll` is resolved at run time, review H1; CI checks the import table of the
    exe with `agents/scripts/check-win-imports.sh`, but only a real N edition proves the loader accepts it.)
13. Media Foundation encoder (review M7): the software MFT gives one output per input (the loop now drains until
    `NEED_MORE_INPUT` and handles a stream change, so confirm it never fires); a forced key frame comes out on the next
    frame; with the GOP size set to 5 x fps the periodic keyframe arrives without the force call; the latency of the
    picture after the last change on a still screen (is one frame held back?); the stderr lines "Media Foundation:
    ... failed" for any `ICodecAPI` setting this MFT refuses. Constrained Baseline accepted (else the log says Baseline).
14. Encoder failure mid-stream (review M6): change the display mode, or sleep and wake, while streaming H.264. The helper
    opens the encoder again once and the stream continues with a keyframe; if that fails, the capture ends with `error`.

## Real hardware: macOS (Apple silicon and Intel; 13, 14, 15)

1. Not compiled for Intel (`x86_64-apple-darwin` target was not installable here); build and run on an Intel Mac.
2. Screen Recording prompt: attributed to "T-Assistance Agent" (the helper must be signed and live inside the agent's
   app bundle, or the prompt names the wrong binary); the "denied" and "asking" states reach the console; after the
   employee enables it, the reopen-the-app flow works and capture then starts without another consent.
3. Accessibility prompt and its refusal message; input is refused until granted; granting while running.
4. macOS 15: the periodic Screen Recording re-confirmation prompt; what the helper reports when it appears; whether
   `CGDisplayCreateImage` still returns images; plan ScreenCaptureKit if not.
5. Pixel format of `CGDisplayCreateImage` on every machine: the helper accepts only 32 bpp little-endian (B, G, R, A)
   and reports "unexpected pixel format" otherwise; confirm none occurs (wide colour, HDR, external displays).
6. Retina: picture size, and mouse position exact on 1x and 2x displays and mixed setups; display arrangement with a
   display left of or above the main one (negative coordinates).
7. Banner: floating above full screen apps and on every Space, not focus stealing, not present in the captured
   frames (`sharingType = none`; check with the system screenshot tool and with the helper's own capture),
   buttons work, no Dock icon or menu bar item appears, miniaturise and close are reported as loss and stop capture.
8. Keys: all 118 allow-list codes except F21 to F24, Print Screen, Scroll Lock and Pause (refused on a Mac), with the US,
   Thai, Lao and French layouts; modifier chords (Shift, Control, Option) with mouse clicks; Caps Lock.
9. Text input with Unicode and IME; clicks and drags (left, right, middle: DOM 1 maps to CoreGraphics 2, DOM 2 to 1);
   scroll direction on a mouse and with natural scrolling on.
10. Secure input fields (password boxes) and the login window: what the view shows and whether input is dropped.
11. Stopping: Stop button and killing the helper release held keys and buttons.

## Added by the M1-A review (L2, M1, M2)

- L2: the banner must say "controlling" before the first click arrives (watch with a slow banner update).
- A full-screen video or another top-most window can cover the banner: play one, then start viewing.
- Windows 10 before 2004: `WDA_EXCLUDEFROMCAPTURE` is not available; the banner shows black in the capture.
- macOS ScreenCaptureKit: 14 and 15 (permission prompts, the re-confirmation, frame rate and CPU at 5, 10, 15 fps on
  Retina and external displays), 13 (CoreGraphics fallback), the next macOS beta; the banner is absent from the frames
  (`sharingType = none` must be honoured by ScreenCaptureKit); HDR displays (pixel format error message).
- H.264 from the OS encoder: Windows 10 and 11 on Intel, AMD and NVIDIA machines, and a VM or an N edition without the
  Media Feature Pack (must give JPEG, and the employee's log must show `h264_unavailable` with the reason); macOS on
  Apple silicon and Intel (VideoToolbox, including a Mac where it refuses a session). Check the decoded picture in the
  console, SPS and PPS before every keyframe, a keyframe within one frame of `screen.keyframe` (also right after the
  encoder skipped a frame), WAN bandwidth and latency with H.264 and with JPEG over a home-internet path, and 4K (a
  3840x2160 display uses H.264, 3840x2400 uses JPEG).
- Windows CPU: the software MFT at 1080p and 4K, 5, 10 and 15 fps, with the machine idle and with video playing.
  Decide whether the asynchronous hardware MFTs are needed.
- macOS version gate: on 12.7 and 13.0 to 13.2 the agent reports "needs macOS 13.3 or newer" with both versions and does
  not start the helper's screen service; a pkg or app on macOS 12.2 or older is refused by the system (needs
  `LSMinimumSystemVersion` 13.3 in the bundle, see below).
- macOS ScreenCaptureKit rate and CPU (review M5; the one-shot `SCScreenshotManager` call per frame was kept as is):
  measure frames per second and CPU at 5, 10 and 15 fps on a Retina built-in display, a 4K external display and two
  displays, on Apple silicon and Intel. Target: 10 fps sustained at Retina with the helper under 25 % of one core. If
  that is missed, move to `SCStream` (continuous, changed frames only) before the macOS rollout. Also confirm that the
  banner is absent from the frames now that its application is excluded, and that it stays absent when the banner is
  shown after capture started (the application list is read again within one second).

## Packaging notes (not in this branch)

- macOS app bundle plist: `LSMinimumSystemVersion` = `13.3`, and `MACOSX_DEPLOYMENT_TARGET=13.3` for the helper build.
  This branch has no bundle or installer: `scripts/package-agent.mjs` lives on `feature/agent-packages` and today builds a
  folder with a `.command` launcher, not an `.app`. Whoever adds the macOS `.app` or pkg there must set the key and add
  an installer check (refuse below 13.3 with a message).
- Nothing about OpenH264 is needed in any installer: no download step, no settings entry, no Cisco notice.

## Both

- Agent restarts the helper after a crash (up to the budget) and tells the console `screen.stopped` with reason
  `helper` after that; no frame is ever sent without the banner.
- Antivirus and EDR behaviour for a helper that captures the screen and injects input (code signing, notarisation).
