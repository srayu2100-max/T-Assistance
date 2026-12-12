//! macOS implementation of the desk platform (design D1): CoreGraphics capture, `CGEventPost` input and an AppKit
//! banner panel. Compiled and type checked by `cargo check --target aarch64-apple-darwin`; behaviour on a real Mac
//! is listed in docs/design/v2-m1a-hw-checklist.md.

mod banner;
mod capture;
mod cg;
mod input;
mod sck;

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

pub fn platform(events: Sender<BannerEvent>) -> Platform {
    Platform {
        name: "macos",
        capture: Box::new(capture::CgCapture::default()),
        injector: Box::new(input::CgInjector::default()),
        banner: Box::new(banner::PanelBanner::new(events)),
        perms: Box::new(MacPerms),
        encoders: vec!["jpeg"],
        h264: crate::encode::h264_provider(),
        features: vec!["screen", "input", "banner", "permissions", "coregraphics"],
    }
}
