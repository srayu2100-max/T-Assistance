//! Windows implementation of the desk platform (design D1): GDI capture, `SendInput`, a top-most banner window that
//! is excluded from capture. Compiled and type checked by `cargo check --target x86_64-pc-windows-gnu`; behaviour
//! on real Windows 10 and 11 is listed in docs/design/v2-m1a-hw-checklist.md.

mod banner;
mod capture;
mod input;
mod mf;
pub mod presence;
pub mod runas;
pub mod secure;
pub mod svc;
mod ui;

use crate::platform::*;
use std::sync::mpsc::Sender;

pub fn wide(s: &str) -> Vec<u16> {
    s.encode_utf16().chain(std::iter::once(0)).collect()
}

struct GrantedPerms;
impl Perms for GrantedPerms {
    fn check(&mut self, _k: PermKind) -> PermState {
        // Windows has no screen recording or accessibility prompt.
        PermState::Granted
    }
    fn request(&mut self, _k: PermKind) -> PermState {
        PermState::Granted
    }
}

pub fn platform(events: Sender<BannerEvent>) -> Platform {
    // Without this, a 150 % scaled display reports and captures a smaller, virtualised size.
    capture::make_dpi_aware();
    Platform {
        name: "windows",
        capture: Box::new(capture::GdiCapture::default()),
        injector: Box::new(input::SendInputInjector::default()),
        banner: Box::new(banner::WindowBanner::new(events)),
        perms: Box::new(GrantedPerms),
        ui: Box::new(ui::WinUi::default()),
        encoders: vec!["jpeg"],
        h264: std::sync::Arc::new(mf::MfFactory),
        unsupported: None,
        features: vec!["screen", "input", "banner", "permissions", "gdi"],
    }
}
