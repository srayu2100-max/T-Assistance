//! `ta-helper desk`: the stdio host (design 3.6). It speaks the frame protocol with the Node agent, owns the screen
//! capture loop, the input injector, the banner and the permission checks, and enforces the rules that must hold even
//! if the agent were wrong: no frame and no input unless the banner is confirmed visible (checklist 29), frames are
//! bounded, input is validated again.
//!
//! The helper opens no ports and makes no network calls. It exits when its stdin closes. Everything the OS provides
//! comes through `platform::Platform`, so this file is tested with fakes on any machine.

use crate::banner::{self, Effect, Gate};
use crate::encode;
use crate::h264::{self, H264Provider};
use crate::platform::*;
use crate::proto::{self, Frame, ProtoError, VideoHeader, CODEC_H264, CODEC_JPEG, FLAG_KEYFRAME, VIDEO_HEADER_BYTES};
use serde_json::{json, Value};
use std::io::{Read, Write};
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::mpsc::{self, Sender};
use std::sync::{Arc, Mutex, MutexGuard};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

/// Version of the frame protocol and message set. The agent refuses a helper with another number.
pub const PROTOCOL_VERSION: u32 = 1;

/// Messages the agent may send (design 3.6). Anything else is an `error`.
const KNOWN: &[&str] = &[
    "hello",
    "displays",
    "capture.start",
    "capture.stop",
    "capture.keyframe",
    "capture.rate",
    "input",
    "banner.show",
    "banner.hide",
    "consent.ask",
    "sas.ask",
    "file.ask",
    "permission.check",
    "permission.request",
    "presence",
    "tray.enable",
];

const MIN_FPS: u32 = 1;
const MAX_FPS: u32 = 30;
const MIN_WIDTH: u32 = 320;
const MAX_WIDTH: u32 = 3840;
const JPEG_QUALITY: u8 = 62;
/// An unchanged screen is still sent this often, so a viewer that joined late or lost a frame recovers.
const HEARTBEAT: Duration = Duration::from_secs(2);
const H264_KEY_INTERVAL: Duration = Duration::from_secs(5);
const MAX_BANNER_LINES: usize = 6;
const MAX_BANNER_BUTTONS: usize = 3;
const MAX_TEXT_CHARS: usize = 200;
const MAX_CAPS: usize = 16;
/// "Get help" text limit (design D6).
pub const MAX_HELP_CHARS: usize = 500;
/// The capability names the protocol knows; the consent dialog lists them in plain words.
const KNOWN_CAPS: &[&str] = &["view", "control", "chat", "sysinfo", "shell", "files_push", "files_pull", "files_manage", "registry_write", "elevated"];

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    // A panic in another thread must not turn into a second one here; the data is plain state.
    m.lock().unwrap_or_else(|e| e.into_inner())
}

/// Serialises everything the helper writes to the agent (the loop, the capture thread, the banner thread).
#[derive(Clone)]
struct Out {
    w: Arc<Mutex<Box<dyn Write + Send>>>,
}

impl Out {
    fn json(&self, v: &Value) -> Result<(), ProtoError> {
        let bytes = serde_json::to_vec(v).expect("serialisable");
        let mut w = lock(&self.w);
        proto::write_frame(&mut *w, proto::KIND_JSON, &bytes)
    }
    fn error(&self, code: &str, message: &str) -> Result<(), ProtoError> {
        self.json(&json!({ "t": "error", "code": code, "message": message }))
    }
}

struct Capturing {
    stop: Arc<AtomicBool>,
    fps: Arc<AtomicU32>,
    keyframe: Arc<AtomicBool>,
    thread: JoinHandle<()>,
    display: DisplayInfo,
}

struct Shared {
    gate: Mutex<Gate>,
    capture: Mutex<Box<dyn Capture>>,
    injector: Mutex<Box<dyn Injector>>,
}

struct Desk {
    out: Out,
    name: &'static str,
    encoders: Vec<&'static str>,
    h264: H264Provider,
    /// Why there is no H.264 encoder, asked once at start.
    h264_unavailable: Option<String>,
    unsupported: Option<String>,
    features: Vec<&'static str>,
    shared: Arc<Shared>,
    banner: Box<dyn Banner>,
    perms: Box<dyn Perms>,
    ui: Box<dyn Ui>,
    /// A consent or code dialog is open (one at a time: the agent asks, waits, then asks the next).
    dialog_open: Arc<AtomicBool>,
    tray_on: bool,
    running: Option<Capturing>,
    last_input_error: Option<Instant>,
}

fn str_field<'a>(m: &'a Value, k: &str) -> Option<&'a str> {
    m.get(k).and_then(Value::as_str)
}

/// Text that goes into the banner window: bounded, no control characters.
fn clean_text(s: &str) -> String {
    s.chars().filter(|c| !c.is_control()).take(MAX_TEXT_CHARS).collect()
}

impl Desk {
    /// What this helper can encode: H.264 first when the OS encoder is there, then what the platform offers.
    fn encoders(&self) -> Vec<&'static str> {
        let mut v = Vec::new();
        if self.h264_unavailable.is_none() {
            v.push("h264");
        }
        v.extend(self.encoders.iter().copied());
        v
    }

    fn handle(&mut self, msg: &Value) -> Result<bool, ProtoError> {
        let t = match str_field(msg, "t") {
            Some(t) => t,
            None => {
                self.out.error("bad_message", "a message needs a string field t")?;
                return Ok(true);
            }
        };
        if !KNOWN.contains(&t) {
            self.out.error("bad_message", "unknown message type")?;
            return Ok(true);
        }
        match t {
            "hello" => {
                if let Some(why) = &self.unsupported {
                    self.out.error("os_unsupported", &clean_text(why))?;
                    return Ok(false);
                }
                let want = msg.get("version").and_then(Value::as_u64);
                if want != Some(PROTOCOL_VERSION as u64) {
                    self.out.error("version", &format!("this helper speaks protocol {PROTOCOL_VERSION}"))?;
                    return Ok(false);
                }
                let mut hello = json!({
                    "t": "hello", "version": PROTOCOL_VERSION, "platform": self.name,
                    "encoders": self.encoders(), "features": self.features
                });
                // Why JPEG is the only codec, so the agent can log it (the person never sees a codec name).
                if let Some(why) = &self.h264_unavailable {
                    hello["h264Unavailable"] = json!(h264::reason_text(why));
                }
                self.out.json(&hello)?;
            }
            "displays" => self.displays()?,
            "capture.start" => self.capture_start(msg)?,
            "capture.stop" => self.capture_stop(),
            "capture.keyframe" => {
                if let Some(r) = &self.running {
                    r.keyframe.store(true, Ordering::SeqCst);
                }
            }
            "capture.rate" => {
                if let (Some(r), Some(fps)) = (&self.running, msg.get("fps").and_then(Value::as_u64)) {
                    r.fps.store((fps as u32).clamp(MIN_FPS, MAX_FPS), Ordering::SeqCst);
                }
            }
            "banner.show" => self.banner_show(msg)?,
            "banner.hide" => {
                // The banner goes away on request: nothing may be captured without it.
                self.capture_stop();
                lock(&self.shared.gate).hide_requested();
                lock(&self.shared.injector).release_all();
                self.banner.hide();
            }
            "input" => self.input(msg)?,
            "permission.check" => {
                for kind in [PermKind::ScreenRecording, PermKind::Accessibility] {
                    let state = self.perms.check(kind);
                    self.out.json(&json!({ "t": "permission", "kind": kind.name(), "state": state.name() }))?;
                }
            }
            "permission.request" => match str_field(msg, "kind").and_then(PermKind::parse) {
                Some(kind) => {
                    let state = self.perms.request(kind);
                    self.out.json(&json!({ "t": "permission", "kind": kind.name(), "state": state.name() }))?;
                }
                None => self.out.error("bad_message", "unknown permission kind")?,
            },
            "consent.ask" => self.consent_ask(msg)?,
            "sas.ask" => self.sas_ask(msg)?,
            "file.ask" => self.file_ask(msg)?,
            "presence" => {
                let p = self.ui.presence();
                let present = p.console_user.is_some() && !p.locked;
                self.out.json(&json!({ "t": "presence", "present": present, "locked": p.locked, "idleS": p.idle_s.unwrap_or(0), "user": p.console_user.unwrap_or_default() }))?;
            }
            "tray.enable" => self.tray_enable()?,
            _ => self.out.error("unsupported", &format!("{t} is not available in this helper build"))?,
        }
        Ok(true)
    }

    // ------------------------------------------------------------------ unattended dialogs (design 5.4, D6)

    /// One line for the dialog: name (account, company, department), every part cleaned and bounded.
    fn who(msg: &Value) -> Option<String> {
        let t = msg.get("technician")?;
        let name = clean_text(str_field(t, "displayName")?);
        if name.is_empty() {
            return None;
        }
        let extra: Vec<String> = ["account", "company", "department"].iter().filter_map(|k| str_field(t, k)).map(clean_text).filter(|s| !s.is_empty()).collect();
        Some(if extra.is_empty() { name } else { format!("{name} ({})", extra.join(", ")) })
    }

    fn consent_ask(&mut self, msg: &Value) -> Result<(), ProtoError> {
        let who = match Self::who(msg) {
            Some(w) => w,
            None => return self.out.error("bad_message", "consent.ask needs a technician"),
        };
        let caps: Vec<String> = match msg.get("caps").and_then(Value::as_array) {
            Some(a) if !a.is_empty() && a.len() <= MAX_CAPS && a.iter().all(|c| c.as_str().is_some_and(|c| KNOWN_CAPS.contains(&c))) => a.iter().filter_map(|c| c.as_str().map(str::to_string)).collect(),
            _ => return self.out.error("bad_message", "consent.ask needs a list of known capabilities"),
        };
        let reason = msg.get("reason").and_then(Value::as_str).map(|r| r.chars().filter(|c| !c.is_control() || *c == '\n').take(500).collect::<String>()).filter(|r| !r.is_empty());
        let secs = msg.get("timeoutS").and_then(Value::as_u64).unwrap_or(60).clamp(1, 600);
        let digits = msg.get("sasDigitsLength").and_then(Value::as_u64).unwrap_or(6).clamp(4, 8) as usize;
        if self.dialog_open.swap(true, Ordering::SeqCst) {
            return self.out.error("busy", "another dialog is open");
        }
        let (out, open, asked) = (self.out.clone(), self.dialog_open.clone(), caps.clone());
        self.ui.consent(
            ConsentRequest { technician: who, caps, reason, timeout: Duration::from_secs(secs), sas_digits: digits },
            Box::new(move |a| {
                open.store(false, Ordering::SeqCst);
                // Allowed grants exactly what was asked (all of it or none: the dialog lists it and has one Allow button).
                let granted = if a == ConsentAnswer::Allowed { json!(asked) } else { Value::Null };
                let _ = out.json(&json!({ "t": "consent.result", "granted": granted }));
            }),
        );
        Ok(())
    }

    fn file_ask(&mut self, msg: &Value) -> Result<(), ProtoError> {
        let who = match Self::who_name(msg) {
            Some(w) => w,
            None => return self.out.error("bad_message", "file.ask needs a technician"),
        };
        let path: String = match str_field(msg, "path") {
            Some(p) => clean_text(p).chars().take(1000).collect(),
            None => return self.out.error("bad_message", "file.ask needs a path"),
        };
        if path.is_empty() {
            return self.out.error("bad_message", "file.ask needs a path");
        }
        let id = match str_field(msg, "id") {
            Some(i) if !i.is_empty() && i.len() <= 64 && i.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_') => i.to_string(),
            _ => return self.out.error("bad_message", "file.ask needs an id"),
        };
        let size = msg.get("size").and_then(Value::as_u64);
        let secs = msg.get("timeoutS").and_then(Value::as_u64).unwrap_or(60).clamp(1, 600);
        if self.dialog_open.swap(true, Ordering::SeqCst) {
            return self.out.error("busy", "another dialog is open");
        }
        let (out, open) = (self.out.clone(), self.dialog_open.clone());
        self.ui.file(
            FileRequest { technician: who, path, size, timeout: Duration::from_secs(secs) },
            Box::new(move |a| {
                open.store(false, Ordering::SeqCst);
                let _ = out.json(&json!({ "t": "file.result", "id": id, "allowed": a == ConsentAnswer::Allowed }));
            }),
        );
        Ok(())
    }

    fn sas_ask(&mut self, msg: &Value) -> Result<(), ProtoError> {
        let who = match Self::who_name(msg) {
            Some(w) => w,
            None => return self.out.error("bad_message", "sas.ask needs a technician"),
        };
        let digits = msg.get("digits").and_then(Value::as_u64).unwrap_or(6).clamp(4, 8) as usize;
        let secs = msg.get("timeoutS").and_then(Value::as_u64).unwrap_or(120).clamp(1, 600);
        if self.dialog_open.swap(true, Ordering::SeqCst) {
            return self.out.error("busy", "another dialog is open");
        }
        let (out, open) = (self.out.clone(), self.dialog_open.clone());
        self.ui.sas(
            SasRequest { technician: who, digits, timeout: Duration::from_secs(secs) },
            Box::new(move |a| {
                open.store(false, Ordering::SeqCst);
                let _ = match a {
                    SasAnswer::Typed(d) if d.len() == digits && d.bytes().all(|b| b.is_ascii_digit()) => out.json(&json!({ "t": "sas.typed", "digits": d })),
                    _ => out.error("cancelled", "no code was entered"),
                };
            }),
        );
        Ok(())
    }

    fn who_name(msg: &Value) -> Option<String> {
        let name = clean_text(str_field(msg, "technician")?);
        if name.is_empty() {
            None
        } else {
            Some(name)
        }
    }

    fn tray_enable(&mut self) -> Result<(), ProtoError> {
        if self.tray_on {
            return Ok(());
        }
        let out = self.out.clone();
        // The problem text is the person's own words: bounded, no control characters except line breaks; nothing else leaves this process.
        let on_help = move |text: String| {
            let problem: String = text.chars().filter(|c| !c.is_control() || *c == '\n').take(MAX_HELP_CHARS).collect();
            let problem = problem.trim().to_string();
            if !problem.is_empty() {
                let _ = out.json(&json!({ "t": "help.request", "problem": problem }));
            }
        };
        match self.ui.tray(Box::new(on_help)) {
            Ok(()) => {
                self.tray_on = true;
                Ok(())
            }
            Err(e) => self.out.error("tray_unavailable", &clean_text(&e)),
        }
    }

    fn displays(&mut self) -> Result<(), ProtoError> {
        match lock(&self.shared.capture).displays() {
            Ok(list) => {
                let list: Vec<Value> =
                    list.iter().map(|d| json!({ "id": d.id, "name": clean_text(&d.name), "x": d.x, "y": d.y, "width": d.width, "height": d.height, "primary": d.primary })).collect();
                self.out.json(&json!({ "t": "displays", "list": list }))
            }
            Err(CaptureError::Permission) => self.out.error("permission", "screen recording is not allowed for this app"),
            Err(_) => self.out.error("capture_failed", "the list of screens could not be read"),
        }
    }

    fn banner_show(&mut self, msg: &Value) -> Result<(), ProtoError> {
        let lines: Vec<String> = msg.get("lines").and_then(Value::as_array).map(|a| a.iter().filter_map(Value::as_str).map(clean_text).take(MAX_BANNER_LINES).collect()).unwrap_or_default();
        let mut buttons = Vec::new();
        for b in msg.get("buttons").and_then(Value::as_array).into_iter().flatten().take(MAX_BANNER_BUTTONS) {
            match (str_field(b, "name"), str_field(b, "label")) {
                (Some(n), Some(l)) if banner::is_known_button(n) => buttons.push(ButtonSpec { name: n.to_string(), label: clean_text(l) }),
                _ => return self.out.error("bad_message", "a banner button needs a known name and a label"),
            }
        }
        if lines.is_empty() {
            return self.out.error("bad_message", "the banner needs at least one line");
        }
        // The agent numbers its updates and waits for its own number back (review L6). Absent means 0.
        let seq = msg.get("seq").and_then(Value::as_u64).filter(|s| *s <= u32::MAX as u64).unwrap_or(0) as u32;
        lock(&self.shared.gate).show_requested();
        if let Err(e) = self.banner.show(seq, &lines, &buttons) {
            lock(&self.shared.gate).hide_requested();
            self.out.error("banner_failed", &clean_text(&e))?;
        }
        Ok(())
    }

    fn capture_start(&mut self, msg: &Value) -> Result<(), ProtoError> {
        if self.running.is_some() {
            return self.out.error("busy", "a capture is already running");
        }
        if !lock(&self.shared.gate).may_stream() {
            return self.out.error("banner_required", "the banner is not visible; nothing is captured without it");
        }
        // Anything read before the banner existed (macOS: the application list) is read again for this capture.
        lock(&self.shared.capture).reset();
        let display_id = msg.get("display").and_then(Value::as_u64).filter(|d| *d <= 63);
        let fps = msg.get("fps").and_then(Value::as_u64).map(|f| (f as u32).clamp(MIN_FPS, MAX_FPS));
        let max_width = msg.get("maxWidth").and_then(Value::as_u64).map(|w| (w as u32).clamp(MIN_WIDTH, MAX_WIDTH));
        let codecs: Vec<&str> = msg.get("codecs").and_then(Value::as_array).map(|a| a.iter().filter_map(Value::as_str).collect()).unwrap_or_default();
        let (Some(display_id), Some(fps), Some(max_width)) = (display_id, fps, max_width) else {
            return self.out.error("bad_message", "capture.start needs display, fps and maxWidth");
        };
        if !codecs.contains(&"jpeg") && !codecs.contains(&"h264") {
            return self.out.error("no_codec", "this helper can encode H.264 and JPEG only");
        }
        if self.perms.check(PermKind::ScreenRecording) != PermState::Granted {
            self.out.json(&json!({ "t": "permission", "kind": "screen_recording", "state": "denied" }))?;
            return self.out.error("permission", "screen recording is not allowed for this app");
        }
        let display = match lock(&self.shared.capture).displays() {
            Ok(list) => list.into_iter().find(|d| d.id as u64 == display_id),
            Err(CaptureError::Permission) => return self.out.error("permission", "screen recording is not allowed for this app"),
            Err(_) => return self.out.error("capture_failed", "the list of screens could not be read"),
        };
        let Some(display) = display else {
            return self.out.error("no_display", "that screen does not exist");
        };
        // H.264 when it was asked for and an encoder opens at this size; JPEG, the fallback, when the console accepts it.
        let (mut w, mut h) = encode::target_size(display.width, display.height, max_width);
        let mut h264 = None;
        if codecs.contains(&"h264") {
            let (ew, eh) = h264::even(w, h);
            // A display beyond 3840x2160 (or one that fails to open) is JPEG; the probe is dropped at once.
            let probe = if self.h264_unavailable.is_none() { h264::open(&*self.h264, ew, eh, fps).ok() } else { None };
            if probe.is_some() {
                h264 = Some(self.h264.clone());
                (w, h) = (ew, eh);
            } else if !codecs.contains(&"jpeg") {
                return self.out.error("no_codec", "H.264 is not available here and the console did not accept JPEG");
            }
        }
        let codec_name = if h264.is_some() { "h264" } else { "jpeg" };
        self.out.json(&json!({ "t": "capture.started", "display": display.id, "width": w, "height": h, "fps": fps, "codec": codec_name }))?;

        let stop = Arc::new(AtomicBool::new(false));
        let fps_a = Arc::new(AtomicU32::new(fps));
        let key = Arc::new(AtomicBool::new(true));
        let job = CaptureJob { out: self.out.clone(), shared: self.shared.clone(), display: display.clone(), max_width, h264, stop: stop.clone(), fps: fps_a.clone(), keyframe: key.clone() };
        let thread = thread::Builder::new().name("capture".into()).spawn(move || job.run()).map_err(ProtoError::Io)?;
        self.running = Some(Capturing { stop, fps: fps_a, keyframe: key, thread, display });
        Ok(())
    }

    /// Stops the capture thread and waits for it; it sends `capture.stopped` itself as its last message.
    fn capture_stop(&mut self) {
        if let Some(r) = self.running.take() {
            r.stop.store(true, Ordering::SeqCst);
            let _ = r.thread.join();
        }
    }

    fn input(&mut self, msg: &Value) -> Result<(), ProtoError> {
        let ev: InputEvent = match msg.get("event").cloned().map(serde_json::from_value) {
            Some(Ok(e)) => e,
            _ => return self.out.error("bad_message", "the input event is not valid"),
        };
        if !coords_ok(&ev) {
            return self.out.error("bad_message", "input coordinates are out of range");
        }
        // The person must be able to see who is controlling their computer.
        if !lock(&self.shared.gate).may_stream() {
            return self.input_error("banner_required", "input is refused while the banner is not visible");
        }
        let Some(display) = self.running.as_ref().map(|r| r.display.clone()) else {
            return self.input_error("no_capture", "input needs a screen that is being viewed");
        };
        let result = lock(&self.shared.injector).inject(&ev, &display);
        match result {
            Ok(()) => Ok(()),
            Err(InputError::UnknownKey) => self.input_error("unknown_key", "that key is not available"),
            Err(InputError::Unsupported) => self.input_error("unsupported", "that input is not available here"),
            Err(InputError::Permission) => {
                self.out.json(&json!({ "t": "permission", "kind": "accessibility", "state": "denied" }))?;
                self.input_error("permission", "accessibility is not allowed for this app")
            }
            Err(InputError::Failed(m)) => self.input_error("input_failed", &clean_text(&m)),
        }
    }

    /// Input arrives at up to 250 events a second; a failing one must not answer with 250 errors a second.
    fn input_error(&mut self, code: &str, message: &str) -> Result<(), ProtoError> {
        let now = Instant::now();
        if self.last_input_error.is_some_and(|t| now.duration_since(t) < Duration::from_secs(1)) {
            return Ok(());
        }
        self.last_input_error = Some(now);
        self.out.error(code, message)
    }
}

fn coords_ok(ev: &InputEvent) -> bool {
    match ev {
        InputEvent::MouseMove { x, y } => *x <= 65535 && *y <= 65535,
        InputEvent::MouseButton { button, x, y, .. } => *button <= 2 && *x <= 65535 && *y <= 65535,
        _ => true,
    }
}

/// How long the encoder may deliver nothing but empty units (as a multiple of the frame rate in frames) before it counts
/// as wedged (review M8), and the shortest time between two reopens (review L21).
const EMPTY_SECONDS: u32 = 2;
const REOPEN_WINDOW: Duration = Duration::from_secs(30);

/// Decides when a misbehaving H.264 encoder is replaced and when the capture gives up. Pure: the caller passes the time.
#[derive(Default)]
struct EncoderGuard {
    /// Consecutive empty outputs.
    empty: u32,
    /// The last reopen was for empty output and no unit has come out since.
    empty_reopened: bool,
    last_reopen: Option<Instant>,
}

impl EncoderGuard {
    fn output(&mut self, empty: bool) {
        if empty {
            self.empty += 1;
        } else {
            self.empty = 0;
            self.empty_reopened = false;
        }
    }
    fn wedged(&self, fps: u32) -> bool {
        self.empty >= fps.max(1) * EMPTY_SECONDS
    }
    /// True when the encoder may be opened again now; records the reopen. At most one per window, and none for empty
    /// output when the encoder opened for that reason is still empty.
    fn may_reopen(&mut self, now: Instant, wedged: bool) -> bool {
        if wedged && self.empty_reopened {
            return false;
        }
        if self.last_reopen.is_some_and(|t| now.saturating_duration_since(t) < REOPEN_WINDOW) {
            return false;
        }
        self.last_reopen = Some(now);
        self.empty = 0;
        self.empty_reopened = wedged;
        true
    }
}

struct CaptureJob {
    out: Out,
    shared: Arc<Shared>,
    display: DisplayInfo,
    max_width: u32,
    h264: Option<H264Provider>,
    stop: Arc<AtomicBool>,
    fps: Arc<AtomicU32>,
    keyframe: Arc<AtomicBool>,
}

impl CaptureJob {
    fn run(self) {
        let reason = self.frames();
        let _ = self.out.json(&json!({ "t": "capture.stopped", "reason": reason }));
    }

    /// Returns why the loop ended.
    fn frames(&self) -> &'static str {
        let start = Instant::now();
        let mut seq: u32 = 0;
        let mut last_fp: Option<u64> = None;
        let mut last_sent = Instant::now() - HEARTBEAT;
        let mut failures = 0u32;
        let mut secure = false;
        let mut enc: Option<Box<dyn h264::H264Encoder>> = None;
        // A keyframe that was asked for stays wanted until one really goes out (the encoder may skip the frame).
        let mut need_key = false;
        let mut last_key = Instant::now();
        let mut guard = EncoderGuard::default();
        loop {
            if self.stop.load(Ordering::SeqCst) {
                return "requested";
            }
            let tick = Instant::now();
            if !lock(&self.shared.gate).may_stream() {
                return "banner";
            }
            let grabbed = lock(&self.shared.capture).grab(&self.display);
            match grabbed {
                Ok(frame) => {
                    failures = 0;
                    if secure {
                        secure = false;
                        let _ = self.out.json(&json!({ "t": "secure_desktop", "active": false }));
                        self.keyframe.store(true, Ordering::SeqCst);
                    }
                    let (mut w, mut h) = encode::target_size(frame.width, frame.height, self.max_width);
                    if self.h264.is_some() {
                        (w, h) = h264::even(w, h);
                    }
                    let frame = encode::scale(&frame, w, h);
                    let fp = encode::fingerprint(&frame);
                    need_key |= self.keyframe.swap(false, Ordering::SeqCst);
                    if need_key || last_fp != Some(fp) || last_sent.elapsed() >= HEARTBEAT {
                        let (codec, flags, data) = if let Some(provider) = &self.h264 {
                            let fps = self.fps.load(Ordering::SeqCst).clamp(MIN_FPS, MAX_FPS);
                            // A new size (the display changed) needs a new encoder and starts with a keyframe.
                            if enc.as_ref().map(|e| e.size()) != Some((w, h)) {
                                enc = h264::open(&**provider, w, h, fps).ok();
                                need_key = true;
                            }
                            // An unchanged screen is refreshed every few seconds with a keyframe, so a lost one heals.
                            let periodic = last_key.elapsed() >= H264_KEY_INTERVAL;
                            let Some(e) = enc.as_mut() else {
                                return "error";
                            };
                            let mut done = e.encode(&frame, need_key || periodic);
                            if let Ok((au, _)) = &done {
                                guard.output(au.is_empty());
                            }
                            let wedged = done.is_ok() && guard.wedged(fps);
                            if done.is_err() || wedged {
                                // An OS encoder can fail in the middle of a stream (sleep and wake, a GPU switch, a display
                                // mode change). Open a new one once and start it with a keyframe; if that fails too, the
                                // capture ends with an error (review M6; the owner's default, a switch to JPEG comes later).
                                // At most one reopen per REOPEN_WINDOW (review L21), and endless empty output counts as a failure
                                // (review M8); an encoder that is still empty after its reopen ends the capture.
                                if !guard.may_reopen(Instant::now(), wedged) {
                                    eprintln!("ta-helper desk: the H.264 encoder failed again; ending the capture");
                                    return "error";
                                }
                                eprintln!("ta-helper desk: the H.264 encoder {}; opening it again", if wedged { "keeps returning nothing" } else { "failed" });
                                drop(enc.take()); // release the failed encoder (its COM objects or session) before a new one is created
                                enc = h264::open(&**provider, w, h, fps).ok();
                                need_key = true;
                                let Some(e) = enc.as_mut() else {
                                    return "error";
                                };
                                done = e.encode(&frame, true);
                                if let Ok((au, _)) = &done {
                                    guard.output(au.is_empty());
                                }
                            }
                            let Ok((au, key)) = done else {
                                return "error";
                            };
                            if key {
                                last_key = Instant::now();
                                need_key = false;
                            }
                            (CODEC_H264, if key { FLAG_KEYFRAME } else { 0 }, au)
                        } else {
                            let Ok(jpeg) = encode::jpeg(&frame, JPEG_QUALITY) else {
                                return "error";
                            };
                            // Every JPEG is a keyframe.
                            need_key = false;
                            (CODEC_JPEG, FLAG_KEYFRAME, jpeg)
                        };
                        if data.is_empty() {
                            // The rate control skipped this frame: nothing to send, and the next tick tries again.
                            last_fp = Some(fp);
                        } else {
                            if data.len() > proto::SCREEN_MAX_FRAME_BYTES {
                                // Cannot happen for the sizes allowed above; refuse rather than split a frame the agent will drop.
                                return "error";
                            }
                            let header = VideoHeader { codec, flags, display: self.display.id, width: w as u16, height: h as u16, seq, ts: start.elapsed().as_millis() as u32 };
                            let mut payload = Vec::with_capacity(VIDEO_HEADER_BYTES + data.len());
                            payload.extend_from_slice(&header.to_bytes());
                            payload.extend_from_slice(&data);
                            // Hold the gate while writing: a frame is never written after the banner was lost.
                            let gate = lock(&self.shared.gate);
                            if !gate.may_stream() {
                                return "banner";
                            }
                            let sent = {
                                let mut w = lock(&self.out.w);
                                proto::write_frame(&mut *w, proto::KIND_VIDEO, &payload)
                            };
                            drop(gate);
                            if sent.is_err() {
                                return "error";
                            }
                            seq = seq.wrapping_add(1);
                            last_fp = Some(fp);
                            last_sent = Instant::now();
                        }
                    }
                }
                Err(CaptureError::SecureDesktop) => {
                    if !secure {
                        secure = true;
                        let _ = self.out.json(&json!({ "t": "secure_desktop", "active": true }));
                    }
                }
                Err(CaptureError::Permission) => return "permission",
                Err(CaptureError::NoDisplay) => return "display_lost",
                Err(CaptureError::Failed(_)) => {
                    failures += 1;
                    if failures >= 3 {
                        return "error";
                    }
                }
            }
            let interval = Duration::from_millis(1000 / self.fps.load(Ordering::SeqCst).clamp(MIN_FPS, MAX_FPS) as u64);
            while tick.elapsed() < interval {
                if self.stop.load(Ordering::SeqCst) {
                    break;
                }
                thread::sleep(Duration::from_millis(2).min(interval));
            }
        }
    }
}

/// Reacts to what the banner reports, on its own thread: it may fire at any moment, from any OS thread.
fn spawn_banner_events(rx: mpsc::Receiver<BannerEvent>, out: Out, shared: Arc<Shared>) {
    let _ = thread::Builder::new().name("banner-events".into()).spawn(move || {
        while let Ok(ev) = rx.recv() {
            let effect = lock(&shared.gate).on_event(&ev);
            let sent = match effect {
                Effect::None => Ok(()),
                Effect::Announce(seq) => out.json(&json!({ "t": "banner.shown", "seq": seq })),
                Effect::Lost => {
                    lock(&shared.injector).release_all();
                    out.json(&json!({ "t": "banner.closed" }))
                }
                Effect::Button => match &ev {
                    BannerEvent::Button(n) if banner::is_known_button(n) => out.json(&json!({ "t": "banner.button", "name": n })),
                    _ => Ok(()),
                },
            };
            if sent.is_err() {
                break;
            }
        }
    });
}

/// The main loop over any reader and writer (pipes in production, memory in tests). `make` builds the platform and
/// receives the sender that the banner uses to report events.
pub fn run<R, W, F>(r: &mut R, w: W, make: F) -> Result<(), ProtoError>
where
    R: Read,
    W: Write + Send + 'static,
    F: FnOnce(Sender<BannerEvent>) -> Platform,
{
    let (tx, rx) = mpsc::channel();
    let p = make(tx);
    let out = Out { w: Arc::new(Mutex::new(Box::new(w))) };
    let shared = Arc::new(Shared { gate: Mutex::new(Gate::default()), capture: Mutex::new(p.capture), injector: Mutex::new(p.injector) });
    spawn_banner_events(rx, out.clone(), shared.clone());
    let h264_unavailable = p.h264.availability().err();
    let mut desk = Desk { out, name: p.name, encoders: p.encoders, h264: p.h264, h264_unavailable, unsupported: p.unsupported, features: p.features, shared, banner: p.banner, perms: p.perms, ui: p.ui, dialog_open: Arc::new(AtomicBool::new(false)), tray_on: false, running: None, last_input_error: None };
    let result = pump(r, &mut desk);
    // The screen is not captured, no key stays pressed and no banner is left behind, whatever ended the loop.
    desk.capture_stop();
    lock(&desk.shared.injector).release_all();
    lock(&desk.shared.gate).hide_requested();
    desk.banner.hide();
    result
}

fn pump<R: Read>(r: &mut R, desk: &mut Desk) -> Result<(), ProtoError> {
    loop {
        match proto::read_frame(r)? {
            None => return Ok(()),
            Some(Frame::Video(_)) => {
                // The agent never sends video; a malformed peer is dropped.
                desk.out.error("bad_message", "video frames only travel from the helper to the agent")?;
                return Ok(());
            }
            Some(Frame::Json(bytes)) => {
                let msg: Value = match serde_json::from_slice(&bytes) {
                    Ok(v) => v,
                    Err(_) => {
                        desk.out.error("bad_message", "the message is not valid JSON")?;
                        continue;
                    }
                };
                if !desk.handle(&msg)? {
                    return Ok(());
                }
            }
        }
    }
}

#[cfg(test)]
mod tests;
