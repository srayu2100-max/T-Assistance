//! H.264 through the Media Foundation H.264 encoder MFT (design D1). It is Microsoft's own encoder: no codec library
//! ships with us. It is missing on Windows N editions without the Media Feature Pack; then the desk streams JPEG and
//! `hello` says so.
//!
//! This build uses Microsoft's synchronous software MFT (`CLSID_MSH264EncoderMFT`), Constrained Baseline, low latency,
//! one output per input. Hardware encoders are asynchronous MFTs (they need an event loop and an unlock); using them is
//! a measured follow-up (docs/design/v2-m1a-hw-checklist.md has the CPU item).
//!
//! The encoder is created and used on the capture thread; COM and Media Foundation are started and stopped with it.
//! Compiled by `cargo check --target x86_64-pc-windows-gnu`; it has not been run in this environment.

use crate::encode::EncodeError;
use crate::h264::{self, H264Encoder, H264Factory};
use crate::platform::RawFrame;
use windows::core::Interface;
use windows::Win32::Media::MediaFoundation::*;
use windows::Win32::System::Com::{CoCreateInstance, CoInitializeEx, CoUninitialize, CLSCTX_INPROC_SERVER, COINIT_MULTITHREADED};
use windows::Win32::System::Variant::VARIANT;

pub struct MfFactory;

impl H264Factory for MfFactory {
    fn availability(&self) -> Result<(), String> {
        // A small encoder opens or it does not: the reason is the first step that failed.
        MfEncoder::new(320, 240, 10).map(|_| ())
    }
    fn open_unchecked(&self, w: u32, h: u32, fps: u32) -> Result<Box<dyn H264Encoder>, EncodeError> {
        MfEncoder::new(w, h, fps).map(|e| Box::new(e) as Box<dyn H264Encoder>).map_err(|_| EncodeError::Failed)
    }
}

/// COM and Media Foundation for the life of one encoder, on its thread.
struct Runtime {
    com: bool,
}

impl Runtime {
    fn start() -> Result<Runtime, String> {
        // S_OK and S_FALSE (already initialised on this thread) both need a CoUninitialize; a different apartment model
        // (RPC_E_CHANGED_MODE) is fine for us, and then we must not uninitialise.
        let hr = unsafe { CoInitializeEx(None, COINIT_MULTITHREADED) };
        let com = hr.is_ok();
        unsafe { MFStartup(MF_VERSION, MFSTARTUP_FULL) }.map_err(|e| {
            if com {
                unsafe { CoUninitialize() };
            }
            format!("Media Foundation did not start ({:#x})", e.code().0)
        })?;
        Ok(Runtime { com })
    }
}

impl Drop for Runtime {
    fn drop(&mut self) {
        unsafe {
            let _ = MFShutdown();
            if self.com {
                CoUninitialize();
            }
        }
    }
}

pub struct MfEncoder {
    // Declared first: the objects are released before Media Foundation shuts down.
    mft: IMFTransform,
    api: Option<ICodecAPI>,
    w: u32,
    h: u32,
    fps: u32,
    frames: u64,
    sps: Option<Vec<u8>>,
    pps: Option<Vec<u8>>,
    _rt: Runtime,
}

fn pack(hi: u32, lo: u32) -> u64 {
    ((hi as u64) << 32) | lo as u64
}

fn step<T>(what: &str, r: windows::core::Result<T>) -> Result<T, String> {
    r.map_err(|e| format!("{what} failed ({:#x})", e.code().0))
}

impl MfEncoder {
    pub fn new(w: u32, h: u32, fps: u32) -> Result<MfEncoder, String> {
        let rt = Runtime::start()?;
        let mft: IMFTransform = unsafe { CoCreateInstance(&CLSID_MSH264EncoderMFT, None, CLSCTX_INPROC_SERVER) }.map_err(|e| {
            // REGDB_E_CLASSNOTREG: the Media Feature Pack is not installed (Windows N editions).
            if e.code().0 as u32 == 0x8004_0154 {
                "the Media Foundation H.264 encoder is not installed (Windows N edition without the Media Feature Pack)".to_string()
            } else {
                format!("the Media Foundation H.264 encoder could not be created ({:#x})", e.code().0)
            }
        })?;
        unsafe {
            let out = step("MFCreateMediaType", MFCreateMediaType())?;
            step("output type", out.SetGUID(&MF_MT_MAJOR_TYPE, &MFMediaType_Video))?;
            step("output type", out.SetGUID(&MF_MT_SUBTYPE, &MFVideoFormat_H264))?;
            step("output type", out.SetUINT32(&MF_MT_AVG_BITRATE, h264::bitrate(w, h, fps)))?;
            step("output type", out.SetUINT64(&MF_MT_FRAME_SIZE, pack(w, h)))?;
            step("output type", out.SetUINT64(&MF_MT_FRAME_RATE, pack(fps, 1)))?;
            step("output type", out.SetUINT64(&MF_MT_PIXEL_ASPECT_RATIO, pack(1, 1)))?;
            step("output type", out.SetUINT32(&MF_MT_INTERLACE_MODE, MFVideoInterlace_Progressive.0 as u32))?;
            step("output type", out.SetUINT32(&MF_MT_MPEG2_PROFILE, eAVEncH264VProfile_Base.0 as u32))?;
            step("SetOutputType", mft.SetOutputType(0, &out, 0))?;

            let inp = step("MFCreateMediaType", MFCreateMediaType())?;
            step("input type", inp.SetGUID(&MF_MT_MAJOR_TYPE, &MFMediaType_Video))?;
            step("input type", inp.SetGUID(&MF_MT_SUBTYPE, &MFVideoFormat_NV12))?;
            step("input type", inp.SetUINT64(&MF_MT_FRAME_SIZE, pack(w, h)))?;
            step("input type", inp.SetUINT64(&MF_MT_FRAME_RATE, pack(fps, 1)))?;
            step("input type", inp.SetUINT64(&MF_MT_PIXEL_ASPECT_RATIO, pack(1, 1)))?;
            step("input type", inp.SetUINT32(&MF_MT_INTERLACE_MODE, MFVideoInterlace_Progressive.0 as u32))?;
            step("SetInputType", mft.SetInputType(0, &inp, 0))?;

            // Rate control and latency are tuning: an encoder that refuses them still works.
            let api = mft.cast::<ICodecAPI>().ok();
            if let Some(api) = &api {
                let _ = api.SetValue(&CODECAPI_AVLowLatencyMode, &VARIANT::from(true));
                let _ = api.SetValue(&CODECAPI_AVEncCommonRateControlMode, &VARIANT::from(eAVEncCommonRateControlMode_LowDelayVBR.0 as u32));
                let _ = api.SetValue(&CODECAPI_AVEncCommonMeanBitRate, &VARIANT::from(h264::bitrate(w, h, fps)));
            }
            step("begin streaming", mft.ProcessMessage(MFT_MESSAGE_NOTIFY_BEGIN_STREAMING, 0))?;
            step("start of stream", mft.ProcessMessage(MFT_MESSAGE_NOTIFY_START_OF_STREAM, 0))?;
            Ok(MfEncoder { mft, api, w, h, fps, frames: 0, sps: None, pps: None, _rt: rt })
        }
    }

    fn input_sample(&self, nv12: &[u8]) -> windows::core::Result<IMFSample> {
        unsafe {
            let buf = MFCreateMemoryBuffer(nv12.len() as u32)?;
            let mut p: *mut u8 = std::ptr::null_mut();
            buf.Lock(&mut p, None, None)?;
            std::ptr::copy_nonoverlapping(nv12.as_ptr(), p, nv12.len());
            buf.Unlock()?;
            buf.SetCurrentLength(nv12.len() as u32)?;
            let sample = MFCreateSample()?;
            sample.AddBuffer(&buf)?;
            let dur = 10_000_000i64 / self.fps.max(1) as i64;
            sample.SetSampleTime(self.frames as i64 * dur)?;
            sample.SetSampleDuration(dur)?;
            Ok(sample)
        }
    }

    /// One output sample, or None when the encoder wants more input (it skipped this frame).
    fn pull(&self) -> Result<Option<Vec<u8>>, EncodeError> {
        unsafe {
            let info = self.mft.GetOutputStreamInfo(0).map_err(|_| EncodeError::Failed)?;
            let provides = info.dwFlags & MFT_OUTPUT_STREAM_PROVIDES_SAMPLES.0 as u32 != 0;
            let mut buf = MFT_OUTPUT_DATA_BUFFER { dwStreamID: 0, pSample: std::mem::ManuallyDrop::new(None), dwStatus: 0, pEvents: std::mem::ManuallyDrop::new(None) };
            if !provides {
                let size = (info.cbSize.max(self.w * self.h)).max(64 * 1024);
                let b = MFCreateMemoryBuffer(size).map_err(|_| EncodeError::Failed)?;
                let s = MFCreateSample().map_err(|_| EncodeError::Failed)?;
                s.AddBuffer(&b).map_err(|_| EncodeError::Failed)?;
                buf.pSample = std::mem::ManuallyDrop::new(Some(s));
            }
            let mut status = 0u32;
            let r = self.mft.ProcessOutput(0, std::slice::from_mut(&mut buf), &mut status);
            // Take both back so they are released whatever happens next.
            let sample = std::mem::ManuallyDrop::into_inner(std::mem::replace(&mut buf.pSample, std::mem::ManuallyDrop::new(None)));
            let _events = std::mem::ManuallyDrop::into_inner(std::mem::replace(&mut buf.pEvents, std::mem::ManuallyDrop::new(None)));
            match r {
                Ok(()) => {}
                Err(e) if e.code() == MF_E_TRANSFORM_NEED_MORE_INPUT => return Ok(None),
                Err(_) => return Err(EncodeError::Failed),
            }
            let Some(sample) = sample else { return Ok(None) };
            let contiguous = sample.ConvertToContiguousBuffer().map_err(|_| EncodeError::Failed)?;
            let (mut p, mut len) = (std::ptr::null_mut::<u8>(), 0u32);
            contiguous.Lock(&mut p, None, Some(&mut len)).map_err(|_| EncodeError::Failed)?;
            let bytes = std::slice::from_raw_parts(p, len as usize).to_vec();
            let _ = contiguous.Unlock();
            Ok(Some(bytes))
        }
    }
}

impl H264Encoder for MfEncoder {
    fn size(&self) -> (u32, u32) {
        (self.w, self.h)
    }

    fn encode(&mut self, frame: &RawFrame, key: bool) -> Result<(Vec<u8>, bool), EncodeError> {
        if frame.width != self.w || frame.height != self.h {
            return Err(EncodeError::Failed);
        }
        let nv12 = h264::bgra_to_nv12(frame).ok_or(EncodeError::Failed)?;
        // The first frame is a keyframe by itself; a later one is asked for through ICodecAPI.
        if key && self.frames > 0 {
            if let Some(api) = &self.api {
                let _ = unsafe { api.SetValue(&CODECAPI_AVEncVideoForceKeyFrame, &VARIANT::from(1u32)) };
            }
        }
        let sample = self.input_sample(&nv12).map_err(|_| EncodeError::Failed)?;
        unsafe { self.mft.ProcessInput(0, &sample, 0) }.map_err(|_| EncodeError::Failed)?;
        self.frames += 1;
        let Some(au) = self.pull()? else { return Ok((Vec::new(), false)) };
        if au.is_empty() {
            return Ok((au, false));
        }
        let (s, p) = h264::find_parameter_sets(&au);
        if s.is_some() {
            self.sps = s;
        }
        if p.is_some() {
            self.pps = p;
        }
        let au = h264::with_parameter_sets(au, self.sps.as_deref(), self.pps.as_deref());
        let is_key = h264::has_nal(&au, h264::NAL_IDR);
        Ok((au, is_key))
    }
}
