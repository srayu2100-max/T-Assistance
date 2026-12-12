//! Scaling, change detection, and the JPEG and H.264 encoders for captured frames (design D1: H.264 is the primary
//! codec when Cisco's OpenH264 library is present, JPEG is the fallback and always available).
//!
//! Pure functions: no I/O, no clock, tested on any machine.

use crate::platform::RawFrame;
use jpeg_encoder::{ColorType, Encoder};
use openh264::encoder::{BitRate, Complexity, Encoder as H264Enc, EncoderConfig, FrameRate, FrameType, RateControlMode, UsageType};
use openh264::formats::{BgraSliceU8, YUVBuffer};
use openh264::OpenH264API;
use std::path::PathBuf;

/// Width after scaling: never larger than the source, never larger than `max_width`, at least 1.
pub fn target_size(src_w: u32, src_h: u32, max_width: u32) -> (u32, u32) {
    if src_w == 0 || src_h == 0 {
        return (1, 1);
    }
    if src_w <= max_width.max(1) {
        return (src_w, src_h);
    }
    let w = max_width.max(1);
    let h = ((src_h as u64 * w as u64 + src_w as u64 / 2) / src_w as u64).max(1) as u32;
    (w, h)
}

/// Box (area) average down to `dst_w` x `dst_h`. Returns the source unchanged when the size already matches.
pub fn scale(frame: &RawFrame, dst_w: u32, dst_h: u32) -> RawFrame {
    if frame.width == dst_w && frame.height == dst_h {
        return frame.clone();
    }
    let (sw, sh) = (frame.width as usize, frame.height as usize);
    let (dw, dh) = (dst_w as usize, dst_h as usize);
    let mut out = vec![0u8; dw * dh * 4];
    for dy in 0..dh {
        let y0 = dy * sh / dh;
        let y1 = (((dy + 1) * sh).div_ceil(dh)).clamp(y0 + 1, sh);
        for dx in 0..dw {
            let x0 = dx * sw / dw;
            let x1 = (((dx + 1) * sw).div_ceil(dw)).clamp(x0 + 1, sw);
            let mut acc = [0u32; 3];
            for y in y0..y1 {
                let row = &frame.bgra[(y * sw + x0) * 4..(y * sw + x1) * 4];
                for px in row.chunks_exact(4) {
                    acc[0] += px[0] as u32;
                    acc[1] += px[1] as u32;
                    acc[2] += px[2] as u32;
                }
            }
            let n = ((y1 - y0) * (x1 - x0)) as u32;
            let o = (dy * dw + dx) * 4;
            out[o] = (acc[0] / n) as u8;
            out[o + 1] = (acc[1] / n) as u8;
            out[o + 2] = (acc[2] / n) as u8;
            out[o + 3] = 255;
        }
    }
    RawFrame { width: dst_w, height: dst_h, bgra: out }
}

/// A fast 64-bit fingerprint of the pixels, to skip frames that did not change.
pub fn fingerprint(frame: &RawFrame) -> u64 {
    let mut h: u64 = 0xcbf2_9ce4_8422_2325 ^ ((frame.width as u64) << 32 | frame.height as u64);
    let mut chunks = frame.bgra.chunks_exact(8);
    for c in &mut chunks {
        let v = u64::from_le_bytes([c[0], c[1], c[2], c[3], c[4], c[5], c[6], c[7]]);
        h = (h ^ v).wrapping_mul(0x0000_0100_0000_01b3);
        h ^= h >> 29;
    }
    for b in chunks.remainder() {
        h = (h ^ *b as u64).wrapping_mul(0x0000_0100_0000_01b3);
    }
    h
}

#[derive(Debug, PartialEq, Eq)]
pub enum EncodeError {
    /// JPEG stores sizes in 16 bits.
    TooLarge,
    Failed,
}

/// Baseline JPEG of a frame (alpha ignored).
pub fn jpeg(frame: &RawFrame, quality: u8) -> Result<Vec<u8>, EncodeError> {
    if frame.width == 0 || frame.height == 0 || frame.width > 65535 || frame.height > 65535 {
        return Err(EncodeError::TooLarge);
    }
    if frame.bgra.len() != frame.width as usize * frame.height as usize * 4 {
        return Err(EncodeError::Failed);
    }
    let mut out = Vec::with_capacity(frame.bgra.len() / 8);
    let enc = Encoder::new(&mut out, quality.clamp(1, 100));
    enc.encode(&frame.bgra, frame.width as u16, frame.height as u16, ColorType::Bgra).map_err(|_| EncodeError::Failed)?;
    Ok(out)
}

// ------------------------------------------------------------------ H.264

/// Opens the OpenH264 library, or None when it is not there. Production loads Cisco's own binary (its SHA-256 is
/// checked against the list of released builds); that binary carries Cisco's patent licence, which a copy compiled
/// from source would not. Tests compile the source copy.
pub type H264Provider = fn() -> Option<OpenH264API>;

/// Where the Cisco library is: `TA_OPENH264` (an absolute path, set by the installer), or next to the helper.
pub fn library_path() -> Option<PathBuf> {
    if let Some(p) = std::env::var_os("TA_OPENH264") {
        let p = PathBuf::from(p);
        return if p.is_absolute() && p.is_file() { Some(p) } else { None };
    }
    let dir = std::env::current_exe().ok()?.parent()?.to_path_buf();
    std::fs::read_dir(dir).ok()?.filter_map(Result::ok).map(|e| e.path()).find(|p| {
        let n = p.file_name().and_then(|n| n.to_str()).unwrap_or("").to_ascii_lowercase();
        (n.starts_with("openh264-") || n.starts_with("libopenh264-")) && (n.ends_with(".dll") || n.ends_with(".dylib") || n.contains(".so"))
    })
}

pub fn load_cisco_library() -> Option<OpenH264API> {
    OpenH264API::from_blob_path(library_path()?).ok()
}

pub fn h264_provider() -> Option<H264Provider> {
    Some(load_cisco_library as H264Provider)
}

/// Even width and height, as H.264 4:2:0 needs.
pub fn even(w: u32, h: u32) -> (u32, u32) {
    ((w & !1).max(2), (h & !1).max(2))
}

/// The bitrate for a stream: about a twentieth of a bit per pixel and frame, within what a home uplink carries.
pub fn h264_bitrate(w: u32, h: u32, fps: u32) -> u32 {
    ((w as u64 * h as u64 * fps as u64) / 12).clamp(400_000, 6_000_000) as u32
}

pub struct H264 {
    enc: H264Enc,
    yuv: YUVBuffer,
    w: u32,
    h: u32,
}

impl H264 {
    pub fn open(api: OpenH264API, w: u32, h: u32, fps: u32) -> Result<H264, EncodeError> {
        if w < 2 || h < 2 || w % 2 != 0 || h % 2 != 0 || w > 3840 || h > 2160 {
            return Err(EncodeError::TooLarge);
        }
        let cfg = EncoderConfig::new()
            .usage_type(UsageType::ScreenContentRealTime)
            .rate_control_mode(RateControlMode::Bitrate)
            .bitrate(BitRate::from_bps(h264_bitrate(w, h, fps)))
            .max_frame_rate(FrameRate::from_hz(fps as f32))
            .complexity(Complexity::Low)
            .skip_frames(true);
        let enc = H264Enc::with_api_config(api, cfg).map_err(|_| EncodeError::Failed)?;
        Ok(H264 { enc, yuv: YUVBuffer::new(w as usize, h as usize), w, h })
    }

    pub fn size(&self) -> (u32, u32) {
        (self.w, self.h)
    }

    /// One Annex B access unit, and whether it is a keyframe (SPS and PPS come with every one). Empty when the encoder
    /// skipped the frame.
    pub fn encode(&mut self, frame: &RawFrame, key: bool) -> Result<(Vec<u8>, bool), EncodeError> {
        if frame.width != self.w || frame.height != self.h || frame.bgra.len() != self.w as usize * self.h as usize * 4 {
            return Err(EncodeError::Failed);
        }
        if key {
            self.enc.force_intra_frame();
        }
        self.yuv.read_bgra8(BgraSliceU8::new(&frame.bgra, (self.w as usize, self.h as usize)));
        let bits = self.enc.encode(&self.yuv).map_err(|_| EncodeError::Failed)?;
        let is_key = matches!(bits.frame_type(), FrameType::IDR | FrameType::I);
        if matches!(bits.frame_type(), FrameType::Invalid) {
            return Err(EncodeError::Failed);
        }
        // The rate control may skip a frame to hold the bitrate: nothing to send this time.
        let out = if matches!(bits.frame_type(), FrameType::Skip) { Vec::new() } else { bits.to_vec() };
        Ok((out, is_key))
    }
}

#[cfg(test)]
pub fn test_h264_provider() -> Option<H264Provider> {
    Some((|| Some(OpenH264API::from_source())) as H264Provider)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn solid(w: u32, h: u32, b: u8, g: u8, r: u8) -> RawFrame {
        let mut v = Vec::new();
        for _ in 0..w * h {
            v.extend_from_slice(&[b, g, r, 255]);
        }
        RawFrame { width: w, height: h, bgra: v }
    }

    fn pattern(w: u32, h: u32, shift: u32) -> RawFrame {
        let mut v = Vec::new();
        for y in 0..h {
            for x in 0..w {
                v.extend_from_slice(&[((x + shift) * 4) as u8, (y * 4) as u8, 128, 255]);
            }
        }
        RawFrame { width: w, height: h, bgra: v }
    }

    #[test]
    fn h264_gives_annexb_keyframes_with_parameter_sets_and_smaller_deltas() {
        let api = openh264::OpenH264API::from_source();
        let mut e = H264::open(api, 128, 96, 10).unwrap();
        let (k, is_key) = e.encode(&pattern(128, 96, 0), false).unwrap();
        assert!(is_key, "the first access unit is a keyframe");
        assert_eq!(&k[..4], &[0, 0, 0, 1]);
        let nal_types: Vec<u8> = k.windows(5).filter(|w| w[..4] == [0, 0, 0, 1]).map(|w| w[4] & 0x1f).collect();
        assert!(nal_types.contains(&7) && nal_types.contains(&8) && nal_types.contains(&5), "SPS, PPS and IDR: {nal_types:?}");
        let (d, d_key) = e.encode(&pattern(128, 96, 1), false).unwrap();
        assert!(!d_key);
        assert!(d.len() < k.len());
        let (k2, k2_key) = e.encode(&pattern(128, 96, 2), true).unwrap();
        assert!(k2_key, "a keyframe on request");
        assert!(k2.windows(5).any(|w| w[..4] == [0, 0, 0, 1] && w[4] & 0x1f == 7));
    }

    #[test]
    fn h264_output_decodes_to_the_same_size() {
        let mut e = H264::open(openh264::OpenH264API::from_source(), 64, 48, 10).unwrap();
        let (k, _) = e.encode(&pattern(64, 48, 0), false).unwrap();
        let mut d = openh264::decoder::Decoder::new().unwrap();
        let yuv = d.decode(&k).unwrap().expect("a picture");
        use openh264::formats::YUVSource;
        assert_eq!(yuv.dimensions(), (64, 48));
    }

    #[test]
    fn h264_refuses_odd_and_oversize_dimensions() {
        let api = || openh264::OpenH264API::from_source();
        assert!(H264::open(api(), 63, 48, 10).is_err());
        assert!(H264::open(api(), 4000, 2000, 10).is_err());
        assert_eq!(even(1921, 1081), (1920, 1080));
        assert!(h264_bitrate(1920, 1080, 15) <= 6_000_000 && h264_bitrate(64, 48, 5) >= 400_000);
    }

    #[test]
    fn target_size_keeps_aspect_and_never_upscales() {
        assert_eq!(target_size(1920, 1080, 1920), (1920, 1080));
        assert_eq!(target_size(3840, 2160, 1920), (1920, 1080));
        assert_eq!(target_size(800, 600, 1920), (800, 600));
        assert_eq!(target_size(1000, 1, 10), (10, 1));
        assert_eq!(target_size(0, 0, 100), (1, 1));
    }

    #[test]
    fn scaling_averages_and_keeps_solid_colours() {
        let s = scale(&solid(8, 8, 10, 20, 30), 4, 4);
        assert_eq!((s.width, s.height, s.bgra.len()), (4, 4, 64));
        assert!(s.bgra.chunks_exact(4).all(|p| p == [10, 20, 30, 255]));
        // A black and white half averages to grey in a 1x1 result.
        let mut f = solid(2, 1, 0, 0, 0);
        f.bgra[4..8].copy_from_slice(&[255, 255, 255, 255]);
        let one = scale(&f, 1, 1);
        assert_eq!(&one.bgra[..3], &[127, 127, 127]);
        // Odd sizes never read outside the source.
        let odd = scale(&solid(7, 5, 1, 2, 3), 3, 2);
        assert_eq!(odd.bgra.len(), 3 * 2 * 4);
    }

    #[test]
    fn fingerprint_changes_with_a_single_pixel_and_with_size() {
        let a = solid(16, 16, 1, 2, 3);
        let mut b = a.clone();
        assert_eq!(fingerprint(&a), fingerprint(&b));
        b.bgra[17] ^= 1;
        assert_ne!(fingerprint(&a), fingerprint(&b));
        assert_ne!(fingerprint(&solid(16, 16, 1, 2, 3)), fingerprint(&solid(8, 32, 1, 2, 3)));
    }

    #[test]
    fn jpeg_is_a_valid_baseline_file_with_the_right_size() {
        let out = jpeg(&solid(64, 48, 200, 100, 50), 60).unwrap();
        assert_eq!(&out[..2], &[0xff, 0xd8]);
        assert_eq!(&out[out.len() - 2..], &[0xff, 0xd9]);
        // SOF0 carries height then width.
        let sof = out.windows(2).position(|w| w == [0xff, 0xc0]).expect("baseline SOF0 marker");
        let h = u16::from_be_bytes([out[sof + 5], out[sof + 6]]);
        let w = u16::from_be_bytes([out[sof + 7], out[sof + 8]]);
        assert_eq!((w, h), (64, 48));
        assert!(jpeg(&RawFrame { width: 0, height: 0, bgra: vec![] }, 60).is_err());
        assert!(jpeg(&RawFrame { width: 2, height: 2, bgra: vec![0; 3] }, 60).is_err());
    }
}
