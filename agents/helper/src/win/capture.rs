//! GDI screen capture: `BitBlt` from the screen device context into a DIB section. This is the design's fallback
//! path (D1); DXGI Desktop Duplication is the planned faster path and is not part of this step.

use crate::platform::*;
use std::ffi::c_void;
use std::mem::{size_of, zeroed};
use std::ptr::{null, null_mut};
use windows_sys::Win32::Foundation::{GetLastError, BOOL, LPARAM, RECT};
use windows_sys::Win32::Graphics::Gdi::*;
use windows_sys::Win32::System::StationsAndDesktops::{CloseDesktop, OpenInputDesktop, DESKTOP_READOBJECTS};
use windows_sys::Win32::UI::HiDpi::{SetProcessDpiAwarenessContext, DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2};

const MONITORINFOF_PRIMARY: u32 = 1;

pub fn make_dpi_aware() {
    unsafe {
        SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
    }
}

#[derive(Default)]
pub struct GdiCapture;

struct Monitor {
    rect: RECT,
    primary: bool,
    name: String,
}

unsafe extern "system" fn enum_proc(hmon: HMONITOR, _hdc: HDC, _rc: *mut RECT, lparam: LPARAM) -> BOOL {
    let list = &mut *(lparam as *mut Vec<Monitor>);
    let mut info: MONITORINFOEXW = zeroed();
    info.monitorInfo.cbSize = size_of::<MONITORINFOEXW>() as u32;
    if GetMonitorInfoW(hmon, &mut info as *mut MONITORINFOEXW as *mut MONITORINFO) != 0 {
        let end = info.szDevice.iter().position(|c| *c == 0).unwrap_or(info.szDevice.len());
        list.push(Monitor {
            rect: info.monitorInfo.rcMonitor,
            primary: info.monitorInfo.dwFlags & MONITORINFOF_PRIMARY != 0,
            name: String::from_utf16_lossy(&info.szDevice[..end]),
        });
    }
    1
}

fn monitors() -> Vec<Monitor> {
    let mut list: Vec<Monitor> = Vec::new();
    unsafe {
        EnumDisplayMonitors(null_mut(), null(), Some(enum_proc), &mut list as *mut Vec<Monitor> as LPARAM);
    }
    // The primary display is always id 0; the others follow left to right, top to bottom.
    list.sort_by_key(|m| (!m.primary, m.rect.left, m.rect.top));
    list
}

/// The secure desktop (UAC prompt, lock screen) belongs to another desktop object that a user process cannot open.
fn on_secure_desktop() -> bool {
    unsafe {
        let d = OpenInputDesktop(0, 0, DESKTOP_READOBJECTS);
        if d.is_null() {
            return true;
        }
        CloseDesktop(d);
        false
    }
}

impl Capture for GdiCapture {
    fn displays(&mut self) -> Result<Vec<DisplayInfo>, CaptureError> {
        Ok(monitors()
            .into_iter()
            .take(16)
            .enumerate()
            .map(|(i, m)| DisplayInfo {
                id: i as u16,
                name: format!("Display {}", i + 1),
                x: m.rect.left,
                y: m.rect.top,
                width: (m.rect.right - m.rect.left).max(1) as u32,
                height: (m.rect.bottom - m.rect.top).max(1) as u32,
                primary: m.primary,
            })
            .collect())
    }

    fn grab(&mut self, d: &DisplayInfo) -> Result<RawFrame, CaptureError> {
        if on_secure_desktop() {
            return Err(CaptureError::SecureDesktop);
        }
        // The display must still exist where we think it is.
        if !monitors().iter().any(|m| m.rect.left == d.x && m.rect.top == d.y) {
            return Err(CaptureError::NoDisplay);
        }
        let (w, h) = (d.width as i32, d.height as i32);
        unsafe {
            let screen = GetDC(null_mut());
            if screen.is_null() {
                return Err(CaptureError::Failed("no screen device context".into()));
            }
            let mem = CreateCompatibleDC(screen);
            let mut bmi: BITMAPINFO = zeroed();
            bmi.bmiHeader.biSize = size_of::<BITMAPINFOHEADER>() as u32;
            bmi.bmiHeader.biWidth = w;
            bmi.bmiHeader.biHeight = -h; // top-down
            bmi.bmiHeader.biPlanes = 1;
            bmi.bmiHeader.biBitCount = 32;
            bmi.bmiHeader.biCompression = BI_RGB;
            let mut bits: *mut c_void = null_mut();
            let bmp = CreateDIBSection(screen, &bmi, DIB_RGB_COLORS, &mut bits, null_mut(), 0);
            let result = if bmp.is_null() || bits.is_null() || mem.is_null() {
                Err(CaptureError::Failed("could not allocate the capture bitmap".into()))
            } else {
                let old = SelectObject(mem, bmp);
                // CAPTUREBLT includes layered windows (menus, tooltips).
                let ok = BitBlt(mem, 0, 0, w, h, screen, d.x, d.y, SRCCOPY | CAPTUREBLT);
                SelectObject(mem, old);
                if ok == 0 {
                    // A failed BitBlt while the secure desktop took over is not an error.
                    if on_secure_desktop() {
                        Err(CaptureError::SecureDesktop)
                    } else {
                        Err(CaptureError::Failed(format!("BitBlt failed ({})", GetLastError())))
                    }
                } else {
                    let len = (w as usize) * (h as usize) * 4;
                    let mut bgra = std::slice::from_raw_parts(bits as *const u8, len).to_vec();
                    for px in bgra.chunks_exact_mut(4) {
                        px[3] = 255;
                    }
                    Ok(RawFrame { width: d.width, height: d.height, bgra })
                }
            };
            if !bmp.is_null() {
                DeleteObject(bmp);
            }
            if !mem.is_null() {
                DeleteDC(mem);
            }
            ReleaseDC(null_mut(), screen);
            result
        }
    }
}
