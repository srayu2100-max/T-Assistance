use super::*;
use crate::proto::{encode_json, read_frame};
use std::io::Cursor;
use std::sync::mpsc::{Receiver, Sender};

// ---------------------------------------------------------------- test doubles

/// A writer whose bytes the test can read while the helper still runs.
#[derive(Clone, Default)]
struct SharedBuf(Arc<Mutex<Vec<u8>>>);

impl Write for SharedBuf {
    fn write(&mut self, b: &[u8]) -> std::io::Result<usize> {
        self.0.lock().unwrap().extend_from_slice(b);
        Ok(b.len())
    }
    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

impl SharedBuf {
    fn frames(&self) -> Vec<Frame> {
        let data = self.0.lock().unwrap().clone();
        let mut c = Cursor::new(data);
        let mut v = Vec::new();
        while let Ok(Some(f)) = read_frame(&mut c) {
            v.push(f);
        }
        v
    }
    fn json(&self) -> Vec<Value> {
        self.frames().into_iter().filter_map(|f| if let Frame::Json(b) = f { serde_json::from_slice(&b).ok() } else { None }).collect()
    }
    fn videos(&self) -> Vec<(VideoHeader, Vec<u8>)> {
        self.frames()
            .into_iter()
            .filter_map(|f| if let Frame::Video(b) = f { Some((VideoHeader::parse(&b).unwrap(), b[VIDEO_HEADER_BYTES..].to_vec())) } else { None })
            .collect()
    }
}

/// A reader fed by the test; EOF when the sender is dropped.
struct ChanReader {
    rx: Receiver<Vec<u8>>,
    cur: Cursor<Vec<u8>>,
}

impl Read for ChanReader {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        loop {
            let n = self.cur.read(buf)?;
            if n > 0 {
                return Ok(n);
            }
            match self.rx.recv() {
                Ok(v) => self.cur = Cursor::new(v),
                Err(_) => return Ok(0),
            }
        }
    }
}

#[derive(Default)]
struct Probe {
    injected: Mutex<Vec<InputEvent>>,
    released: AtomicU32,
    hidden: AtomicU32,
    grabs: AtomicU32,
    banner_shows: Mutex<Vec<(Vec<String>, Vec<ButtonSpec>)>>,
}

struct FakeCapture {
    probe: Arc<Probe>,
    moving: bool,
    fail: Option<CaptureError>,
    /// Grabs numbered from..to (counting from 0) fail with SecureDesktop.
    secure: Option<(u32, u32)>,
}
impl Capture for FakeCapture {
    fn displays(&mut self) -> Result<Vec<DisplayInfo>, CaptureError> {
        Ok(vec![DisplayInfo { id: 0, name: "Fake".into(), x: 0, y: 0, width: 640, height: 400, primary: true }])
    }
    fn grab(&mut self, _d: &DisplayInfo) -> Result<RawFrame, CaptureError> {
        let n = self.probe.grabs.fetch_add(1, Ordering::SeqCst);
        if let Some(e) = &self.fail {
            return Err(e.clone());
        }
        if self.secure.is_some_and(|(a, b)| n >= a && n < b) {
            return Err(CaptureError::SecureDesktop);
        }
        let shade = if self.moving { (n % 250) as u8 } else { 77 };
        Ok(RawFrame { width: 640, height: 400, bgra: vec![shade; 640 * 400 * 4] })
    }
}

struct FakeInjector(Arc<Probe>);
impl Injector for FakeInjector {
    fn inject(&mut self, ev: &InputEvent, _d: &DisplayInfo) -> Result<(), InputError> {
        if let InputEvent::Key { code, .. } = ev {
            if crate::keymap::lookup(code).is_none() {
                return Err(InputError::UnknownKey);
            }
        }
        self.0.injected.lock().unwrap().push(ev.clone());
        Ok(())
    }
    fn release_all(&mut self) {
        self.0.released.fetch_add(1, Ordering::SeqCst);
    }
}

struct FakeBanner {
    probe: Arc<Probe>,
    events: Sender<BannerEvent>,
    confirm: bool,
}
impl Banner for FakeBanner {
    fn show(&mut self, seq: u32, lines: &[String], buttons: &[ButtonSpec]) -> Result<(), String> {
        self.probe.banner_shows.lock().unwrap().push((lines.to_vec(), buttons.to_vec()));
        if self.confirm {
            self.events.send(BannerEvent::Shown(seq)).unwrap();
        }
        Ok(())
    }
    fn hide(&mut self) {
        self.probe.hidden.fetch_add(1, Ordering::SeqCst);
    }
}

struct FakePerms(PermState);
impl Perms for FakePerms {
    fn check(&mut self, _k: PermKind) -> PermState {
        self.0
    }
    fn request(&mut self, _k: PermKind) -> PermState {
        PermState::Asking
    }
}

struct Opts {
    confirm_banner: bool,
    moving: bool,
    screen: PermState,
    capture_error: Option<CaptureError>,
    secure: Option<(u32, u32)>,
    h264: bool,
}
impl Default for Opts {
    fn default() -> Self {
        Opts { confirm_banner: true, moving: true, screen: PermState::Granted, capture_error: None, secure: None, h264: false }
    }
}

struct Rig {
    to_helper: Option<Sender<Vec<u8>>>,
    out: SharedBuf,
    probe: Arc<Probe>,
    events: Arc<Mutex<Option<Sender<BannerEvent>>>>,
    thread: Option<JoinHandle<Result<(), ProtoError>>>,
}

fn wait<F: FnMut() -> bool>(what: &str, mut f: F) {
    let end = Instant::now() + Duration::from_secs(5);
    while Instant::now() < end {
        if f() {
            return;
        }
        thread::sleep(Duration::from_millis(5));
    }
    panic!("timed out waiting for {what}");
}

impl Rig {
    fn start(o: Opts) -> Rig {
        let (tx, rx) = mpsc::channel();
        let out = SharedBuf::default();
        let probe = Arc::new(Probe::default());
        let events: Arc<Mutex<Option<Sender<BannerEvent>>>> = Arc::new(Mutex::new(None));
        let (p2, e2, o_out) = (probe.clone(), events.clone(), out.clone());
        let thread = thread::spawn(move || {
            let mut reader = ChanReader { rx, cur: Cursor::new(Vec::new()) };
            run(&mut reader, o_out, move |helper_tx| {
                *e2.lock().unwrap() = Some(helper_tx.clone());
                Platform {
                    h264: if o.h264 { crate::encode::test_h264_provider() } else { None },
                    name: "linux",
                    capture: Box::new(FakeCapture { probe: p2.clone(), moving: o.moving, fail: o.capture_error, secure: o.secure }),
                    injector: Box::new(FakeInjector(p2.clone())),
                    banner: Box::new(FakeBanner { probe: p2.clone(), events: helper_tx, confirm: o.confirm_banner }),
                    perms: Box::new(FakePerms(o.screen)),
                    encoders: vec!["jpeg"],
                    features: vec!["screen"],
                }
            })
        });
        wait("the platform", || events.lock().unwrap().is_some());
        Rig { to_helper: Some(tx), out, probe, events, thread: Some(thread) }
    }

    fn send(&self, v: Value) {
        // The helper may already have exited (for example after a bad version).
        let _ = self.to_helper.as_ref().unwrap().send(encode_json(&serde_json::to_vec(&v).unwrap()).unwrap());
    }
    fn fire(&self, e: BannerEvent) {
        self.events.lock().unwrap().as_ref().unwrap().send(e).unwrap();
    }
    fn has(&self, t: &str) -> bool {
        self.out.json().iter().any(|m| m["t"] == t)
    }
    fn last_error(&self) -> Option<String> {
        self.out.json().iter().rev().find(|m| m["t"] == "error").map(|m| m["code"].as_str().unwrap().to_string())
    }
    /// Closes stdin and waits for the helper to finish.
    fn finish(mut self) -> (SharedBuf, Arc<Probe>) {
        drop(self.to_helper.take());
        self.thread.take().unwrap().join().unwrap().unwrap();
        (self.out.clone(), self.probe.clone())
    }
    fn hello(&self) {
        self.send(json!({"t":"hello","version":1}));
        wait("hello", || self.has("hello"));
    }
    fn show_banner(&self) {
        self.send(json!({"t":"banner.show","lines":["Right now: Alex is viewing your screen"],"buttons":[{"name":"stop","label":"Stop"},{"name":"chat","label":"Chat with IT"}]}));
    }
    fn start_capture(&self, fps: u32) {
        self.send(json!({"t":"capture.start","display":0,"fps":fps,"maxWidth":320,"codecs":["h264","jpeg"]}));
    }
}

// ------------------------------------------------------------------- tests

#[test]
fn handshake_displays_and_unsupported() {
    let r = Rig::start(Opts::default());
    r.send(json!({"t":"hello","version":1}));
    r.send(json!({"t":"displays"}));
    r.send(json!({"t":"presence"}));
    r.send(json!({"t":"nonsense"}));
    r.send(json!({"x":1}));
    let (out, _) = r.finish();
    let m = out.json();
    assert_eq!(m[0]["t"], "hello");
    assert_eq!(m[0]["version"], 1);
    assert_eq!(m[0]["encoders"], json!(["jpeg"]));
    assert_eq!(m[1]["t"], "displays");
    assert_eq!(m[1]["list"][0]["width"], 640);
    assert_eq!(m[2]["code"], "unsupported");
    assert_eq!(m[3]["code"], "bad_message");
    assert_eq!(m[4]["code"], "bad_message");
}

#[test]
fn wrong_protocol_version_stops_the_helper() {
    let r = Rig::start(Opts::default());
    r.send(json!({"t":"hello","version":99}));
    r.send(json!({"t":"displays"}));
    let (out, _) = r.finish();
    let m = out.json();
    assert_eq!(m.len(), 1);
    assert_eq!(m[0]["code"], "version");
}

#[test]
fn exits_cleanly_when_stdin_closes_and_fails_on_a_cut_frame() {
    let (out, probe) = Rig::start(Opts::default()).finish();
    assert!(out.frames().is_empty());
    assert!(probe.hidden.load(Ordering::SeqCst) >= 1, "the banner is removed when the helper ends");

    let r = Rig::start(Opts::default());
    let mut cut = encode_json(b"{\"t\":\"displays\"}").unwrap();
    cut.pop();
    r.to_helper.as_ref().unwrap().send(cut).unwrap();
    let Rig { to_helper, thread, .. } = r;
    drop(to_helper);
    assert!(thread.unwrap().join().unwrap().is_err());
}

#[test]
fn video_from_the_agent_and_bad_json_are_refused() {
    let r = Rig::start(Opts::default());
    r.to_helper.as_ref().unwrap().send(encode_json(b"not json").unwrap()).unwrap();
    r.to_helper.as_ref().unwrap().send(proto::encode(proto::KIND_VIDEO, &[0u8; 16]).unwrap()).unwrap();
    r.send(json!({"t":"displays"}));
    let (out, _) = r.finish();
    let m = out.json();
    assert_eq!(m.len(), 2, "bad json, then the video error ends the loop");
    assert!(m.iter().all(|x| x["t"] == "error"));
}

#[test]
fn nothing_is_captured_until_the_banner_is_confirmed() {
    let r = Rig::start(Opts { confirm_banner: false, ..Opts::default() });
    r.hello();
    r.start_capture(30);
    wait("banner_required", || r.last_error().as_deref() == Some("banner_required"));
    // Asked for, but the OS never confirms it: still refused.
    r.show_banner();
    r.start_capture(30);
    wait("second refusal", || r.out.json().iter().filter(|m| m["code"] == "banner_required").count() == 2);
    // A confirmation arrives: now it works.
    r.fire(BannerEvent::Shown(0));
    wait("banner.shown", || r.has("banner.shown"));
    r.start_capture(30);
    wait("capture.started", || r.has("capture.started"));
    let (out, probe) = r.finish();
    assert_eq!(probe.banner_shows.lock().unwrap().len(), 1);
    assert!(!out.videos().is_empty());
}

#[test]
fn frames_are_valid_jpeg_with_the_declared_header_and_stop_ends_cleanly() {
    let r = Rig::start(Opts::default());
    r.hello();
    r.show_banner();
    wait("banner.shown", || r.has("banner.shown"));
    r.start_capture(30);
    wait("5 frames", || r.out.videos().len() >= 5);
    r.send(json!({"t":"capture.stop"}));
    wait("capture.stopped", || r.has("capture.stopped"));
    let (out, _) = r.finish();
    let started = out.json().into_iter().find(|m| m["t"] == "capture.started").unwrap();
    assert_eq!((started["width"].as_u64(), started["height"].as_u64(), started["codec"].as_str()), (Some(320), Some(200), Some("jpeg")));
    let stopped = out.json().into_iter().find(|m| m["t"] == "capture.stopped").unwrap();
    assert_eq!(stopped["reason"], "requested");
    let videos = out.videos();
    for (i, (h, data)) in videos.iter().enumerate() {
        assert_eq!((h.codec, h.flags, h.display, h.width, h.height), (CODEC_JPEG, FLAG_KEYFRAME, 0, 320, 200));
        assert_eq!(h.seq, i as u32, "sequence numbers count up from 0");
        assert_eq!(&data[..2], &[0xff, 0xd8]);
    }
    // Nothing follows capture.stopped.
    let frames = out.frames();
    let stop_at = frames.iter().position(|f| matches!(f, Frame::Json(b) if String::from_utf8_lossy(b).contains("capture.stopped"))).unwrap();
    assert!(frames[stop_at + 1..].iter().all(|f| matches!(f, Frame::Json(_))), "no video after capture.stopped");
}

#[test]
fn an_unchanged_screen_is_not_resent_until_a_keyframe_is_asked_for() {
    let r = Rig::start(Opts { moving: false, ..Opts::default() });
    r.hello();
    r.show_banner();
    wait("banner.shown", || r.has("banner.shown"));
    r.start_capture(30);
    wait("first frame", || r.out.videos().len() == 1);
    let g0 = r.probe.grabs.load(Ordering::SeqCst);
    wait("more grabs", || r.probe.grabs.load(Ordering::SeqCst) >= g0 + 5);
    assert_eq!(r.out.videos().len(), 1, "no change, no frame");
    r.send(json!({"t":"capture.keyframe"}));
    wait("forced frame", || r.out.videos().len() == 2);
    r.finish();
}

#[test]
fn losing_the_banner_stops_capture_releases_input_and_tells_the_agent() {
    let r = Rig::start(Opts::default());
    r.hello();
    r.show_banner();
    wait("banner.shown", || r.has("banner.shown"));
    r.start_capture(30);
    wait("a frame", || !r.out.videos().is_empty());
    let released = r.probe.released.load(Ordering::SeqCst);
    r.fire(BannerEvent::Closed);
    wait("banner.closed", || r.has("banner.closed"));
    wait("capture.stopped", || r.has("capture.stopped"));
    assert!(r.probe.released.load(Ordering::SeqCst) > released, "held keys are released");
    let (out, _) = r.finish();
    let frames = out.frames();
    let stopped = frames.iter().position(|f| matches!(f, Frame::Json(b) if String::from_utf8_lossy(b).contains("capture.stopped"))).unwrap();
    assert!(frames[stopped + 1..].iter().all(|f| matches!(f, Frame::Json(_))));
    assert!(out.json().iter().any(|m| m["t"] == "capture.stopped" && m["reason"] == "banner"));
    // After the loss nothing starts again without a new banner.
    let r2 = Rig::start(Opts::default());
    r2.hello();
    r2.show_banner();
    wait("shown", || r2.has("banner.shown"));
    r2.fire(BannerEvent::Closed);
    wait("closed", || r2.has("banner.closed"));
    r2.start_capture(10);
    wait("refusal", || r2.last_error().as_deref() == Some("banner_required"));
    r2.finish();
}

#[test]
fn requested_hide_stops_capture_without_reporting_a_loss() {
    let r = Rig::start(Opts::default());
    r.hello();
    r.show_banner();
    wait("shown", || r.has("banner.shown"));
    r.start_capture(30);
    wait("a frame", || !r.out.videos().is_empty());
    r.send(json!({"t":"banner.hide"}));
    wait("stopped", || r.has("capture.stopped"));
    let (out, probe) = r.finish();
    assert!(!out.json().iter().any(|m| m["t"] == "banner.closed"));
    assert!(probe.hidden.load(Ordering::SeqCst) >= 1);
}

#[test]
fn banner_buttons_are_forwarded_only_when_known_and_only_with_a_banner() {
    let r = Rig::start(Opts::default());
    r.hello();
    r.fire(BannerEvent::Button("stop".into()));
    r.show_banner();
    wait("shown", || r.has("banner.shown"));
    r.fire(BannerEvent::Button("format_disk".into()));
    r.fire(BannerEvent::Button("stop_control".into()));
    wait("button", || r.has("banner.button"));
    let (out, _) = r.finish();
    let buttons: Vec<String> = out.json().iter().filter(|m| m["t"] == "banner.button").map(|m| m["name"].as_str().unwrap().to_string()).collect();
    assert_eq!(buttons, vec!["stop_control".to_string()]);
}

#[test]
fn banner_show_is_validated_and_sanitised() {
    let r = Rig::start(Opts::default());
    r.hello();
    r.send(json!({"t":"banner.show","lines":[],"buttons":[]}));
    wait("empty refused", || r.last_error().as_deref() == Some("bad_message"));
    r.send(json!({"t":"banner.show","lines":["x"],"buttons":[{"name":"rm","label":"Remove everything"}]}));
    wait("unknown button refused", || r.out.json().iter().filter(|m| m["code"] == "bad_message").count() == 2);
    r.send(json!({"t":"banner.show","lines":["a\u{202e}b\nc\u{0007}"],"buttons":[]}));
    wait("shown", || r.has("banner.shown"));
    let (_, probe) = r.finish();
    let shows = probe.banner_shows.lock().unwrap();
    assert_eq!(shows.len(), 1);
    assert!(!shows[0].0[0].contains('\n') && !shows[0].0[0].contains('\u{7}'));
}

#[test]
fn permissions_are_reported_and_a_missing_one_blocks_capture() {
    let r = Rig::start(Opts { screen: PermState::Denied, ..Opts::default() });
    r.hello();
    r.send(json!({"t":"permission.check"}));
    wait("two permissions", || r.out.json().iter().filter(|m| m["t"] == "permission").count() == 2);
    r.send(json!({"t":"permission.request","kind":"accessibility"}));
    r.send(json!({"t":"permission.request","kind":"nonsense"}));
    r.show_banner();
    wait("shown", || r.has("banner.shown"));
    r.start_capture(10);
    wait("permission error", || r.last_error().as_deref() == Some("permission"));
    let (out, _) = r.finish();
    let perms: Vec<(String, String)> = out.json().iter().filter(|m| m["t"] == "permission").map(|m| (m["kind"].as_str().unwrap().into(), m["state"].as_str().unwrap().into())).collect();
    assert!(perms.contains(&("screen_recording".into(), "denied".into())));
    assert!(perms.contains(&("accessibility".into(), "asking".into())));
    assert!(out.json().iter().any(|m| m["code"] == "bad_message"));
    assert!(out.videos().is_empty());
}

#[test]
fn capture_start_is_checked() {
    let r = Rig::start(Opts::default());
    r.hello();
    r.show_banner();
    wait("shown", || r.has("banner.shown"));
    r.send(json!({"t":"capture.start","display":0,"fps":15}));
    wait("bad", || r.last_error().as_deref() == Some("bad_message"));
    r.send(json!({"t":"capture.start","display":0,"fps":15,"maxWidth":800,"codecs":["h264"]}));
    wait("no codec", || r.last_error().as_deref() == Some("no_codec"));
    r.send(json!({"t":"capture.start","display":7,"fps":15,"maxWidth":800,"codecs":["jpeg"]}));
    wait("no display", || r.last_error().as_deref() == Some("no_display"));
    r.send(json!({"t":"capture.start","display":0,"fps":15,"maxWidth":800,"codecs":["jpeg"]}));
    wait("started", || r.has("capture.started"));
    r.send(json!({"t":"capture.start","display":0,"fps":15,"maxWidth":800,"codecs":["jpeg"]}));
    wait("busy", || r.last_error().as_deref() == Some("busy"));
    r.finish();
}

#[test]
fn losing_the_screen_or_its_permission_ends_the_capture_with_a_reason() {
    for (err, reason) in [(CaptureError::Permission, "permission"), (CaptureError::NoDisplay, "display_lost"), (CaptureError::Failed("x".into()), "error")] {
        let r = Rig::start(Opts { capture_error: Some(err), ..Opts::default() });
        r.hello();
        r.show_banner();
        wait("shown", || r.has("banner.shown"));
        r.start_capture(30);
        wait("stopped", || r.has("capture.stopped"));
        let (out, _) = r.finish();
        assert!(out.json().iter().any(|m| m["t"] == "capture.stopped" && m["reason"] == reason), "{reason}");
        assert!(out.videos().is_empty());
    }
}

#[test]
fn input_needs_a_banner_and_a_viewed_screen_and_is_checked_again_here() {
    let r = Rig::start(Opts::default());
    r.hello();
    let key = json!({"t":"input","event":{"kind":"key","code":"KeyA","down":true}});
    r.send(key.clone());
    wait("banner_required", || r.last_error().as_deref() == Some("banner_required"));
    r.show_banner();
    wait("shown", || r.has("banner.shown"));
    thread::sleep(Duration::from_millis(1100)); // the helper's own limit of one error a second
    r.send(key.clone());
    wait("no_capture", || r.last_error().as_deref() == Some("no_capture"));
    r.start_capture(10);
    wait("started", || r.has("capture.started"));
    r.send(key);
    r.send(json!({"t":"input","event":{"kind":"mouse_move","x":65535,"y":0}}));
    r.send(json!({"t":"input","event":{"kind":"mouse_button","button":2,"down":true,"x":1,"y":2}}));
    r.send(json!({"t":"input","event":{"kind":"wheel","dx":0,"dy":-120}}));
    r.send(json!({"t":"input","event":{"kind":"text","text":"สวัสดี"}}));
    wait("five events", || r.probe.injected.lock().unwrap().len() == 5);
    // Wrong shapes are refused before they reach the injector.
    r.send(json!({"t":"input","event":{"kind":"mouse_move","x":65536,"y":0}}));
    r.send(json!({"t":"input","event":{"kind":"mouse_move","x":-1,"y":0}}));
    r.send(json!({"t":"input","event":{"kind":"mouse_button","button":3,"down":true,"x":0,"y":0}}));
    r.send(json!({"t":"input","event":{"kind":"key","code":"KeyA","down":true,"extra":1}}));
    r.send(json!({"t":"input"}));
    r.send(json!({"t":"input","event":{"kind":"key","code":"MetaLeft","down":true}}));
    let (out, probe) = r.finish();
    assert_eq!(probe.injected.lock().unwrap().len(), 5);
    assert!(out.json().iter().any(|m| m["code"] == "bad_message"));
}

#[test]
fn a_failing_injector_does_not_flood_the_agent_with_errors() {
    let r = Rig::start(Opts::default());
    r.hello();
    r.show_banner();
    wait("shown", || r.has("banner.shown"));
    r.start_capture(10);
    wait("started", || r.has("capture.started"));
    for _ in 0..100 {
        r.send(json!({"t":"input","event":{"kind":"key","code":"MetaLeft","down":true}}));
    }
    wait("one error", || r.last_error().as_deref() == Some("unknown_key"));
    let (out, _) = r.finish();
    assert_eq!(out.json().iter().filter(|m| m["code"] == "unknown_key").count(), 1);
}

#[test]
fn ending_while_capturing_stops_everything_before_the_helper_exits() {
    let r = Rig::start(Opts::default());
    r.hello();
    r.show_banner();
    wait("shown", || r.has("banner.shown"));
    r.start_capture(30);
    wait("frames", || r.out.videos().len() >= 2);
    let (out, probe) = r.finish();
    assert!(out.json().iter().any(|m| m["t"] == "capture.stopped"));
    assert!(probe.hidden.load(Ordering::SeqCst) >= 1);
    assert!(probe.released.load(Ordering::SeqCst) >= 1);
}

#[test]
fn rate_changes_apply_and_are_clamped() {
    let r = Rig::start(Opts::default());
    r.hello();
    r.show_banner();
    wait("shown", || r.has("banner.shown"));
    r.start_capture(1);
    wait("first frame", || r.out.videos().len() == 1);
    let n = r.out.videos().len();
    r.send(json!({"t":"capture.rate","fps":1000}));
    wait("faster", || r.out.videos().len() >= n + 5);
    r.finish();
}

#[test]
fn the_secure_desktop_pauses_frames_and_resumes_with_a_keyframe() {
    let r = Rig::start(Opts { moving: false, secure: Some((3, 8)), ..Opts::default() });
    r.hello();
    r.show_banner();
    wait("shown", || r.has("banner.shown"));
    r.start_capture(30);
    wait("active", || r.out.json().iter().any(|m| m["t"] == "secure_desktop" && m["active"] == true));
    wait("inactive", || r.out.json().iter().any(|m| m["t"] == "secure_desktop" && m["active"] == false));
    // The still screen had sent one frame; coming back from the secure desktop sends a fresh one at once.
    wait("a frame after the return", || r.out.videos().len() == 2);
    let (out, _) = r.finish();
    let states: Vec<bool> = out.json().iter().filter(|m| m["t"] == "secure_desktop").map(|m| m["active"].as_bool().unwrap()).collect();
    assert_eq!(states, vec![true, false], "each change is reported once");
}

#[test]
fn h264_is_offered_and_streamed_when_the_library_is_there_and_jpeg_otherwise() {
    let r = Rig::start(Opts { h264: true, ..Opts::default() });
    r.hello();
    r.show_banner();
    wait("banner.shown", || r.has("banner.shown"));
    r.start_capture(30);
    wait("6 frames", || r.out.videos().len() >= 6);
    r.send(json!({"t":"capture.keyframe"}));
    r.send(json!({"t":"capture.stop"}));
    wait("capture.stopped", || r.has("capture.stopped"));
    let (out, _) = r.finish();
    let m = out.json();
    assert_eq!(m[0]["encoders"], json!(["h264", "jpeg"]));
    let started = m.iter().find(|m| m["t"] == "capture.started").unwrap();
    assert_eq!((started["width"].as_u64(), started["height"].as_u64(), started["codec"].as_str()), (Some(320), Some(200), Some("h264")));
    let videos = out.videos();
    let (h0, d0) = &videos[0];
    assert_eq!((h0.codec, h0.flags, h0.width, h0.height), (crate::proto::CODEC_H264, FLAG_KEYFRAME, 320, 200));
    assert_eq!(&d0[..4], &[0, 0, 0, 1]);
    // the first access unit decodes to the announced size
    let mut dec = openh264::decoder::Decoder::new().unwrap();
    let pic = dec.decode(d0).unwrap().expect("a picture");
    use openh264::formats::YUVSource;
    assert_eq!(pic.dimensions(), (320, 200));
    // every unit is Annex B, flagged as a keyframe exactly when it holds an IDR slice
    for (h, d) in &videos {
        assert_eq!(h.codec, crate::proto::CODEC_H264);
        let idr = d.windows(5).any(|w| w[..4] == [0, 0, 0, 1] && w[4] & 0x1f == 5);
        assert_eq!(h.flags & FLAG_KEYFRAME != 0, idr);
    }
}

#[test]
fn h264_not_available_falls_back_to_jpeg_when_the_console_accepts_it() {
    let r = Rig::start(Opts::default());
    r.hello();
    r.show_banner();
    wait("banner.shown", || r.has("banner.shown"));
    r.start_capture(30);
    wait("capture.started", || r.has("capture.started"));
    let (out, _) = r.finish();
    assert_eq!(out.json().iter().find(|m| m["t"] == "capture.started").unwrap()["codec"], "jpeg");
}

#[test]
fn banner_shown_echoes_the_number_of_the_update() {
    let r = Rig::start(Opts::default());
    r.hello();
    r.send(json!({"t":"banner.show","seq":41,"lines":["Right now: Alex is viewing your screen"],"buttons":[{"name":"stop","label":"Stop"}]}));
    wait("shown 41", || r.out.json().iter().any(|m| m["t"] == "banner.shown" && m["seq"] == 41));
    r.send(json!({"t":"banner.show","seq":42,"lines":["Right now: Alex is controlling your screen"],"buttons":[{"name":"stop","label":"Stop"}]}));
    wait("shown 42", || r.out.json().iter().any(|m| m["t"] == "banner.shown" && m["seq"] == 42));
    r.finish();
}
