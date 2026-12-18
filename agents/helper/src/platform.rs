//! The seams between the platform independent desk loop and the operating system (design D1, M1).
//!
//! Everything the OS provides is behind a trait here, so the loop, the banner rules, the encoder and the key tables
//! are tested on any machine, and `cargo check --target ...` covers the Windows and macOS implementations.

// Some variants and fields are only produced by one platform implementation.
#![allow(dead_code)]

use serde::Deserialize;

/// One screen as the agent and console see it. `x` and `y` are the position in the desktop coordinate space.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DisplayInfo {
    pub id: u16,
    pub name: String,
    pub x: i32,
    pub y: i32,
    pub width: u32,
    pub height: u32,
    pub primary: bool,
}

/// Captured pixels, 4 bytes per pixel in B, G, R, A order (the layout both Windows GDI and CoreGraphics give).
#[derive(Debug, Clone)]
pub struct RawFrame {
    pub width: u32,
    pub height: u32,
    pub bgra: Vec<u8>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CaptureError {
    /// The permission is missing (macOS Screen Recording).
    Permission,
    /// The display is gone (unplugged, or a different index now).
    NoDisplay,
    /// Windows: the UAC prompt or the lock screen is on screen (the secure desktop), which a user process cannot
    /// capture. The stream stays open and resumes by itself.
    SecureDesktop,
    /// Anything else, with a short message that is safe to show.
    Failed(String),
}

pub trait Capture: Send {
    fn displays(&mut self) -> Result<Vec<DisplayInfo>, CaptureError>;
    fn grab(&mut self, display: &DisplayInfo) -> Result<RawFrame, CaptureError>;
    /// Called when a capture starts: forget anything read earlier that a new capture should read again (macOS: the list
    /// of applications, which may have been read before the banner existed).
    fn reset(&mut self) {}
}

/// An input event as the agent sends it (`packages/protocol` `InputEvent`, already normalised there).
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
pub enum InputEvent {
    MouseMove { x: u32, y: u32 },
    MouseButton { button: u8, down: bool, x: u32, y: u32 },
    Wheel { dx: i32, dy: i32 },
    Key { code: String, down: bool },
    Text { text: String },
    Special { key: String },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum InputError {
    /// The key code is not in the table for this platform.
    UnknownKey,
    /// The helper does not do this here (for example Ctrl+Alt+Del attended).
    Unsupported,
    /// macOS Accessibility has not been granted.
    Permission,
    Failed(String),
}

pub trait Injector: Send {
    /// `display` is the display being viewed: normalised coordinates 0..=65535 map onto it.
    fn inject(&mut self, ev: &InputEvent, display: &DisplayInfo) -> Result<(), InputError>;
    /// Release every key and mouse button this injector pressed and has not released.
    fn release_all(&mut self);
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ButtonSpec {
    pub name: String,
    pub label: String,
}

/// What the banner reports back. Delivered from any thread.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum BannerEvent {
    /// The window is on screen and visible with the text of update `seq` (the number the agent gave in `banner.show`).
    Shown(u32),
    /// The window was closed or hidden by anything other than `hide()`.
    Closed,
    Button(String),
}

pub trait Banner: Send {
    /// Create or update the always-on-top banner. `Shown(seq)` follows (also for an update) once it is visible with this text.
    fn show(&mut self, seq: u32, lines: &[String], buttons: &[ButtonSpec]) -> Result<(), String>;
    /// Remove it. No `Closed` event follows a requested hide.
    fn hide(&mut self);
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PermKind {
    ScreenRecording,
    Accessibility,
}

impl PermKind {
    pub fn name(self) -> &'static str {
        match self {
            PermKind::ScreenRecording => "screen_recording",
            PermKind::Accessibility => "accessibility",
        }
    }
    pub fn parse(s: &str) -> Option<PermKind> {
        match s {
            "screen_recording" => Some(PermKind::ScreenRecording),
            "accessibility" => Some(PermKind::Accessibility),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PermState {
    Granted,
    Denied,
    /// The system prompt was shown; the person has to answer it (and on macOS reopen the app).
    Asking,
}

impl PermState {
    pub fn name(self) -> &'static str {
        match self {
            PermState::Granted => "granted",
            PermState::Denied => "denied",
            PermState::Asking => "asking",
        }
    }
}

pub trait Perms: Send {
    fn check(&mut self, kind: PermKind) -> PermState;
    /// Ask the system to prompt. Never blocks on the person's answer.
    fn request(&mut self, kind: PermKind) -> PermState;
}

/// The consent dialog of an unattended `ask` (design 5.4): who wants to do what, and why.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ConsentRequest {
    /// One line: name, account, company, department (already cleaned).
    pub technician: String,
    /// What they ask for, in the protocol's capability names.
    pub caps: Vec<String>,
    pub reason: Option<String>,
    /// After this long with no answer the dialog closes and counts as "no".
    pub timeout: std::time::Duration,
    /// How many digits the person will have to type afterwards.
    pub sas_digits: usize,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ConsentAnswer {
    Allowed,
    Denied,
    TimedOut,
}

/// "May this file leave the computer?" (unattended `ask`, review L3): one file, as the person will see it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FileRequest {
    pub technician: String,
    /// The path as it will be read (the agent has already resolved it) and its size when known.
    pub path: String,
    pub size: Option<u64>,
    pub timeout: std::time::Duration,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SasRequest {
    pub technician: String,
    pub digits: usize,
    pub timeout: std::time::Duration,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SasAnswer {
    Typed(String),
    Cancelled,
}

/// The helper's own windows: the consent dialog, the security code entry, the "Get help" tray, and the presence reading.
/// Dialogs never block the desk loop: the answer comes through the callback, from any thread.
pub trait Ui: Send {
    fn consent(&mut self, r: ConsentRequest, done: Box<dyn FnOnce(ConsentAnswer) + Send>);
    fn sas(&mut self, r: SasRequest, done: Box<dyn FnOnce(SasAnswer) + Send>);
    /// Asks about one file. A system without a window answers "no".
    fn file(&mut self, _r: FileRequest, done: Box<dyn FnOnce(ConsentAnswer) + Send>) {
        done(ConsentAnswer::Denied);
    }
    /// Shows the tray icon with "Get help". `on_help` gets the problem text the person typed and sent.
    fn tray(&mut self, on_help: Box<dyn Fn(String) + Send + Sync>) -> Result<(), String>;
    fn presence(&mut self) -> crate::presence::PresenceInfo;
}

/// Everything the desk loop needs from the OS.
pub struct Platform {
    pub name: &'static str,
    pub capture: Box<dyn Capture>,
    pub injector: Box<dyn Injector>,
    pub banner: Box<dyn Banner>,
    pub perms: Box<dyn Perms>,
    pub ui: Box<dyn Ui>,
    pub encoders: Vec<&'static str>,
    /// The OS H.264 encoder (Media Foundation, VideoToolbox), or `NoH264` with the reason. The desk advertises `h264`
    /// only when `availability()` is Ok and says why in `hello` otherwise.
    pub h264: crate::h264::H264Provider,
    /// Set when this OS version is below the minimum (macOS 13.3): the helper answers `hello` with this text as an
    /// error and exits.
    pub unsupported: Option<String>,
    pub features: Vec<&'static str>,
}

/// The real platform for this build. Windows and macOS use their OS implementations. Any other system (Linux, for
/// development and tests) gets the synthetic source: a moving test pattern, a recording injector and a banner that
/// is always "visible". It is selected by the build target, never by a flag, so a production helper cannot be
/// switched into it.
pub fn native(events: std::sync::mpsc::Sender<BannerEvent>) -> Platform {
    #[cfg(windows)]
    {
        crate::win::platform(events)
    }
    #[cfg(target_os = "macos")]
    {
        crate::mac::platform(events)
    }
    #[cfg(not(any(windows, target_os = "macos")))]
    {
        crate::synthetic::platform(events)
    }
}

/// The oldest macOS this helper supports (design 8: WebCodecs H.264 and ScreenCaptureKit need it; the technician app
/// refuses older systems too). Below it the helper answers `hello` with an `os_unsupported` error.
pub const MIN_MACOS: (u64, u64, u64) = (13, 3, 0);

/// `None` when `version` (major, minor, patch) is supported, else the sentence to show.
pub fn macos_refusal(version: (u64, u64, u64)) -> Option<String> {
    if version >= MIN_MACOS {
        return None;
    }
    Some(format!(
        "T-Assistance needs macOS {}.{} or newer for screen sharing; this Mac has macOS {}.{}.{}. Update macOS to use it.",
        MIN_MACOS.0, MIN_MACOS.1, version.0, version.1, version.2
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn macos_below_13_3_is_refused_with_both_versions_in_the_message() {
        for v in [(12, 7, 6), (13, 0, 0), (13, 2, 1), (10, 15, 7)] {
            let m = macos_refusal(v).unwrap_or_else(|| panic!("{v:?} must be refused"));
            assert!(m.contains("macOS 13.3 or newer") && m.contains(&format!("{}.{}.{}", v.0, v.1, v.2)), "{m}");
        }
        for v in [(13, 3, 0), (13, 3, 1), (13, 4, 0), (14, 0, 0), (15, 2, 0)] {
            assert_eq!(macos_refusal(v), None, "{v:?}");
        }
    }
}
