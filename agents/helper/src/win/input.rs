//! Input injection with `SendInput`. Keys are sent by scan code, so they are the physical keys whatever layout is
//! active (US, Thai, Lao, French, ...). Typed text is sent as Unicode characters, so IME and non-Latin text arrive
//! as typed. Nothing here logs an event (checklist 31).

use crate::keymap;
use crate::platform::*;
use std::mem::{size_of, zeroed};
use windows_sys::Win32::Foundation::{CloseHandle, HWND};
use windows_sys::Win32::Security::{GetTokenInformation, TokenElevation, TOKEN_ELEVATION, TOKEN_QUERY};
use windows_sys::Win32::System::Threading::{GetCurrentProcess, OpenProcess, OpenProcessToken, PROCESS_QUERY_LIMITED_INFORMATION};
use windows_sys::Win32::UI::Input::KeyboardAndMouse::*;
use windows_sys::Win32::UI::WindowsAndMessaging::{
    GetForegroundWindow, GetSystemMetrics, GetWindowThreadProcessId, SM_CXVIRTUALSCREEN, SM_CYVIRTUALSCREEN, SM_XVIRTUALSCREEN,
    SM_YVIRTUALSCREEN,
};

#[derive(Default)]
pub struct SendInputInjector {
    keys: Vec<&'static keymap::Key>,
    buttons: Vec<u8>,
    elevated_check: Option<(std::time::Instant, bool)>,
}

fn send(inputs: &[INPUT]) -> Result<(), InputError> {
    if inputs.is_empty() {
        return Ok(());
    }
    let n = unsafe { SendInput(inputs.len() as u32, inputs.as_ptr(), size_of::<INPUT>() as i32) };
    if n as usize == inputs.len() {
        Ok(())
    } else {
        Err(InputError::Failed("Windows did not accept the input".into()))
    }
}

fn kbd(vk: u16, scan: u16, flags: u32) -> INPUT {
    let mut i: INPUT = unsafe { zeroed() };
    i.r#type = INPUT_KEYBOARD;
    i.Anonymous.ki = KEYBDINPUT { wVk: vk, wScan: scan, dwFlags: flags, time: 0, dwExtraInfo: 0 };
    i
}

fn mouse(dx: i32, dy: i32, data: i32, flags: u32) -> INPUT {
    let mut i: INPUT = unsafe { zeroed() };
    i.r#type = INPUT_MOUSE;
    i.Anonymous.mi = MOUSEINPUT { dx, dy, mouseData: data as u32, dwFlags: flags, time: 0, dwExtraInfo: 0 };
    i
}

fn key_input(k: &keymap::Key, down: bool) -> INPUT {
    if k.code == "Pause" {
        // Pause has a scan code sequence that cannot be sent as a single code; use the virtual key.
        return kbd(k.win_vk, 0, if down { 0 } else { KEYEVENTF_KEYUP });
    }
    let mut flags = KEYEVENTF_SCANCODE;
    if k.win_ext {
        flags |= KEYEVENTF_EXTENDEDKEY;
    }
    if !down {
        flags |= KEYEVENTF_KEYUP;
    }
    kbd(0, k.win_scan, flags)
}

/// Normalised 0..=65535 on the display to normalised 0..=65535 on the whole virtual desktop.
fn to_virtual(d: &DisplayInfo, nx: u32, ny: u32) -> (i32, i32) {
    unsafe {
        let (vx, vy) = (GetSystemMetrics(SM_XVIRTUALSCREEN), GetSystemMetrics(SM_YVIRTUALSCREEN));
        let (vw, vh) = (GetSystemMetrics(SM_CXVIRTUALSCREEN).max(1), GetSystemMetrics(SM_CYVIRTUALSCREEN).max(1));
        let px = d.x as i64 + (nx as i64 * d.width as i64) / 65536;
        let py = d.y as i64 + (ny as i64 * d.height as i64) / 65536;
        let ax = ((px - vx as i64) * 65535 / (vw as i64 - 1).max(1)).clamp(0, 65535);
        let ay = ((py - vy as i64) * 65535 / (vh as i64 - 1).max(1)).clamp(0, 65535);
        (ax as i32, ay as i32)
    }
}

fn is_elevated(h: windows_sys::Win32::Foundation::HANDLE) -> bool {
    unsafe {
        let mut token = std::ptr::null_mut();
        if OpenProcessToken(h, TOKEN_QUERY, &mut token) == 0 {
            return false;
        }
        let mut e: TOKEN_ELEVATION = zeroed();
        let mut len = 0u32;
        let ok = GetTokenInformation(token, TokenElevation, &mut e as *mut _ as *mut _, size_of::<TOKEN_ELEVATION>() as u32, &mut len);
        CloseHandle(token);
        ok != 0 && e.TokenIsElevated != 0
    }
}

/// UIPI: a process that is not elevated cannot send input into an elevated window; Windows drops it silently.
fn foreground_is_elevated_over_us() -> bool {
    unsafe {
        if is_elevated(GetCurrentProcess()) {
            return false;
        }
        let w: HWND = GetForegroundWindow();
        if w.is_null() {
            return false;
        }
        let mut pid = 0u32;
        GetWindowThreadProcessId(w, &mut pid);
        if pid == 0 {
            return false;
        }
        let p = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
        if p.is_null() {
            // Cannot even be opened: it is a higher-integrity process.
            return true;
        }
        let e = is_elevated(p);
        CloseHandle(p);
        e
    }
}

impl SendInputInjector {
    fn blocked_by_uipi(&mut self) -> bool {
        let now = std::time::Instant::now();
        match self.elevated_check {
            Some((t, v)) if now.duration_since(t) < std::time::Duration::from_millis(500) => v,
            _ => {
                let v = foreground_is_elevated_over_us();
                self.elevated_check = Some((now, v));
                v
            }
        }
    }
}

impl Injector for SendInputInjector {
    fn inject(&mut self, ev: &InputEvent, display: &DisplayInfo) -> Result<(), InputError> {
        if self.blocked_by_uipi() {
            return Err(InputError::Failed("that window runs as administrator; Windows blocks remote input into it".into()));
        }
        match ev {
            InputEvent::MouseMove { x, y } => {
                let (ax, ay) = to_virtual(display, *x, *y);
                send(&[mouse(ax, ay, 0, MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK)])
            }
            InputEvent::MouseButton { button, down, x, y } => {
                let (ax, ay) = to_virtual(display, *x, *y);
                let flag = match (button, down) {
                    (0, true) => MOUSEEVENTF_LEFTDOWN,
                    (0, false) => MOUSEEVENTF_LEFTUP,
                    (1, true) => MOUSEEVENTF_MIDDLEDOWN,
                    (1, false) => MOUSEEVENTF_MIDDLEUP,
                    (2, true) => MOUSEEVENTF_RIGHTDOWN,
                    (2, false) => MOUSEEVENTF_RIGHTUP,
                    _ => return Err(InputError::Failed("unknown mouse button".into())),
                };
                self.buttons.retain(|b| b != button);
                if *down {
                    self.buttons.push(*button);
                }
                send(&[mouse(ax, ay, 0, MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK), mouse(0, 0, 0, flag)])
            }
            InputEvent::Wheel { dx, dy } => {
                let mut v = Vec::new();
                if *dy != 0 {
                    // The web's positive deltaY scrolls down; Windows' positive wheel data scrolls up.
                    v.push(mouse(0, 0, -*dy, MOUSEEVENTF_WHEEL));
                }
                if *dx != 0 {
                    v.push(mouse(0, 0, *dx, MOUSEEVENTF_HWHEEL));
                }
                send(&v)
            }
            InputEvent::Key { code, down } => {
                let k = keymap::lookup(code).ok_or(InputError::UnknownKey)?;
                send(&[key_input(k, *down)])?;
                self.keys.retain(|h| h.code != k.code);
                if *down {
                    self.keys.push(k);
                }
                Ok(())
            }
            InputEvent::Text { text } => {
                let mut v = Vec::new();
                for unit in text.encode_utf16() {
                    v.push(kbd(0, unit, KEYEVENTF_UNICODE));
                    v.push(kbd(0, unit, KEYEVENTF_UNICODE | KEYEVENTF_KEYUP));
                }
                send(&v)
            }
            // Ctrl+Alt+Del needs SendSAS from a SYSTEM service on an unattended computer (M4).
            InputEvent::Special { .. } => Err(InputError::Unsupported),
        }
    }

    fn release_all(&mut self) {
        let mut v: Vec<INPUT> = self.keys.drain(..).map(|k| key_input(k, false)).collect();
        for b in self.buttons.drain(..) {
            let flag = match b {
                0 => MOUSEEVENTF_LEFTUP,
                1 => MOUSEEVENTF_MIDDLEUP,
                _ => MOUSEEVENTF_RIGHTUP,
            };
            v.push(mouse(0, 0, 0, flag));
        }
        let _ = send(&v);
    }
}
