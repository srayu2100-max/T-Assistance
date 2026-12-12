//! H.264 through VideoToolbox (design D1): Apple's own encoder, hardware where the Mac has it. No codec library ships
//! with us and none is loaded. VideoToolbox gives AVCC samples; they are converted to Annex B here (SPS and PPS in
//! front of every keyframe), which is what the agent and the console's WebCodecs decoder expect.
//!
//! One frame in, `VTCompressionSessionCompleteFrames`, one sample out through the callback: the call is synchronous
//! from the caller's side. The session is created and used on the capture thread.
//! Compiled by `cargo check --target aarch64-apple-darwin`; it has not been run in this environment (no Mac), see
//! docs/design/v2-m1a-hw-checklist.md.

use crate::encode::EncodeError;
use crate::h264::{self, H264Encoder, H264Factory};
use crate::platform::RawFrame;
use objc2_core_foundation::{CFBoolean, CFDictionary, CFNumber, CFRetained, CFString, CFType};
use objc2_core_media::{kCMVideoCodecType_H264, CMFormatDescription, CMSampleBuffer, CMTime};
use objc2_core_video::{CVPixelBuffer, CVPixelBufferCreate, CVPixelBufferGetBaseAddress, CVPixelBufferGetBytesPerRow, CVPixelBufferLockBaseAddress, CVPixelBufferLockFlags, CVPixelBufferUnlockBaseAddress};
use objc2_video_toolbox::{
    kVTCompressionPropertyKey_AllowFrameReordering, kVTCompressionPropertyKey_AverageBitRate, kVTCompressionPropertyKey_ExpectedFrameRate, kVTCompressionPropertyKey_MaxKeyFrameInterval,
    kVTCompressionPropertyKey_ProfileLevel, kVTCompressionPropertyKey_RealTime, kVTEncodeFrameOptionKey_ForceKeyFrame, kVTProfileLevel_H264_Baseline_AutoLevel, kVTProfileLevel_H264_ConstrainedBaseline_AutoLevel, VTCompressionSession, VTEncodeInfoFlags,
    VTSessionSetProperty,
};
use std::ffi::c_void;
use std::ptr::NonNull;
use std::sync::{Arc, Mutex};

/// kCVPixelFormatType_32BGRA
const PIXEL_FORMAT_BGRA: u32 = 0x4247_5241;
/// kVTCouldNotFindVideoEncoderErr
const NO_ENCODER: i32 = -12908;

pub struct VtFactory;

impl H264Factory for VtFactory {
    fn availability(&self) -> Result<(), String> {
        VtEncoder::new(320, 240, 10).map(|_| ())
    }
    fn open_unchecked(&self, w: u32, h: u32, fps: u32) -> Result<Box<dyn H264Encoder>, EncodeError> {
        VtEncoder::new(w, h, fps).map(|e| Box::new(e) as Box<dyn H264Encoder>).map_err(|_| EncodeError::Failed)
    }
}

/// What the callback saw for one frame. Only a frame VideoToolbox says it dropped is a skip; everything else that is not
/// a frame is an error, so a stream cannot freeze without anyone being told (review M6).
enum Out {
    Frame(Vec<u8>, bool),
    Dropped,
    Failed(String),
}

type Slot = Arc<Mutex<Option<Out>>>;

pub struct VtEncoder {
    session: CFRetained<VtSession>,
    slot: Slot,
    /// The `Arc` handed to the callback as its reference; taken back in `drop`.
    refcon: *const Mutex<Option<Out>>,
    w: u32,
    h: u32,
    fps: u32,
    frames: i64,
}

type VtSession = VTCompressionSession;

/// Called by VideoToolbox, on its own thread, once per encoded frame.
unsafe extern "C-unwind" fn on_sample(refcon: *mut c_void, _frame_refcon: *mut c_void, status: i32, flags: VTEncodeInfoFlags, sample: *mut CMSampleBuffer) {
    if refcon.is_null() {
        return;
    }
    // Safety: the refcon is the pointer from `Arc::into_raw` in `new`, alive until the session is invalidated in `drop`.
    let slot = unsafe { &*(refcon as *const Mutex<Option<Out>>) };
    let out = if status != 0 {
        Out::Failed(format!("VideoToolbox reported an error for a frame ({status})"))
    } else if sample.is_null() || flags.contains(VTEncodeInfoFlags::FrameDropped) {
        // No sample and no error: the encoder dropped the frame (rate control).
        Out::Dropped
    } else {
        match unsafe { annexb_from_sample(&*sample) } {
            Ok((au, key)) => Out::Frame(au, key),
            Err(why) => Out::Failed(why),
        }
    };
    *slot.lock().unwrap_or_else(|e| e.into_inner()) = Some(out);
}

unsafe fn annexb_from_sample(sample: &CMSampleBuffer) -> Result<(Vec<u8>, bool), String> {
    let block = unsafe { sample.data_buffer() }.ok_or("the encoded frame has no data")?;
    // Copy out of the block buffer: this also works when it is not contiguous.
    let total = unsafe { block.data_length() };
    if total == 0 {
        return Err("the encoded frame is empty".into());
    }
    let mut avcc = vec![0u8; total];
    let s = unsafe { block.copy_data_bytes(0, total, NonNull::new_unchecked(avcc.as_mut_ptr() as *mut c_void)) };
    if s != 0 {
        return Err(format!("the encoded frame could not be read ({s})"));
    }
    let desc = unsafe { sample.format_description() }.ok_or("the encoded frame has no format description")?;
    let (sps, pps, len_size) = unsafe { parameter_sets(&desc) }.ok_or("the encoded frame has no SPS and PPS")?;
    let au = h264::avcc_to_annexb(&avcc, len_size, false, &[], &[]).ok_or("the encoded frame is not valid AVCC")?;
    let key = h264::has_nal(&au, h264::NAL_IDR);
    let au = if key { h264::with_parameter_sets(au, Some(&sps), Some(&pps)) } else { au };
    Ok((au, key))
}

/// SPS, PPS and the NAL length size from the sample's format description.
unsafe fn parameter_sets(desc: &CMFormatDescription) -> Option<(Vec<u8>, Vec<u8>, usize)> {
    use objc2_core_media::CMVideoFormatDescriptionGetH264ParameterSetAtIndex as get;
    let mut out: [Vec<u8>; 2] = [Vec::new(), Vec::new()];
    let mut len_size = 4i32;
    for (i, slot) in out.iter_mut().enumerate() {
        let (mut p, mut n, mut count) = (std::ptr::null::<u8>(), 0usize, 0usize);
        if unsafe { get(desc, i, &mut p, &mut n, &mut count, &mut len_size) } != 0 || p.is_null() || n == 0 {
            return None;
        }
        *slot = unsafe { std::slice::from_raw_parts(p, n) }.to_vec();
    }
    let [sps, pps] = out;
    Some((sps, pps, len_size as usize))
}

fn set(session: &VtSession, key: &CFString, value: &CFType) -> Result<(), String> {
    let s = unsafe { VTSessionSetProperty(session, key, Some(value)) };
    if s == 0 {
        Ok(())
    } else {
        Err(format!("VideoToolbox refused a setting ({s})"))
    }
}

impl VtEncoder {
    pub fn new(w: u32, h: u32, fps: u32) -> Result<VtEncoder, String> {
        let slot: Slot = Arc::new(Mutex::new(None));
        let refcon = Arc::into_raw(slot.clone());
        let mut raw: *mut VtSession = std::ptr::null_mut();
        let status = unsafe {
            VTCompressionSession::create(None, w as i32, h as i32, kCMVideoCodecType_H264, None, None, None, Some(on_sample), refcon as *mut c_void, NonNull::from(&mut raw))
        };
        let fail = |msg: String| -> Result<VtEncoder, String> {
            // Safety: the callback never ran, or has finished; take the reference back.
            drop(unsafe { Arc::from_raw(refcon) });
            Err(msg)
        };
        if status != 0 || raw.is_null() {
            return fail(if status == NO_ENCODER { "VideoToolbox has no H.264 encoder on this Mac".to_string() } else { format!("VideoToolbox could not create an H.264 session ({status})") });
        }
        // Safety: Create returned a +1 session.
        let session = unsafe { CFRetained::from_raw(NonNull::new_unchecked(raw)) };
        let num = |v: i32| CFNumber::new_i32(v);
        // Real time, Constrained Baseline (no B-frames, so one frame in is one frame out), the bitrate the desk chose.
        let tuning = [
            set(&session, unsafe { kVTCompressionPropertyKey_RealTime }, CFBoolean::new(true).as_ref()),
            set(&session, unsafe { kVTCompressionPropertyKey_ProfileLevel }, unsafe { kVTProfileLevel_H264_ConstrainedBaseline_AutoLevel }.as_ref()),
            set(&session, unsafe { kVTCompressionPropertyKey_AllowFrameReordering }, CFBoolean::new(false).as_ref()),
            set(&session, unsafe { kVTCompressionPropertyKey_AverageBitRate }, num(h264::bitrate(w, h, fps) as i32).as_ref()),
            set(&session, unsafe { kVTCompressionPropertyKey_ExpectedFrameRate }, num(fps as i32).as_ref()),
            set(&session, unsafe { kVTCompressionPropertyKey_MaxKeyFrameInterval }, num((fps * 5) as i32).as_ref()),
        ];
        // The profile and the real-time flag matter; a refused bitrate or interval only costs quality.
        let mut tuning = tuning;
        if tuning[1].is_err() {
            // Constrained Baseline was refused: fall back to plain Baseline (still no B-frames) and say so (review L24).
            eprintln!("ta-helper vt: Constrained Baseline refused; using Baseline");
            tuning[1] = set(&session, unsafe { kVTCompressionPropertyKey_ProfileLevel }, unsafe { kVTProfileLevel_H264_Baseline_AutoLevel }.as_ref());
        }
        if let Err(why) = tuning[0].clone().and_then(|_| tuning[1].clone()) {
            // The callback may already hold the refcon: stop it first, then give the reference back (review L12).
            unsafe { session.invalidate() };
            return fail(why);
        }
        let s = unsafe { session.prepare_to_encode_frames() };
        if s != 0 {
            unsafe { session.invalidate() };
            return fail(format!("VideoToolbox could not prepare the H.264 encoder ({s})"));
        }
        Ok(VtEncoder { session, slot, refcon, w, h, fps, frames: 0 })
    }

    fn pixel_buffer(&self, frame: &RawFrame) -> Option<CFRetained<CVPixelBuffer>> {
        let mut raw: *mut CVPixelBuffer = std::ptr::null_mut();
        let r = unsafe { CVPixelBufferCreate(None, self.w as usize, self.h as usize, PIXEL_FORMAT_BGRA, None, NonNull::from(&mut raw)) };
        if r != 0 || raw.is_null() {
            return None;
        }
        // Safety: Create returned a +1 buffer.
        let buf = unsafe { CFRetained::from_raw(NonNull::new_unchecked(raw)) };
        if unsafe { CVPixelBufferLockBaseAddress(&buf, CVPixelBufferLockFlags(0)) } != 0 {
            return None;
        }
        let base = CVPixelBufferGetBaseAddress(&buf) as *mut u8;
        let stride = CVPixelBufferGetBytesPerRow(&buf);
        let row = self.w as usize * 4;
        let ok = !base.is_null() && stride >= row && frame.bgra.len() == row * self.h as usize;
        if ok {
            for y in 0..self.h as usize {
                // Safety: the buffer is locked, `stride` bytes per row and `h` rows; the source row is `row` bytes.
                unsafe { std::ptr::copy_nonoverlapping(frame.bgra.as_ptr().add(y * row), base.add(y * stride), row) };
            }
        }
        unsafe { CVPixelBufferUnlockBaseAddress(&buf, CVPixelBufferLockFlags(0)) };
        ok.then_some(buf)
    }
}

impl H264Encoder for VtEncoder {
    fn size(&self) -> (u32, u32) {
        (self.w, self.h)
    }

    fn encode(&mut self, frame: &RawFrame, key: bool) -> Result<(Vec<u8>, bool), EncodeError> {
        if frame.width != self.w || frame.height != self.h {
            return Err(EncodeError::Failed);
        }
        let buf = self.pixel_buffer(frame).ok_or(EncodeError::Failed)?;
        let props = key.then(|| CFDictionary::<CFString, CFType>::from_slices(&[unsafe { kVTEncodeFrameOptionKey_ForceKeyFrame }], &[CFBoolean::new(true).as_ref()]));
        let ms = self.frames * 1000 / self.fps.max(1) as i64;
        let (pts, dur) = unsafe { (CMTime::new(ms, 1000), CMTime::new(1000 / self.fps.max(1) as i64, 1000)) };
        *self.slot.lock().unwrap_or_else(|e| e.into_inner()) = None;
        let mut info = VTEncodeInfoFlags(0);
        let s = unsafe { self.session.encode_frame(&buf, pts, dur, props.as_ref().map(|p| p.as_opaque()), std::ptr::null_mut(), &mut info) };
        if s != 0 {
            eprintln!("ta-helper desk: VideoToolbox could not encode a frame ({s})");
            return Err(EncodeError::Failed);
        }
        self.frames += 1;
        // Wait for this frame: the callback has run when this returns.
        let s = unsafe { self.session.complete_frames(pts) };
        if s != 0 {
            eprintln!("ta-helper desk: VideoToolbox could not finish a frame ({s})");
            return Err(EncodeError::Failed);
        }
        let out = self.slot.lock().unwrap_or_else(|e| e.into_inner()).take();
        match out {
            Some(Out::Frame(au, key)) => Ok((au, key)),
            Some(Out::Dropped) => Ok((Vec::new(), false)),
            Some(Out::Failed(why)) => {
                eprintln!("ta-helper desk: {why}");
                Err(EncodeError::Failed)
            }
            // No callback at all: only a frame dropped when it was submitted is a skip.
            None if info.contains(VTEncodeInfoFlags::FrameDropped) => Ok((Vec::new(), false)),
            None => {
                eprintln!("ta-helper desk: VideoToolbox gave no result for a frame");
                Err(EncodeError::Failed)
            }
        }
    }
}

impl Drop for VtEncoder {
    fn drop(&mut self) {
        // Stop the callbacks first, then give back the reference the callback used.
        unsafe { self.session.invalidate() };
        drop(unsafe { Arc::from_raw(self.refcon) });
    }
}
