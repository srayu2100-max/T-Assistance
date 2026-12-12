//! Screen capture with ScreenCaptureKit (`SCScreenshotManager`, macOS 14 and later): the supported path on current
//! macOS, and the one that gets the system's own permission handling and, on macOS 15, its periodic re-confirmation.
//! Older systems keep using `CGDisplayCreateImage` (`capture.rs` chooses at run time).
//!
//! Blocks: ScreenCaptureKit answers on its own queue, so each call waits on a channel with a timeout.

use super::cg;
use block2::RcBlock;
use objc2::rc::Retained;
use objc2::runtime::AnyClass;
use objc2::AnyThread;
use objc2_core_graphics::CGImage;
use objc2_foundation::{NSArray, NSError};
use objc2_screen_capture_kit::{SCContentFilter, SCDisplay, SCRunningApplication, SCScreenshotManager, SCShareableContent, SCStreamConfiguration};
use std::sync::mpsc;
use std::time::{Duration, Instant};

const ANSWER_TIMEOUT: Duration = Duration::from_secs(3);
/// SCStreamErrorUserDeclined: the person has not allowed Screen Recording for this app.
const SC_STREAM_ERROR_USER_DECLINED: isize = -3801;
/// kCVPixelFormatType_32BGRA
const PIXEL_FORMAT_BGRA: u32 = 0x4247_5241;

/// True where the screenshot call exists (macOS 14 and later).
pub fn available() -> bool {
    AnyClass::get(c"SCScreenshotManager").is_some()
}

struct Sendable<T>(T);
// The objects here are only retained and handed to ScreenCaptureKit, which documents them as usable from any thread.
unsafe impl<T> Send for Sendable<T> {}

#[derive(Default)]
pub struct Sck {
    cache: Option<Cache>,
}

struct Cache {
    at: Instant,
    displays: Vec<(u32, Sendable<Retained<SCDisplay>>)>,
    /// This process as ScreenCaptureKit knows it. Excluding the application leaves out every window it owns, the
    /// banner included, also one that is created after the list was read. None while it owns no window.
    own: Option<Sendable<Retained<SCRunningApplication>>>,
}

/// Read again this soon when the list did not yet have our own application (the banner was not on screen yet).
const OWN_RETRY: Duration = Duration::from_secs(1);

#[derive(Debug)]
#[allow(dead_code)]
pub enum SckError {
    /// The system refused: Screen Recording is not allowed for this app.
    Permission,
    Failed(String),
}

fn shareable() -> Result<Cache, SckError> {
    let (tx, rx) = mpsc::channel::<Result<Cache, Option<isize>>>();
    let block = RcBlock::new(move |content: *mut SCShareableContent, err: *mut NSError| {
        let out = if content.is_null() {
            // Safety: when not null, the system passes a valid error for the duration of the call.
            Err(if err.is_null() { None } else { Some(unsafe { (*err).code() }) })
        } else {
            // Safety: the system passes a valid object for the duration of the call.
            let list: Retained<NSArray<SCDisplay>> = unsafe { (*content).displays() };
            let apps: Retained<NSArray<SCRunningApplication>> = unsafe { (*content).applications() };
            let me = std::process::id() as i32;
            let own = apps.iter().find(|a| unsafe { a.processID() } == me).map(Sendable);
            Ok(Cache { at: Instant::now(), displays: list.iter().map(|d| (unsafe { d.displayID() }, Sendable(d))).collect(), own })
        };
        let _ = tx.send(out);
    });
    unsafe { SCShareableContent::getShareableContentWithCompletionHandler(&block) };
    match rx.recv_timeout(ANSWER_TIMEOUT) {
        Ok(Ok(v)) => Ok(v),
        // Only the real permission error is reported as one: the system's "user declined" code, or a Screen Recording
        // grant that is not there. Any other failure is temporary; the caller retries it or falls back to CoreGraphics.
        Ok(Err(code)) => {
            if code == Some(SC_STREAM_ERROR_USER_DECLINED) || !cg::screen_recording_granted() {
                Err(SckError::Permission)
            } else {
                Err(SckError::Failed(format!("ScreenCaptureKit could not list the displays (code {})", code.map_or("none".to_string(), |c| c.to_string()))))
            }
        }
        Err(_) => Err(SckError::Failed("ScreenCaptureKit did not answer".into())),
    }
}

impl Sck {
    /// Read the list of displays and applications again at the next grab. The banner is on screen by the time a capture
    /// starts, so our own application is in the new list and its windows are excluded from the first frame (review L20).
    pub fn forget(&mut self) {
        self.cache = None;
    }

    fn display(&mut self, cg_id: u32) -> Result<&Retained<SCDisplay>, SckError> {
        let stale = self.cache.as_ref().map(|c| c.at.elapsed() > Duration::from_secs(5) || !c.displays.iter().any(|(id, _)| *id == cg_id) || (c.own.is_none() && c.at.elapsed() > OWN_RETRY)).unwrap_or(true);
        if stale {
            self.cache = Some(shareable()?);
        }
        let c = self.cache.as_ref().ok_or_else(|| SckError::Failed("no displays".into()))?;
        c.displays.iter().find(|(id, _)| *id == cg_id).map(|(_, d)| &d.0).ok_or_else(|| SckError::Failed("the display is gone".into()))
    }

    /// Our own application, to keep out of the frames.
    fn own_app(&self) -> Option<Retained<SCRunningApplication>> {
        self.cache.as_ref().and_then(|c| c.own.as_ref()).map(|a| a.0.clone())
    }

    /// One screenshot at the display's pixel size, as tightly packed B, G, R, A.
    pub fn grab(&mut self, cg_id: u32, w_px: u32, h_px: u32) -> Result<(u32, u32, Vec<u8>), SckError> {
        let display = self.display(cg_id)?.clone();
        let own = self.own_app();
        let (tx, rx) = mpsc::channel::<Result<(u32, u32, Vec<u8>), String>>();
        let block = RcBlock::new(move |img: *mut CGImage, err: *mut NSError| {
            let r = if img.is_null() {
                Err(if err.is_null() { "no image".to_string() } else { "the system refused the screenshot".to_string() })
            } else {
                // Safety: valid for the duration of the handler; the pixels are copied before it returns.
                unsafe { cg::read_image(img as cg::CGImageRef, false) }.map_err(|e| match e {
                    cg::GrabError::Format(m) => m,
                    cg::GrabError::Failed => "the image could not be read".to_string(),
                })
            };
            let _ = tx.send(r);
        });
        unsafe {
            // Our own windows (the banner) are never part of what the technician sees, whatever `sharingType` does on
            // this macOS release (review M5).
            let excluded: Retained<NSArray<SCRunningApplication>> = match &own {
                Some(app) => NSArray::from_retained_slice(std::slice::from_ref(app)),
                None => NSArray::new(),
            };
            let filter = SCContentFilter::initWithDisplay_excludingApplications_exceptingWindows(SCContentFilter::alloc(), &display, &excluded, &NSArray::new());
            let config = SCStreamConfiguration::new();
            config.setWidth(w_px as usize);
            config.setHeight(h_px as usize);
            config.setPixelFormat(PIXEL_FORMAT_BGRA);
            config.setShowsCursor(true);
            SCScreenshotManager::captureImageWithFilter_configuration_completionHandler(&filter, &config, Some(&block));
        }
        match rx.recv_timeout(ANSWER_TIMEOUT) {
            Ok(Ok(v)) => Ok(v),
            Ok(Err(m)) => {
                // Forget the cached display: the next call asks again (a refused permission shows up there).
                self.cache = None;
                Err(SckError::Failed(m))
            }
            Err(_) => Err(SckError::Failed("ScreenCaptureKit did not answer".into())),
        }
    }
}
