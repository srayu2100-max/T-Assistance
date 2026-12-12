//! Screen capture on macOS. ScreenCaptureKit (`sck.rs`, macOS 14 and later) is used when it exists; `CGDisplayCreateImage`
//! (deprecated in macOS 15) is used on older systems and whenever ScreenCaptureKit fails for a reason other than a
//! missing permission. Both need the Screen Recording permission, and the permission check below makes a missing grant
//! a clear, recoverable state.

use super::{cg, sck};
use crate::platform::*;

#[derive(Default)]
pub struct CgCapture {
    sck: sck::Sck,
}

fn infos(list: &[cg::Disp]) -> Vec<DisplayInfo> {
    list.iter()
        .enumerate()
        .map(|(i, d)| DisplayInfo {
            id: i as u16,
            name: if d.primary { "Main display".to_string() } else { format!("Display {}", i + 1) },
            // The position is in points, as mouse events need; the size is the pixels of the captured image.
            x: d.x,
            y: d.y,
            width: d.w_px,
            height: d.h_px,
            primary: d.primary,
        })
        .collect()
}

impl Capture for CgCapture {
    fn displays(&mut self) -> Result<Vec<DisplayInfo>, CaptureError> {
        let list = cg::displays();
        if list.is_empty() {
            return Err(CaptureError::NoDisplay);
        }
        Ok(infos(&list))
    }

    fn reset(&mut self) {
        self.sck.forget();
    }

    fn grab(&mut self, display: &DisplayInfo) -> Result<RawFrame, CaptureError> {
        if !cg::screen_recording_granted() {
            return Err(CaptureError::Permission);
        }
        let list = cg::displays();
        let d = list.get(display.id as usize).ok_or(CaptureError::NoDisplay)?;
        // ScreenCaptureKit where it has the screenshot call (macOS 14 and later); CoreGraphics before that, and when
        // ScreenCaptureKit fails (a frame lost is better than a stream lost).
        if sck::available() {
            match self.sck.grab(d.cg, d.w_px, d.h_px) {
                Ok((width, height, bgra)) => return Ok(RawFrame { width, height, bgra }),
                Err(sck::SckError::Permission) => return Err(CaptureError::Permission),
                Err(sck::SckError::Failed(_)) => {}
            }
        }
        match cg::grab(d.cg) {
            Ok((width, height, bgra)) => Ok(RawFrame { width, height, bgra }),
            Err(cg::GrabError::Format(m)) => Err(CaptureError::Failed(m)),
            Err(cg::GrabError::Failed) => Err(CaptureError::Failed("the screen could not be captured".into())),
        }
    }
}
