//! The CoreGraphics / ApplicationServices calls the macOS helper makes, declared by hand. Every `unsafe` block in the
//! macOS module goes through the small wrappers at the bottom of this file.

#![allow(non_snake_case, non_upper_case_globals, dead_code)]

use std::ffi::c_void;

pub type CGDirectDisplayID = u32;
pub type CGImageRef = *mut c_void;
pub type CGEventRef = *mut c_void;
type CFTypeRef = *const c_void;
type CFDataRef = *const c_void;
type CGDataProviderRef = *mut c_void;
type CGDisplayModeRef = *mut c_void;
type CFDictionaryRef = *const c_void;
type CFStringRef = *const c_void;

#[repr(C)]
#[derive(Clone, Copy, Debug, Default)]
pub struct CGPoint {
    pub x: f64,
    pub y: f64,
}
#[repr(C)]
#[derive(Clone, Copy, Debug, Default)]
pub struct CGSize {
    pub width: f64,
    pub height: f64,
}
#[repr(C)]
#[derive(Clone, Copy, Debug, Default)]
pub struct CGRect {
    pub origin: CGPoint,
    pub size: CGSize,
}

#[link(name = "CoreGraphics", kind = "framework")]
extern "C" {
    fn CGGetActiveDisplayList(max: u32, out: *mut CGDirectDisplayID, count: *mut u32) -> i32;
    fn CGMainDisplayID() -> CGDirectDisplayID;
    fn CGDisplayBounds(id: CGDirectDisplayID) -> CGRect;
    fn CGDisplayCopyDisplayMode(id: CGDirectDisplayID) -> CGDisplayModeRef;
    fn CGDisplayModeGetPixelWidth(mode: CGDisplayModeRef) -> usize;
    fn CGDisplayModeGetPixelHeight(mode: CGDisplayModeRef) -> usize;
    fn CGDisplayModeRelease(mode: CGDisplayModeRef);
    fn CGDisplayCreateImage(id: CGDirectDisplayID) -> CGImageRef;
    fn CGImageGetWidth(i: CGImageRef) -> usize;
    fn CGImageGetHeight(i: CGImageRef) -> usize;
    fn CGImageGetBytesPerRow(i: CGImageRef) -> usize;
    fn CGImageGetBitsPerPixel(i: CGImageRef) -> usize;
    fn CGImageGetBitmapInfo(i: CGImageRef) -> u32;
    fn CGImageGetDataProvider(i: CGImageRef) -> CGDataProviderRef;
    fn CGImageRelease(i: CGImageRef);
    fn CGDataProviderCopyData(p: CGDataProviderRef) -> CFDataRef;
    fn CGPreflightScreenCaptureAccess() -> bool;
    fn CGRequestScreenCaptureAccess() -> bool;
    fn CGEventCreateKeyboardEvent(source: *const c_void, key: u16, down: bool) -> CGEventRef;
    fn CGEventCreateMouseEvent(source: *const c_void, kind: u32, at: CGPoint, button: u32) -> CGEventRef;
    fn CGEventCreateScrollWheelEvent2(source: *const c_void, units: u32, count: u32, w1: i32, w2: i32, w3: i32) -> CGEventRef;
    fn CGEventKeyboardSetUnicodeString(e: CGEventRef, len: usize, s: *const u16);
    fn CGEventSetFlags(e: CGEventRef, flags: u64);
    fn CGEventSetIntegerValueField(e: CGEventRef, field: u32, value: i64);
    fn CGEventPost(tap: u32, e: CGEventRef);
}

#[link(name = "CoreFoundation", kind = "framework")]
extern "C" {
    fn CFDataGetBytePtr(d: CFDataRef) -> *const u8;
    fn CFDataGetLength(d: CFDataRef) -> isize;
    fn CFRelease(o: CFTypeRef);
    fn CFDictionaryCreate(alloc: *const c_void, keys: *const CFTypeRef, values: *const CFTypeRef, n: isize, kcb: *const c_void, vcb: *const c_void) -> CFDictionaryRef;
    static kCFBooleanTrue: CFTypeRef;
    static kCFTypeDictionaryKeyCallBacks: u8;
    static kCFTypeDictionaryValueCallBacks: u8;
}

#[link(name = "ApplicationServices", kind = "framework")]
extern "C" {
    fn AXIsProcessTrusted() -> bool;
    fn AXIsProcessTrustedWithOptions(options: CFDictionaryRef) -> bool;
    static kAXTrustedCheckOptionPrompt: CFStringRef;
}

// ---------------------------------------------------------------- displays

#[derive(Debug, Clone, PartialEq)]
pub struct Disp {
    pub cg: CGDirectDisplayID,
    /// Global position and size in points (what mouse events use).
    pub x: i32,
    pub y: i32,
    pub w_pt: u32,
    pub h_pt: u32,
    /// Pixels of the display (what the captured image has; twice the points on a Retina display).
    pub w_px: u32,
    pub h_px: u32,
    pub primary: bool,
}

/// The active displays: the main display is index 0, the others follow left to right, top to bottom.
pub fn displays() -> Vec<Disp> {
    let mut ids = [0u32; 16];
    let mut n = 0u32;
    let rc = unsafe { CGGetActiveDisplayList(ids.len() as u32, ids.as_mut_ptr(), &mut n) };
    if rc != 0 {
        return Vec::new();
    }
    let main = unsafe { CGMainDisplayID() };
    let mut v: Vec<Disp> = ids[..(n as usize).min(ids.len())]
        .iter()
        .map(|&id| {
            let b = unsafe { CGDisplayBounds(id) };
            let (w_pt, h_pt) = (b.size.width.round().max(1.0) as u32, b.size.height.round().max(1.0) as u32);
            let (mut w_px, mut h_px) = (w_pt, h_pt);
            unsafe {
                let m = CGDisplayCopyDisplayMode(id);
                if !m.is_null() {
                    let (pw, ph) = (CGDisplayModeGetPixelWidth(m), CGDisplayModeGetPixelHeight(m));
                    if pw > 0 && ph > 0 {
                        w_px = pw as u32;
                        h_px = ph as u32;
                    }
                    CGDisplayModeRelease(m);
                }
            }
            Disp { cg: id, x: b.origin.x.round() as i32, y: b.origin.y.round() as i32, w_pt, h_pt, w_px, h_px, primary: id == main }
        })
        .collect();
    v.sort_by_key(|d| (!d.primary, d.x, d.y));
    v
}

pub enum GrabError {
    Failed,
    Format(String),
}

/// One screenshot as tightly packed B, G, R, A rows. CGDisplayCreateImage returns nothing without the Screen
/// Recording permission (macOS 10.15 and later), which the caller reports as a permission problem.
pub fn grab(id: CGDirectDisplayID) -> Result<(u32, u32, Vec<u8>), GrabError> {
    let img = unsafe { CGDisplayCreateImage(id) };
    if img.is_null() {
        return Err(GrabError::Failed);
    }
    unsafe { read_image(img, true) }
}

/// Copies the pixels of a `CGImage` as tightly packed B, G, R, A rows. With `release` the image is released after.
///
/// # Safety
/// `img` must be a valid `CGImageRef`.
pub unsafe fn read_image(img: CGImageRef, release: bool) -> Result<(u32, u32, Vec<u8>), GrabError> {
    {
        let (w, h, stride, bpp, info) = (CGImageGetWidth(img), CGImageGetHeight(img), CGImageGetBytesPerRow(img), CGImageGetBitsPerPixel(img), CGImageGetBitmapInfo(img));
        // 32 bits per pixel with 32-bit little-endian byte order (kCGBitmapByteOrder32Little) is B, G, R, A in memory.
        let little32 = info & 0x7000 == 0x2000;
        if bpp != 32 || !little32 || w == 0 || h == 0 || stride < w * 4 {
            if release {
                CGImageRelease(img);
            }
            return Err(GrabError::Format(format!("unexpected pixel format ({bpp} bpp, bitmap info {info:#x})")));
        }
        let data = CGDataProviderCopyData(CGImageGetDataProvider(img));
        if data.is_null() {
            if release {
                CGImageRelease(img);
            }
            return Err(GrabError::Failed);
        }
        let len = CFDataGetLength(data).max(0) as usize;
        let ptr = CFDataGetBytePtr(data);
        let mut out = Vec::new();
        if !ptr.is_null() && len >= stride * (h - 1) + w * 4 {
            let src = std::slice::from_raw_parts(ptr, len);
            out.reserve_exact(w * h * 4);
            for row in 0..h {
                out.extend_from_slice(&src[row * stride..row * stride + w * 4]);
            }
        }
        CFRelease(data);
        if release {
            CGImageRelease(img);
        }
        if out.is_empty() {
            return Err(GrabError::Failed);
        }
        Ok((w as u32, h as u32, out))
    }
}

// ------------------------------------------------------------- permissions

pub fn screen_recording_granted() -> bool {
    unsafe { CGPreflightScreenCaptureAccess() }
}

/// Shows the system prompt (once per app; later calls only return the state). Never waits for the answer.
pub fn request_screen_recording() -> bool {
    unsafe { CGRequestScreenCaptureAccess() }
}

pub fn accessibility_granted() -> bool {
    unsafe { AXIsProcessTrusted() }
}

pub fn request_accessibility() -> bool {
    unsafe {
        let keys = [kAXTrustedCheckOptionPrompt as CFTypeRef];
        let values = [kCFBooleanTrue];
        let d = CFDictionaryCreate(std::ptr::null(), keys.as_ptr(), values.as_ptr(), 1, &kCFTypeDictionaryKeyCallBacks as *const u8 as *const c_void, &kCFTypeDictionaryValueCallBacks as *const u8 as *const c_void);
        let r = AXIsProcessTrustedWithOptions(d);
        if !d.is_null() {
            CFRelease(d);
        }
        r
    }
}

// ------------------------------------------------------------------ events

pub const KCG_HID_EVENT_TAP: u32 = 0;
pub const EV_LEFT_DOWN: u32 = 1;
pub const EV_LEFT_UP: u32 = 2;
pub const EV_RIGHT_DOWN: u32 = 3;
pub const EV_RIGHT_UP: u32 = 4;
pub const EV_MOVED: u32 = 5;
pub const EV_LEFT_DRAGGED: u32 = 6;
pub const EV_RIGHT_DRAGGED: u32 = 7;
pub const EV_OTHER_DOWN: u32 = 25;
pub const EV_OTHER_UP: u32 = 26;
pub const EV_OTHER_DRAGGED: u32 = 27;
/// kCGMouseEventClickState
pub const FIELD_CLICK_STATE: u32 = 1;

pub const FLAG_CAPS: u64 = 0x0001_0000;
pub const FLAG_SHIFT: u64 = 0x0002_0000;
pub const FLAG_CTRL: u64 = 0x0004_0000;
pub const FLAG_ALT: u64 = 0x0008_0000;

fn post(e: CGEventRef, flags: u64) -> bool {
    if e.is_null() {
        return false;
    }
    unsafe {
        CGEventSetFlags(e, flags);
        CGEventPost(KCG_HID_EVENT_TAP, e);
        CFRelease(e as CFTypeRef);
    }
    true
}

pub fn post_key(vk: u16, down: bool, flags: u64) -> bool {
    post(unsafe { CGEventCreateKeyboardEvent(std::ptr::null(), vk, down) }, flags)
}

/// `button` is the CoreGraphics number (0 left, 1 right, 2 other).
pub fn post_mouse(kind: u32, at: CGPoint, button: u32, flags: u64) -> bool {
    let e = unsafe { CGEventCreateMouseEvent(std::ptr::null(), kind, at, button) };
    if !e.is_null() && matches!(kind, EV_LEFT_DOWN | EV_LEFT_UP | EV_RIGHT_DOWN | EV_RIGHT_UP | EV_OTHER_DOWN | EV_OTHER_UP) {
        unsafe { CGEventSetIntegerValueField(e, FIELD_CLICK_STATE, 1) };
    }
    post(e, flags)
}

/// Pixel units; positive `dy` scrolls up, positive `dx` scrolls left in CoreGraphics.
pub fn post_scroll(dy: i32, dx: i32, flags: u64) -> bool {
    post(unsafe { CGEventCreateScrollWheelEvent2(std::ptr::null(), 0, 2, dy, dx, 0) }, flags)
}

/// Types up to 20 UTF-16 units as one key press, whatever the keyboard layout.
pub fn post_text(units: &[u16], flags: u64) -> bool {
    let mut ok = true;
    for down in [true, false] {
        let e = unsafe { CGEventCreateKeyboardEvent(std::ptr::null(), 0, down) };
        if e.is_null() {
            ok = false;
            continue;
        }
        unsafe { CGEventKeyboardSetUnicodeString(e, units.len(), units.as_ptr()) };
        ok &= post(e, flags);
    }
    ok
}
