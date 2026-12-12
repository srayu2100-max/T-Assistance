//! H.264 through the Media Foundation H.264 encoder MFT (design D1). It is Microsoft's own encoder: no codec library
//! ships with us. It is missing on Windows N editions without the Media Feature Pack; then the desk streams JPEG and
//! `hello` says so.
//!
//! This build uses Microsoft's synchronous software MFT (`CLSID_MSH264EncoderMFT`), Constrained Baseline, low latency,
//! one output per input. Hardware encoders are asynchronous MFTs (they need an event loop and an unlock); using them is
//! a measured follow-up (docs/design/v2-m1a-hw-checklist.md has the CPU item).
//!
//! Media Foundation is NOT a load-time import. `mfplat.dll` is missing on Windows N and KN editions without the Media
//! Feature Pack and on Windows Server without the feature (Server Core too); a load-time import would stop the loader
//! before `main` and take JPEG down with it. The five `mfplat` functions are resolved at run time (`mfapi`) and a missing
//! DLL makes `availability()` say so. COM methods go through vtables and need no import. The other imports are
//! `kernel32`, `user32`, `gdi32`, `ole32` and `oleaut32`, present on every Windows; `scripts/check-win-imports.sh` checks
//! the finished exe (CI runs it).
//!
//! The encoder is created and used on the capture thread; COM and Media Foundation are started and stopped with it.
//! Compiled by `cargo check --target x86_64-pc-windows-gnu`; it has not been run in this environment.

use crate::encode::EncodeError;
use crate::h264::{self, H264Encoder, H264Factory};
use crate::platform::RawFrame;
use windows::core::Interface;
// Types, constants and COM interfaces only. Do NOT call the `MF*` free functions of this module: they are load-time
// imports of mfplat.dll. Use `mfapi` below (review H1).
use windows::Win32::Media::MediaFoundation::*;
use windows::Win32::System::Com::{CoCreateInstance, CoInitializeEx, CoUninitialize, CLSCTX_INPROC_SERVER, COINIT_MULTITHREADED};
use windows::Win32::System::Variant::VARIANT;

/// The `mfplat.dll` functions this file needs, resolved at run time from the system directory. The DLL stays loaded for
/// the life of the process (the pointers must stay valid).
mod mfapi {
    use std::ffi::c_void;
    use std::sync::OnceLock;
    use windows::core::{Error, Interface, Result, HRESULT};
    use windows::Win32::Foundation::E_FAIL;
    use windows::Win32::Media::MediaFoundation::{IMFMediaBuffer, IMFMediaType, IMFSample};
    use windows_sys::Win32::System::LibraryLoader::{GetProcAddress, LoadLibraryExW, LOAD_LIBRARY_SEARCH_SYSTEM32};

    pub const NOT_INSTALLED: &str = "Media Foundation is not installed (Windows N edition without the Media Feature Pack, or Windows Server without Media Foundation)";

    type Startup = unsafe extern "system" fn(u32, u32) -> HRESULT;
    type Shutdown = unsafe extern "system" fn() -> HRESULT;
    type CreateOne = unsafe extern "system" fn(*mut *mut c_void) -> HRESULT;
    type CreateBuffer = unsafe extern "system" fn(u32, *mut *mut c_void) -> HRESULT;

    pub struct Api {
        startup: Startup,
        shutdown: Shutdown,
        media_type: CreateOne,
        buffer: CreateBuffer,
        sample: CreateOne,
    }

    fn load() -> std::result::Result<Api, String> {
        let name: Vec<u16> = "mfplat.dll\0".encode_utf16().collect();
        // System32 only: no application directory, no PATH (a planted mfplat.dll is never loaded).
        let module = unsafe { LoadLibraryExW(name.as_ptr(), std::ptr::null_mut(), LOAD_LIBRARY_SEARCH_SYSTEM32) };
        if module.is_null() {
            return Err(NOT_INSTALLED.to_string());
        }
        let sym = |n: &[u8]| unsafe { GetProcAddress(module, n.as_ptr()) }.ok_or_else(|| NOT_INSTALLED.to_string());
        // Safety: these are the documented signatures of the five functions (`extern "system"`, HRESULT results).
        unsafe {
            Ok(Api {
                startup: std::mem::transmute::<_, Startup>(sym(b"MFStartup\0")?),
                shutdown: std::mem::transmute::<_, Shutdown>(sym(b"MFShutdown\0")?),
                media_type: std::mem::transmute::<_, CreateOne>(sym(b"MFCreateMediaType\0")?),
                buffer: std::mem::transmute::<_, CreateBuffer>(sym(b"MFCreateMemoryBuffer\0")?),
                sample: std::mem::transmute::<_, CreateOne>(sym(b"MFCreateSample\0")?),
            })
        }
    }

    /// Loads once. Err is the reason Media Foundation cannot be used here.
    pub fn api() -> std::result::Result<&'static Api, String> {
        static API: OnceLock<std::result::Result<Api, String>> = OnceLock::new();
        API.get_or_init(load).as_ref().map_err(|e| e.clone())
    }

    fn out<T: Interface>(f: impl FnOnce(*mut *mut c_void) -> HRESULT) -> Result<T> {
        let mut p: *mut c_void = std::ptr::null_mut();
        f(&mut p).ok()?;
        if p.is_null() {
            return Err(Error::from(E_FAIL));
        }
        // Safety: the function returned a +1 interface pointer of the type asked for.
        Ok(unsafe { T::from_raw(p) })
    }

    impl Api {
        pub fn startup(&self, version: u32, flags: u32) -> Result<()> {
            unsafe { (self.startup)(version, flags) }.ok()
        }
        pub fn shutdown(&self) {
            let _ = unsafe { (self.shutdown)() };
        }
        pub fn create_media_type(&self) -> Result<IMFMediaType> {
            out(|p| unsafe { (self.media_type)(p) })
        }
        pub fn create_memory_buffer(&self, len: u32) -> Result<IMFMediaBuffer> {
            out(|p| unsafe { (self.buffer)(len, p) })
        }
        pub fn create_sample(&self) -> Result<IMFSample> {
            out(|p| unsafe { (self.sample)(p) })
        }
    }
}

/// Logs a failed step to the helper's stderr (the agent does not collect it yet; a developer sees it); never silent.
fn note<T>(what: &str, r: windows::core::Result<T>) -> Option<T> {
    match r {
        Ok(v) => Some(v),
        Err(e) => {
            eprintln!("ta-helper desk: Media Foundation: {what} failed ({:#x})", e.code().0);
            None
        }
    }
}

pub struct MfFactory;

impl H264Factory for MfFactory {
    fn availability(&self) -> Result<(), String> {
        // No mfplat.dll (N edition, Server): say so before anything else is tried.
        mfapi::api()?;
        // A small encoder opens or it does not: the reason is the first step that failed.
        MfEncoder::new(320, 240, 10).map(|_| ())
    }
    fn open_unchecked(&self, w: u32, h: u32, fps: u32) -> Result<Box<dyn H264Encoder>, EncodeError> {
        MfEncoder::new(w, h, fps).map(|e| Box::new(e) as Box<dyn H264Encoder>).map_err(|_| EncodeError::Failed)
    }
}

/// COM and Media Foundation for the life of one encoder, on its thread.
struct Runtime {
    api: &'static mfapi::Api,
    com: bool,
}

impl Runtime {
    fn start() -> Result<Runtime, String> {
        // S_OK and S_FALSE (already initialised on this thread) both need a CoUninitialize; a different apartment model
        // (RPC_E_CHANGED_MODE) is fine for us, and then we must not uninitialise.
        let api = mfapi::api()?;
        let hr = unsafe { CoInitializeEx(None, COINIT_MULTITHREADED) };
        let com = hr.is_ok();
        api.startup(MF_VERSION, MFSTARTUP_FULL).map_err(|e| {
            if com {
                unsafe { CoUninitialize() };
            }
            format!("Media Foundation did not start ({:#x})", e.code().0)
        })?;
        Ok(Runtime { api, com })
    }
}

impl Drop for Runtime {
    fn drop(&mut self) {
        unsafe {
            self.api.shutdown();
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
    /// The output type that was accepted; set again when the MFT reports a stream change.
    out_type: IMFMediaType,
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

/// Never loop for ever on an MFT that keeps answering with a stream change or with output.
const MAX_OUTPUTS: usize = 16;

/// Rate control, latency and GOP length. Microsoft documents that the H.264 encoder reads these when the output type is
/// set, so they go in first. A refusal is logged and the stream goes on: it only costs quality or latency.
fn tune(api: &ICodecAPI, w: u32, h: u32, fps: u32) {
    let set = |what: &str, key: &windows::core::GUID, v: VARIANT| {
        note(what, unsafe { api.SetValue(key, &v) });
    };
    set("low latency mode", &CODECAPI_AVLowLatencyMode, VARIANT::from(true));
    set("rate control mode", &CODECAPI_AVEncCommonRateControlMode, VARIANT::from(eAVEncCommonRateControlMode_LowDelayVBR.0 as u32));
    set("mean bit rate", &CODECAPI_AVEncCommonMeanBitRate, VARIANT::from(h264::bitrate(w, h, fps)));
    // No B-frames: one frame in, one frame out, no reordering delay.
    set("B-picture count", &CODECAPI_AVEncMPVDefaultBPictureCount, VARIANT::from(0u32));
    // A keyframe every 5 seconds from the encoder itself, so periodic keys do not depend on the force call alone.
    set("GOP size", &CODECAPI_AVEncMPVGOPSize, VARIANT::from(fps.saturating_mul(5).max(1)));
}

impl MfEncoder {
    pub fn new(w: u32, h: u32, fps: u32) -> Result<MfEncoder, String> {
        let rt = Runtime::start()?;
        let mf = rt.api;
        let mft: IMFTransform = unsafe { CoCreateInstance(&CLSID_MSH264EncoderMFT, None, CLSCTX_INPROC_SERVER) }.map_err(|e| {
            // REGDB_E_CLASSNOTREG: the Media Feature Pack is not installed (Windows N editions).
            if e.code().0 as u32 == 0x8004_0154 {
                "the Media Foundation H.264 encoder is not installed (Windows N edition without the Media Feature Pack)".to_string()
            } else {
                format!("the Media Foundation H.264 encoder could not be created ({:#x})", e.code().0)
            }
        })?;
        let api = mft.cast::<ICodecAPI>().ok();
        match &api {
            Some(api) => tune(api, w, h, fps),
            None => eprintln!("ta-helper desk: Media Foundation: the encoder has no ICodecAPI; default settings are used"),
        }
        unsafe {
            let out_type = |profile: i32| -> Result<IMFMediaType, String> {
                let out = step("MFCreateMediaType", mf.create_media_type())?;
                step("output type", out.SetGUID(&MF_MT_MAJOR_TYPE, &MFMediaType_Video))?;
                step("output type", out.SetGUID(&MF_MT_SUBTYPE, &MFVideoFormat_H264))?;
                step("output type", out.SetUINT32(&MF_MT_AVG_BITRATE, h264::bitrate(w, h, fps)))?;
                step("output type", out.SetUINT64(&MF_MT_FRAME_SIZE, pack(w, h)))?;
                step("output type", out.SetUINT64(&MF_MT_FRAME_RATE, pack(fps, 1)))?;
                step("output type", out.SetUINT64(&MF_MT_PIXEL_ASPECT_RATIO, pack(1, 1)))?;
                step("output type", out.SetUINT32(&MF_MT_INTERLACE_MODE, MFVideoInterlace_Progressive.0 as u32))?;
                step("output type", out.SetUINT32(&MF_MT_MPEG2_PROFILE, profile as u32))?;
                Ok(out)
            };
            // Constrained Baseline (Windows 8 and later), as the design says; plain Baseline if this MFT refuses it.
            let out = out_type(eAVEncH264VProfile_ConstrainedBase.0)?;
            let out = match mft.SetOutputType(0, &out, 0) {
                Ok(()) => out,
                Err(e) => {
                    eprintln!("ta-helper desk: Media Foundation: Constrained Baseline refused ({:#x}); using Baseline", e.code().0);
                    let out = out_type(eAVEncH264VProfile_Base.0)?;
                    step("SetOutputType", mft.SetOutputType(0, &out, 0))?;
                    out
                }
            };

            let inp = step("MFCreateMediaType", mf.create_media_type())?;
            step("input type", inp.SetGUID(&MF_MT_MAJOR_TYPE, &MFMediaType_Video))?;
            step("input type", inp.SetGUID(&MF_MT_SUBTYPE, &MFVideoFormat_NV12))?;
            step("input type", inp.SetUINT64(&MF_MT_FRAME_SIZE, pack(w, h)))?;
            step("input type", inp.SetUINT64(&MF_MT_FRAME_RATE, pack(fps, 1)))?;
            step("input type", inp.SetUINT64(&MF_MT_PIXEL_ASPECT_RATIO, pack(1, 1)))?;
            step("input type", inp.SetUINT32(&MF_MT_INTERLACE_MODE, MFVideoInterlace_Progressive.0 as u32))?;
            step("SetInputType", mft.SetInputType(0, &inp, 0))?;

            step("begin streaming", mft.ProcessMessage(MFT_MESSAGE_NOTIFY_BEGIN_STREAMING, 0))?;
            step("start of stream", mft.ProcessMessage(MFT_MESSAGE_NOTIFY_START_OF_STREAM, 0))?;
            Ok(MfEncoder { mft, api, out_type: out, w, h, fps, frames: 0, sps: None, pps: None, _rt: rt })
        }
    }

    fn input_sample(&self, nv12: &[u8]) -> windows::core::Result<IMFSample> {
        let mf = self._rt.api;
        unsafe {
            let buf = mf.create_memory_buffer(nv12.len() as u32)?;
            let mut p: *mut u8 = std::ptr::null_mut();
            buf.Lock(&mut p, None, None)?;
            std::ptr::copy_nonoverlapping(nv12.as_ptr(), p, nv12.len());
            buf.Unlock()?;
            buf.SetCurrentLength(nv12.len() as u32)?;
            let sample = mf.create_sample()?;
            sample.AddBuffer(&buf)?;
            let dur = 10_000_000i64 / self.fps.max(1) as i64;
            sample.SetSampleTime(self.frames as i64 * dur)?;
            sample.SetSampleDuration(dur)?;
            Ok(sample)
        }
    }

    /// The output type has to be chosen again after `MF_E_TRANSFORM_STREAM_CHANGE`: ours first, then what the MFT offers.
    fn reset_output_type(&self) -> Result<(), EncodeError> {
        unsafe {
            if note("SetOutputType after a stream change", self.mft.SetOutputType(0, &self.out_type, 0)).is_some() {
                return Ok(());
            }
            let offered = note("GetOutputAvailableType", self.mft.GetOutputAvailableType(0, 0)).ok_or(EncodeError::Failed)?;
            note("SetOutputType (offered type)", self.mft.SetOutputType(0, &offered, 0)).ok_or(EncodeError::Failed)?;
        }
        Ok(())
    }

    /// One `ProcessOutput`: the bytes of one unit, or None when the MFT wants more input.
    /// `Err(true)` is a stream change (set the output type and ask again), `Err(false)` a failure.
    fn pull_one(&self) -> Result<Option<Vec<u8>>, bool> {
        let mf = self._rt.api;
        unsafe {
            let info = note("GetOutputStreamInfo", self.mft.GetOutputStreamInfo(0)).ok_or(false)?;
            let provides = info.dwFlags & MFT_OUTPUT_STREAM_PROVIDES_SAMPLES.0 as u32 != 0;
            let mut buf = MFT_OUTPUT_DATA_BUFFER { dwStreamID: 0, pSample: std::mem::ManuallyDrop::new(None), dwStatus: 0, pEvents: std::mem::ManuallyDrop::new(None) };
            if !provides {
                let size = (info.cbSize.max(self.w * self.h)).max(64 * 1024);
                let b = note("MFCreateMemoryBuffer", mf.create_memory_buffer(size)).ok_or(false)?;
                let s = note("MFCreateSample", mf.create_sample()).ok_or(false)?;
                note("AddBuffer", s.AddBuffer(&b)).ok_or(false)?;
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
                Err(e) if e.code() == MF_E_TRANSFORM_STREAM_CHANGE => return Err(true),
                Err(e) => {
                    eprintln!("ta-helper desk: Media Foundation: ProcessOutput failed ({:#x})", e.code().0);
                    return Err(false);
                }
            }
            let Some(sample) = sample else { return Ok(Some(Vec::new())) };
            let contiguous = note("ConvertToContiguousBuffer", sample.ConvertToContiguousBuffer()).ok_or(false)?;
            let (mut p, mut len) = (std::ptr::null_mut::<u8>(), 0u32);
            note("Lock", contiguous.Lock(&mut p, None, Some(&mut len))).ok_or(false)?;
            let bytes = std::slice::from_raw_parts(p, len as usize).to_vec();
            let _ = contiguous.Unlock();
            Ok(Some(bytes))
        }
    }

    /// Every output the MFT has, until it asks for more input; the units are joined in order into `au`.
    fn drain(&self, au: &mut Vec<u8>) -> Result<(), EncodeError> {
        let mut changes = 0;
        for _ in 0..MAX_OUTPUTS {
            match self.pull_one() {
                Ok(None) => return Ok(()),
                Ok(Some(unit)) => au.extend_from_slice(&unit),
                Err(true) => {
                    changes += 1;
                    if changes > 4 {
                        eprintln!("ta-helper desk: Media Foundation: too many stream changes");
                        return Err(EncodeError::Failed);
                    }
                    self.reset_output_type()?;
                }
                Err(false) => return Err(EncodeError::Failed),
            }
        }
        eprintln!("ta-helper desk: Media Foundation: the encoder does not stop producing output");
        Err(EncodeError::Failed)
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
                note("force key frame", unsafe { api.SetValue(&CODECAPI_AVEncVideoForceKeyFrame, &VARIANT::from(1u32)) });
            }
        }
        let sample = note("input sample", self.input_sample(&nv12)).ok_or(EncodeError::Failed)?;
        let mut au = Vec::new();
        match unsafe { self.mft.ProcessInput(0, &sample, 0) } {
            Ok(()) => {}
            Err(e) if e.code() == MF_E_NOTACCEPTING => {
                // The MFT still holds output: take it, then offer the frame again.
                self.drain(&mut au)?;
                note("ProcessInput", unsafe { self.mft.ProcessInput(0, &sample, 0) }).ok_or(EncodeError::Failed)?;
            }
            Err(e) => {
                eprintln!("ta-helper desk: Media Foundation: ProcessInput failed ({:#x})", e.code().0);
                return Err(EncodeError::Failed);
            }
        }
        self.frames += 1;
        self.drain(&mut au)?;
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
