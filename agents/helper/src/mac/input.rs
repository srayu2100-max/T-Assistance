//! Input injection with `CGEventPost`. Keys are the physical key codes (`kVK_*`), so they do not depend on the layout;
//! typed text goes in as Unicode strings. Needs the Accessibility permission, checked before every event.
//! Nothing here logs an event (checklist 31).

use super::cg::{self, CGPoint};
use crate::keymap;
use crate::platform::*;
use std::time::{Duration, Instant};

#[derive(Default)]
pub struct CgInjector {
    keys: Vec<&'static keymap::Key>,
    /// DOM button numbers that are down.
    buttons: Vec<u8>,
    flags: u64,
    last: CGPoint,
    list: Option<(Instant, Vec<cg::Disp>)>,
}

fn modifier_flag(vk: u16) -> u64 {
    match vk {
        0x38 | 0x3C => cg::FLAG_SHIFT,
        0x3B | 0x3E => cg::FLAG_CTRL,
        0x3A | 0x3D => cg::FLAG_ALT,
        0x39 => cg::FLAG_CAPS,
        _ => 0,
    }
}

/// DOM `MouseEvent.button` (0 left, 1 middle, 2 right) to the CoreGraphics number (0 left, 1 right, 2 other).
fn cg_button(dom: u8) -> Option<u32> {
    match dom {
        0 => Some(0),
        1 => Some(2),
        2 => Some(1),
        _ => None,
    }
}

impl CgInjector {
    fn point(&mut self, display: &DisplayInfo, nx: u32, ny: u32) -> Option<CGPoint> {
        let stale = self.list.as_ref().map(|(t, _)| t.elapsed() > Duration::from_secs(1)).unwrap_or(true);
        if stale {
            self.list = Some((Instant::now(), cg::displays()));
        }
        let d = self.list.as_ref()?.1.get(display.id as usize)?;
        // Normalised 0..=65535 over the display, in points.
        let x = d.x as f64 + (nx as f64 / 65536.0) * d.w_pt as f64;
        let y = d.y as f64 + (ny as f64 / 65536.0) * d.h_pt as f64;
        Some(CGPoint { x, y })
    }

    fn mouse(&mut self, kind_for: impl Fn(u32) -> u32, button: u32, at: CGPoint) -> Result<(), InputError> {
        self.last = at;
        if cg::post_mouse(kind_for(button), at, button, self.flags) {
            Ok(())
        } else {
            Err(InputError::Failed("macOS did not accept the mouse event".into()))
        }
    }
}

impl Injector for CgInjector {
    fn inject(&mut self, ev: &InputEvent, display: &DisplayInfo) -> Result<(), InputError> {
        if !cg::accessibility_granted() {
            return Err(InputError::Permission);
        }
        match ev {
            InputEvent::MouseMove { x, y } => {
                let at = self.point(display, *x, *y).ok_or_else(|| InputError::Failed("the display is gone".into()))?;
                // With a button down the move is a drag, or many applications ignore it.
                let held = self.buttons.last().copied().and_then(cg_button);
                let (kind, button) = match held {
                    Some(0) => (cg::EV_LEFT_DRAGGED, 0),
                    Some(1) => (cg::EV_RIGHT_DRAGGED, 1),
                    Some(b) => (cg::EV_OTHER_DRAGGED, b),
                    None => (cg::EV_MOVED, 0),
                };
                self.mouse(|_| kind, button, at)
            }
            InputEvent::MouseButton { button, down, x, y } => {
                let b = cg_button(*button).ok_or_else(|| InputError::Failed("unknown mouse button".into()))?;
                let at = self.point(display, *x, *y).ok_or_else(|| InputError::Failed("the display is gone".into()))?;
                self.buttons.retain(|h| h != button);
                if *down {
                    self.buttons.push(*button);
                }
                let down = *down;
                self.mouse(
                    move |b| match (b, down) {
                        (0, true) => cg::EV_LEFT_DOWN,
                        (0, false) => cg::EV_LEFT_UP,
                        (1, true) => cg::EV_RIGHT_DOWN,
                        (1, false) => cg::EV_RIGHT_UP,
                        (_, true) => cg::EV_OTHER_DOWN,
                        (_, false) => cg::EV_OTHER_UP,
                    },
                    b,
                    at,
                )
            }
            InputEvent::Wheel { dx, dy } => {
                // The web's positive deltaY scrolls down and positive deltaX right; CoreGraphics is the opposite.
                if cg::post_scroll(-*dy, -*dx, self.flags) {
                    Ok(())
                } else {
                    Err(InputError::Failed("macOS did not accept the scroll event".into()))
                }
            }
            InputEvent::Key { code, down } => {
                let k = keymap::lookup(code).ok_or(InputError::UnknownKey)?;
                // F21 to F24, Print Screen, Scroll Lock and Pause do not exist on a Mac keyboard.
                let vk = k.mac.ok_or(InputError::UnknownKey)?;
                let m = modifier_flag(vk);
                if *down {
                    self.flags |= m;
                }
                let ok = cg::post_key(vk, *down, self.flags);
                if !*down {
                    self.flags &= !m;
                }
                if !ok {
                    return Err(InputError::Failed("macOS did not accept the key event".into()));
                }
                self.keys.retain(|h| h.code != k.code);
                if *down {
                    self.keys.push(k);
                }
                Ok(())
            }
            InputEvent::Text { text } => {
                let units: Vec<u16> = text.encode_utf16().collect();
                for chunk in units.chunks(20) {
                    if !cg::post_text(chunk, self.flags) {
                        return Err(InputError::Failed("macOS did not accept the text".into()));
                    }
                }
                Ok(())
            }
            InputEvent::Special { .. } => Err(InputError::Unsupported),
        }
    }

    fn release_all(&mut self) {
        let keys: Vec<_> = self.keys.drain(..).collect();
        for k in keys {
            if let Some(vk) = k.mac {
                self.flags &= !modifier_flag(vk);
                cg::post_key(vk, false, self.flags);
            }
        }
        let buttons: Vec<u8> = self.buttons.drain(..).collect();
        for b in buttons {
            if let Some(cb) = cg_button(b) {
                let kind = match cb {
                    0 => cg::EV_LEFT_UP,
                    1 => cg::EV_RIGHT_UP,
                    _ => cg::EV_OTHER_UP,
                };
                cg::post_mouse(kind, self.last, cb, self.flags);
            }
        }
        self.flags = 0;
    }
}
