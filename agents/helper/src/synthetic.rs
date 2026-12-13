//! The development and test platform: a moving test pattern for a screen, an injector that only checks and counts,
//! a banner that is always "visible", and permissions that are always granted. It is what `ta-helper desk` uses on
//! systems that are neither Windows nor macOS (the build target decides; there is no switch), so the whole pipeline
//! can run on a Linux development machine. The tests in `desk.rs` also build their own fakes on these traits.

use crate::keymap;
use crate::platform::*;
use std::sync::mpsc::Sender;

pub struct SyntheticCapture {
    pub width: u32,
    pub height: u32,
    tick: u32,
}

impl SyntheticCapture {
    pub fn new(width: u32, height: u32) -> Self {
        SyntheticCapture { width, height, tick: 0 }
    }
}

impl Capture for SyntheticCapture {
    fn displays(&mut self) -> Result<Vec<DisplayInfo>, CaptureError> {
        Ok(vec![DisplayInfo { id: 0, name: "Synthetic display".into(), x: 0, y: 0, width: self.width, height: self.height, primary: true }])
    }

    fn grab(&mut self, display: &DisplayInfo) -> Result<RawFrame, CaptureError> {
        if display.id != 0 {
            return Err(CaptureError::NoDisplay);
        }
        self.tick = self.tick.wrapping_add(1);
        let (w, h) = (self.width as usize, self.height as usize);
        let mut bgra = vec![255u8; w * h * 4];
        for y in 0..h {
            for x in 0..w {
                let o = (y * w + x) * 4;
                // Diagonal colour bands that move with the tick, so consecutive frames differ.
                let band = ((x + y) as u32 + self.tick * 4) / 8;
                bgra[o] = ((band * 40) % 256) as u8;
                bgra[o + 1] = (x * 255 / w.max(1)) as u8;
                bgra[o + 2] = (y * 255 / h.max(1)) as u8;
            }
        }
        Ok(RawFrame { width: self.width, height: self.height, bgra })
    }
}

/// Validates events against the key table and tracks what is held down; does nothing to the machine.
#[derive(Default)]
pub struct CheckingInjector {
    held: Vec<String>,
}

impl Injector for CheckingInjector {
    fn inject(&mut self, ev: &InputEvent, _display: &DisplayInfo) -> Result<(), InputError> {
        match ev {
            InputEvent::Key { code, down } => {
                keymap::lookup(code).ok_or(InputError::UnknownKey)?;
                self.held.retain(|c| c != code);
                if *down {
                    self.held.push(code.clone());
                }
                Ok(())
            }
            InputEvent::Special { .. } => Err(InputError::Unsupported),
            _ => Ok(()),
        }
    }
    fn release_all(&mut self) {
        self.held.clear();
    }
}

pub struct AlwaysVisibleBanner {
    events: Sender<BannerEvent>,
}

impl Banner for AlwaysVisibleBanner {
    fn show(&mut self, seq: u32, _lines: &[String], _buttons: &[ButtonSpec]) -> Result<(), String> {
        self.events.send(BannerEvent::Shown(seq)).map_err(|_| "the helper is shutting down".to_string())
    }
    fn hide(&mut self) {}
}

pub struct GrantedPerms;

impl Perms for GrantedPerms {
    fn check(&mut self, _kind: PermKind) -> PermState {
        PermState::Granted
    }
    fn request(&mut self, _kind: PermKind) -> PermState {
        PermState::Granted
    }
}

/// Development systems have no windows to ask with: every question is answered "no" (fail closed).
struct NoUi;
impl Ui for NoUi {
    fn consent(&mut self, _r: ConsentRequest, done: Box<dyn FnOnce(ConsentAnswer) + Send>) {
        done(ConsentAnswer::Denied);
    }
    fn sas(&mut self, _r: SasRequest, done: Box<dyn FnOnce(SasAnswer) + Send>) {
        done(SasAnswer::Cancelled);
    }
    fn tray(&mut self, _on_help: Box<dyn Fn(String) + Send + Sync>) -> Result<(), String> {
        Err("this system has no tray".into())
    }
    fn presence(&mut self) -> crate::presence::PresenceInfo {
        crate::presence::PresenceInfo::nobody()
    }
}

pub fn platform(events: Sender<BannerEvent>) -> Platform {
    Platform {
        name: "linux",
        capture: Box::new(SyntheticCapture::new(320, 200)),
        injector: Box::new(CheckingInjector::default()),
        banner: Box::new(AlwaysVisibleBanner { events }),
        perms: Box::new(GrantedPerms),
        ui: Box::new(NoUi),
        encoders: vec!["jpeg"],
        h264: std::sync::Arc::new(crate::h264::NoH264("Linux has no OS H.264 encoder (development build)".into())),
        unsupported: None,
        features: vec!["screen", "input", "banner", "permissions", "synthetic"],
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_pattern_moves_and_has_the_declared_size() {
        let mut c = SyntheticCapture::new(32, 16);
        let d = c.displays().unwrap().remove(0);
        let a = c.grab(&d).unwrap();
        let b = c.grab(&d).unwrap();
        assert_eq!((a.width, a.height, a.bgra.len()), (32, 16, 32 * 16 * 4));
        assert_ne!(a.bgra, b.bgra);
        let other = DisplayInfo { id: 3, ..d };
        assert_eq!(c.grab(&other).unwrap_err(), CaptureError::NoDisplay);
    }

    #[test]
    fn the_checking_injector_refuses_unknown_keys_and_special() {
        let mut i = CheckingInjector::default();
        let d = DisplayInfo { id: 0, name: String::new(), x: 0, y: 0, width: 10, height: 10, primary: true };
        assert!(i.inject(&InputEvent::Key { code: "KeyA".into(), down: true }, &d).is_ok());
        assert_eq!(i.inject(&InputEvent::Key { code: "MetaLeft".into(), down: true }, &d), Err(InputError::UnknownKey));
        assert_eq!(i.inject(&InputEvent::Special { key: "ctrl_alt_del".into() }, &d), Err(InputError::Unsupported));
    }
}
