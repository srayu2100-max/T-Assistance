//! macOS implementation of the desk platform (design D1): CoreGraphics capture, `CGEventPost` input and an AppKit
//! banner panel. Compiled and type checked by `cargo check --target aarch64-apple-darwin`; behaviour on a real Mac
//! is listed in docs/design/v2-m1a-hw-checklist.md.

mod banner;
mod capture;
mod cg;
mod input;
pub mod presence;
mod sck;
mod ui;
mod vt;

pub use banner::run_main_loop;

use crate::platform::*;
use std::sync::mpsc::Sender;

struct MacPerms;
impl Perms for MacPerms {
    fn check(&mut self, k: PermKind) -> PermState {
        let ok = match k {
            PermKind::ScreenRecording => cg::screen_recording_granted(),
            PermKind::Accessibility => cg::accessibility_granted(),
        };
        if ok {
            PermState::Granted
        } else {
            PermState::Denied
        }
    }
    fn request(&mut self, k: PermKind) -> PermState {
        let ok = match k {
            PermKind::ScreenRecording => cg::request_screen_recording(),
            PermKind::Accessibility => cg::request_accessibility(),
        };
        // The system prompt is on screen; the person answers it in System Settings and then reopens the app.
        if ok {
            PermState::Granted
        } else {
            PermState::Asking
        }
    }
}

/// The macOS version this process runs on, checked against the minimum. (ScreenCaptureKit is linked strongly, so on
/// macOS older than 12.3 the system refuses to start the helper at all; `LSMinimumSystemVersion` in the app's plist
/// covers that. From 12.3 to 13.2 the helper starts and says why it will not work.)
fn os_unsupported() -> Option<String> {
    let v = objc2_foundation::NSProcessInfo::processInfo().operatingSystemVersion();
    macos_refusal((v.majorVersion as u64, v.minorVersion as u64, v.patchVersion as u64))
}

pub fn platform(events: Sender<BannerEvent>) -> Platform {
    Platform {
        name: "macos",
        capture: Box::new(capture::CgCapture::default()),
        injector: Box::new(input::CgInjector::default()),
        banner: Box::new(banner::PanelBanner::new(events)),
        perms: Box::new(MacPerms),
        ui: Box::new(ui::MacUi::default()),
        encoders: vec!["jpeg"],
        h264: std::sync::Arc::new(vt::VtFactory),
        unsupported: os_unsupported(),
        features: vec!["screen", "input", "banner", "permissions", "coregraphics"],
    }
}

/// `ta-helper tray` (the per-user LaunchAgent, Aqua sessions only): the menu bar item, with its text written to the help spool.
pub fn run_tray() -> std::process::ExitCode {
    let dir = std::path::PathBuf::from("/Library/Application Support/T-Assistance/help");
    // SAFETY: getuid has no preconditions.
    let uid = unsafe { libc::getuid() };
    let mut ui = ui::MacUi::default();
    let shown = crate::platform::Ui::tray(
        &mut ui,
        Box::new(move |text| {
            let _ = crate::help_spool::write_request(&dir, uid, &text);
        }),
    );
    if let Err(e) = shown {
        eprintln!("ta-helper tray: {e}");
        return std::process::ExitCode::from(1);
    }
    banner::run_main_loop()
}
