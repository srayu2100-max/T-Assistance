//! The employee-visible banner on macOS (design D10): a small floating panel that says who is connected and what they
//! can do, with one-click buttons. It never takes the keyboard focus, is excluded from screen sharing and capture
//! (`sharingType = none`), and any way of making it go away other than `hide()` is reported as `Closed`, which stops
//! capture (checklist 29).
//!
//! AppKit must be used from the main thread. `desk` therefore runs on a second thread while the main thread runs the
//! application loop (`run_main_loop`); the `Banner` calls here only post work to the main queue.

use crate::platform::*;
use objc2::rc::Retained;
use objc2::runtime::ProtocolObject;
use objc2::{define_class, msg_send, sel, DefinedClass, MainThreadMarker, MainThreadOnly};
use objc2_app_kit::{
    NSApplication, NSApplicationActivationPolicy, NSBackingStoreType, NSBezelStyle, NSButton, NSPanel, NSTextField, NSWindowCollectionBehavior,
    NSWindowDelegate, NSWindowSharingType, NSWindowStyleMask,
};
use objc2_foundation::{NSNotification, NSObject, NSObjectProtocol, NSPoint, NSRect, NSSize, NSString};
use std::cell::RefCell;
use std::ffi::c_void;
use std::sync::mpsc::Sender;

extern "C" {
    static _dispatch_main_q: u8;
    fn dispatch_async_f(queue: *const u8, context: *mut c_void, work: extern "C" fn(*mut c_void));
}

type Job = Box<dyn FnOnce(MainThreadMarker) + Send>;

extern "C" fn run_job(ctx: *mut c_void) {
    // Only ever called by the main queue, so this is the main thread.
    let job: Box<Job> = unsafe { Box::from_raw(ctx as *mut Job) };
    if let Some(mtm) = MainThreadMarker::new() {
        (*job)(mtm);
    }
}

pub(super) fn on_main(job: impl FnOnce(MainThreadMarker) + Send + 'static) {
    let b: Box<Job> = Box::new(Box::new(job));
    unsafe { dispatch_async_f(&_dispatch_main_q as *const u8, Box::into_raw(b) as *mut c_void, run_job) };
}

/// Runs the application loop on the main thread until the process exits. Call it from `main` while `desk` runs on
/// another thread.
pub fn run_main_loop() -> ! {
    let mtm = MainThreadMarker::new().expect("the application loop must run on the main thread");
    let app = NSApplication::sharedApplication(mtm);
    // No Dock icon and no menu bar: the helper is background software whose only window is the banner.
    app.setActivationPolicy(NSApplicationActivationPolicy::Accessory);
    app.run();
    std::process::exit(0);
}

struct Ivars {
    events: Sender<BannerEvent>,
    /// Set while `hide()` is closing the panel, so that is not reported as a loss.
    hiding: std::cell::Cell<bool>,
}

define_class!(
    #[unsafe(super(NSObject))]
    #[thread_kind = MainThreadOnly]
    #[name = "TAssistBannerTarget"]
    #[ivars = Ivars]
    struct Target;

    unsafe impl NSObjectProtocol for Target {}

    unsafe impl NSWindowDelegate for Target {
        #[unsafe(method(windowWillClose:))]
        fn window_will_close(&self, _n: &NSNotification) {
            if !self.ivars().hiding.get() {
                let _ = self.ivars().events.send(BannerEvent::Closed);
            }
        }

        #[unsafe(method(windowDidMiniaturize:))]
        fn window_did_miniaturize(&self, _n: &NSNotification) {
            let _ = self.ivars().events.send(BannerEvent::Closed);
        }
    }

    impl Target {
        #[unsafe(method(clicked:))]
        fn clicked(&self, sender: &NSButton) {
            let i = sender.tag() as usize;
            let name = NAMES.with(|n| n.borrow().get(i).cloned());
            if let Some(name) = name {
                let _ = self.ivars().events.send(BannerEvent::Button(name));
            }
        }
    }
);

impl Target {
    fn new(mtm: MainThreadMarker, events: Sender<BannerEvent>) -> Retained<Self> {
        let this = mtm.alloc::<Target>().set_ivars(Ivars { events, hiding: std::cell::Cell::new(false) });
        unsafe { msg_send![super(this), init] }
    }
}

struct Live {
    panel: Retained<NSPanel>,
    target: Retained<Target>,
}

thread_local! {
    static LIVE: RefCell<Option<Live>> = const { RefCell::new(None) };
    static NAMES: RefCell<Vec<String>> = const { RefCell::new(Vec::new()) };
}

const WIDTH: f64 = 440.0;
const MARGIN: f64 = 14.0;
const LINE_H: f64 = 20.0;
const BUTTON_H: f64 = 28.0;

fn build(mtm: MainThreadMarker, events: Sender<BannerEvent>) -> Live {
    let target = Target::new(mtm, events);
    let style = NSWindowStyleMask::Titled | NSWindowStyleMask::NonactivatingPanel;
    let panel = NSPanel::initWithContentRect_styleMask_backing_defer(mtm.alloc::<NSPanel>(), NSRect::new(NSPoint::new(40.0, 40.0), NSSize::new(WIDTH, 100.0)), style, NSBackingStoreType::Buffered, false);
    panel.setTitle(&NSString::from_str("T-Assistance"));
    // Above normal windows and the menu bar, on every Space, and never the key window.
    panel.setLevel(25);
    panel.setFloatingPanel(true);
    panel.setBecomesKeyOnlyIfNeeded(true);
    panel.setHidesOnDeactivate(false);
    panel.setCollectionBehavior(NSWindowCollectionBehavior::CanJoinAllSpaces | NSWindowCollectionBehavior::Stationary | NSWindowCollectionBehavior::FullScreenAuxiliary);
    // Not part of screen sharing or screenshots: the technician sees the employee's screen, not the banner.
    panel.setSharingType(NSWindowSharingType::None);
    unsafe { panel.setReleasedWhenClosed(false) };
    panel.setDelegate(Some(ProtocolObject::from_ref(&*target)));
    Live { panel, target }
}

fn update(mtm: MainThreadMarker, events: &Sender<BannerEvent>, seq: u32, lines: Vec<String>, buttons: Vec<ButtonSpec>) {
    LIVE.with(|l| {
        let mut l = l.borrow_mut();
        if l.is_none() {
            *l = Some(build(mtm, events.clone()));
        }
        let live = l.as_ref().unwrap();
        let height = MARGIN * 2.0 + LINE_H * lines.len() as f64 + 10.0 + BUTTON_H;
        let content = live.panel.contentView().expect("a panel has a content view");
        // Replace the old labels and buttons.
        for v in content.subviews().iter() {
            v.removeFromSuperview();
        }
        live.panel.setContentSize(NSSize::new(WIDTH, height));
        let mut y = height - MARGIN - LINE_H;
        for line in &lines {
            let label = NSTextField::labelWithString(&NSString::from_str(line), mtm);
            label.setFrame(NSRect::new(NSPoint::new(MARGIN, y), NSSize::new(WIDTH - 2.0 * MARGIN, LINE_H)));
            content.addSubview(&label);
            y -= LINE_H;
        }
        NAMES.with(|n| *n.borrow_mut() = buttons.iter().map(|b| b.name.clone()).collect());
        let mut x = MARGIN;
        for (i, b) in buttons.iter().enumerate() {
            let w = (b.label.chars().count() as f64 * 8.0 + 28.0).max(70.0);
            let btn = unsafe { NSButton::buttonWithTitle_target_action(&NSString::from_str(&b.label), Some(&*live.target), Some(sel!(clicked:)), mtm) };
            btn.setTag(i as isize);
            btn.setBezelStyle(NSBezelStyle::Push);
            btn.setFrame(NSRect::new(NSPoint::new(x, MARGIN), NSSize::new(w, BUTTON_H)));
            content.addSubview(&btn);
            x += w + 8.0;
        }
        live.panel.orderFrontRegardless();
        // `Shown(seq)` is sent from here, on the main thread, after the labels above have been replaced: the agent
        // treats the echoed number as proof that this text is on screen. Visible means on screen and not occluded; anything else is not a banner the employee can see.
        if live.panel.isVisible() {
            let _ = events.send(BannerEvent::Shown(seq));
        } else {
            let _ = events.send(BannerEvent::Closed);
        }
    });
}

fn hide(_mtm: MainThreadMarker) {
    LIVE.with(|l| {
        if let Some(live) = l.borrow_mut().take() {
            live.target.ivars().hiding.set(true);
            live.panel.setDelegate(None);
            live.panel.orderOut(None);
            live.panel.close();
        }
    });
}

pub struct PanelBanner {
    events: Sender<BannerEvent>,
}

impl PanelBanner {
    pub fn new(events: Sender<BannerEvent>) -> Self {
        PanelBanner { events }
    }
}

impl Banner for PanelBanner {
    fn show(&mut self, seq: u32, lines: &[String], buttons: &[ButtonSpec]) -> Result<(), String> {
        let (events, lines, buttons) = (self.events.clone(), lines.to_vec(), buttons.to_vec());
        on_main(move |mtm| update(mtm, &events.clone(), seq, lines, buttons));
        Ok(())
    }

    fn hide(&mut self) {
        on_main(hide);
    }
}
