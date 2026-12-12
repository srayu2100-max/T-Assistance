//! H.264 from the operating system's own encoder (design D1): the traits the desk loop uses, the limits, and the pure
//! byte helpers that both OS backends share (Annex B parsing, AVCC conversion, BGRA to NV12). Media Foundation lives in
//! `win/mf.rs` and VideoToolbox in `mac/vt.rs`. There is no encoder library to load: where the OS has no H.264
//! encoder (Windows N editions, Linux, an encoder that fails to open) the desk uses JPEG and says why in `hello`.
//!
//! Everything here is pure, so it is tested on any machine; the backends are tested through the traits with a mock.

// Some items are used by one platform only (the AVCC conversion by macOS, `NoH264` by Linux).
#![allow(dead_code)]

use crate::encode::EncodeError;
use crate::platform::RawFrame;
use std::sync::Arc;

pub const MAX_WIDTH: u32 = 3840;
pub const MAX_HEIGHT: u32 = 2160;

/// One running encoder. It is created and used on the capture thread only, so it need not be `Send` (COM objects and
/// VideoToolbox sessions are tied to their thread).
pub trait H264Encoder {
    fn size(&self) -> (u32, u32);
    /// One Annex B access unit and whether it is a keyframe (SPS and PPS come with every keyframe). The unit is empty
    /// when the encoder skipped the frame; the caller keeps any keyframe request until a keyframe really comes out.
    fn encode(&mut self, frame: &RawFrame, key: bool) -> Result<(Vec<u8>, bool), EncodeError>;
}

/// What the OS offers. Stateless, so it may be shared between the desk thread and the capture thread.
pub trait H264Factory: Send + Sync {
    /// Ok when this system has an H.264 encoder that opens, else why not (a short text that is safe to show).
    fn availability(&self) -> Result<(), String>;
    /// Opens an encoder for exactly `w` x `h` (already checked by `open`).
    fn open_unchecked(&self, w: u32, h: u32, fps: u32) -> Result<Box<dyn H264Encoder>, EncodeError>;
}

pub type H264Provider = Arc<dyn H264Factory>;

/// Used where there is no OS encoder.
pub struct NoH264(pub String);

impl H264Factory for NoH264 {
    fn availability(&self) -> Result<(), String> {
        Err(self.0.clone())
    }
    fn open_unchecked(&self, _w: u32, _h: u32, _fps: u32) -> Result<Box<dyn H264Encoder>, EncodeError> {
        Err(EncodeError::Failed)
    }
}

/// Even width and height, as H.264 4:2:0 needs.
pub fn even(w: u32, h: u32) -> (u32, u32) {
    ((w & !1).max(2), (h & !1).max(2))
}

/// The size limits every backend shares: even, at least 2x2, at most 3840x2160. Anything else is JPEG.
pub fn check_size(w: u32, h: u32) -> Result<(), EncodeError> {
    if w < 2 || h < 2 || w % 2 != 0 || h % 2 != 0 || w > MAX_WIDTH || h > MAX_HEIGHT {
        return Err(EncodeError::TooLarge);
    }
    Ok(())
}

pub fn open(f: &dyn H264Factory, w: u32, h: u32, fps: u32) -> Result<Box<dyn H264Encoder>, EncodeError> {
    check_size(w, h)?;
    f.open_unchecked(w, h, fps)
}

/// The bitrate for a stream: about a twelfth of a bit per pixel and frame, within what a home uplink carries.
pub fn bitrate(w: u32, h: u32, fps: u32) -> u32 {
    ((w as u64 * h as u64 * fps as u64) / 12).clamp(400_000, 6_000_000) as u32
}

/// Why the status text of an OS failure is safe to put in `hello`: printable ASCII, short.
pub fn reason_text(s: &str) -> String {
    s.chars().filter(|c| c.is_ascii_graphic() || *c == ' ').take(160).collect()
}

// ------------------------------------------------------------------ Annex B

pub const NAL_IDR: u8 = 5;
pub const NAL_SPS: u8 = 7;
pub const NAL_PPS: u8 = 8;

/// The NAL units of an Annex B stream as (type, start of the NAL header, end), start codes of 3 or 4 bytes.
pub fn nals(data: &[u8]) -> Vec<(u8, usize, usize)> {
    let mut starts = Vec::new();
    let mut i = 0;
    while i + 3 <= data.len() {
        if data[i] == 0 && data[i + 1] == 0 && data[i + 2] == 1 {
            starts.push(i + 3);
            i += 3;
        } else {
            i += 1;
        }
    }
    let mut out = Vec::new();
    for (n, s) in starts.iter().enumerate() {
        if *s >= data.len() {
            continue;
        }
        let mut end = if n + 1 < starts.len() { starts[n + 1] - 3 } else { data.len() };
        // A four byte start code leaves one zero byte at the end of the previous unit.
        while end > *s && data[end - 1] == 0 && n + 1 < starts.len() {
            end -= 1;
        }
        out.push((data[*s] & 0x1f, *s, end));
    }
    out
}

pub fn has_nal(data: &[u8], t: u8) -> bool {
    nals(data).iter().any(|n| n.0 == t)
}

/// Makes a keyframe self-contained: when the unit holds an IDR slice but no SPS and PPS, `sps` and `pps` (the bytes
/// of the NAL units, without start codes) are put in front. Other units are returned as they are.
pub fn with_parameter_sets(au: Vec<u8>, sps: Option<&[u8]>, pps: Option<&[u8]>) -> Vec<u8> {
    if !has_nal(&au, NAL_IDR) || (has_nal(&au, NAL_SPS) && has_nal(&au, NAL_PPS)) {
        return au;
    }
    let (Some(sps), Some(pps)) = (sps, pps) else { return au };
    let mut out = Vec::with_capacity(au.len() + sps.len() + pps.len() + 8);
    out.extend_from_slice(&[0, 0, 0, 1]);
    out.extend_from_slice(sps);
    out.extend_from_slice(&[0, 0, 0, 1]);
    out.extend_from_slice(pps);
    out.extend_from_slice(&au);
    out
}

/// The first SPS and PPS found in an Annex B unit (bytes without start codes).
pub fn find_parameter_sets(au: &[u8]) -> (Option<Vec<u8>>, Option<Vec<u8>>) {
    let (mut sps, mut pps) = (None, None);
    for (t, s, e) in nals(au) {
        if t == NAL_SPS && sps.is_none() {
            sps = Some(au[s..e].to_vec());
        } else if t == NAL_PPS && pps.is_none() {
            pps = Some(au[s..e].to_vec());
        }
    }
    (sps, pps)
}

/// A sample in AVCC form (each NAL unit behind a big-endian length of `len_size` bytes, which VideoToolbox gives) as
/// Annex B. When `key` is set the SPS and PPS go in front. None when a length runs past the data.
pub fn avcc_to_annexb(data: &[u8], len_size: usize, key: bool, sps: &[u8], pps: &[u8]) -> Option<Vec<u8>> {
    if !(1..=4).contains(&len_size) {
        return None;
    }
    let mut out = Vec::with_capacity(data.len() + sps.len() + pps.len() + 16);
    if key {
        out.extend_from_slice(&[0, 0, 0, 1]);
        out.extend_from_slice(sps);
        out.extend_from_slice(&[0, 0, 0, 1]);
        out.extend_from_slice(pps);
    }
    let mut i = 0;
    while i < data.len() {
        if i + len_size > data.len() {
            return None;
        }
        let mut n = 0usize;
        for b in &data[i..i + len_size] {
            n = (n << 8) | *b as usize;
        }
        i += len_size;
        if n == 0 || i + n > data.len() {
            return None;
        }
        out.extend_from_slice(&[0, 0, 0, 1]);
        out.extend_from_slice(&data[i..i + n]);
        i += n;
    }
    Some(out)
}

// ------------------------------------------------------------------ pixels

/// BGRA to NV12 (BT.601, limited range), `w` and `h` even. Y plane, then interleaved U and V at half size.
pub fn bgra_to_nv12(frame: &RawFrame) -> Option<Vec<u8>> {
    let (w, h) = (frame.width as usize, frame.height as usize);
    if w == 0 || h == 0 || w % 2 != 0 || h % 2 != 0 || frame.bgra.len() != w * h * 4 {
        return None;
    }
    let mut out = vec![0u8; w * h * 3 / 2];
    let (yp, uv) = out.split_at_mut(w * h);
    for y in 0..h {
        for x in 0..w {
            let p = &frame.bgra[(y * w + x) * 4..];
            let (b, g, r) = (p[0] as i32, p[1] as i32, p[2] as i32);
            yp[y * w + x] = (((66 * r + 129 * g + 25 * b + 128) >> 8) + 16).clamp(0, 255) as u8;
        }
    }
    for cy in 0..h / 2 {
        for cx in 0..w / 2 {
            let (mut sb, mut sg, mut sr) = (0i32, 0i32, 0i32);
            for (dy, dx) in [(0, 0), (0, 1), (1, 0), (1, 1)] {
                let p = &frame.bgra[((cy * 2 + dy) * w + cx * 2 + dx) * 4..];
                sb += p[0] as i32;
                sg += p[1] as i32;
                sr += p[2] as i32;
            }
            let (b, g, r) = ((sb + 2) / 4, (sg + 2) / 4, (sr + 2) / 4);
            let u = (((-38 * r - 74 * g + 112 * b + 128) >> 8) + 128).clamp(0, 255) as u8;
            let v = (((112 * r - 94 * g - 18 * b + 128) >> 8) + 128).clamp(0, 255) as u8;
            uv[cy * w + cx * 2] = u;
            uv[cy * w + cx * 2 + 1] = v;
        }
    }
    Some(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn au(types: &[u8]) -> Vec<u8> {
        let mut v = Vec::new();
        for t in types {
            v.extend_from_slice(&[0, 0, 0, 1, *t, 0xAA, 0xBB]);
        }
        v
    }

    #[test]
    fn size_limits_are_even_at_least_two_and_within_4k() {
        assert!(check_size(1920, 1080).is_ok() && check_size(3840, 2160).is_ok() && check_size(2, 2).is_ok());
        for (w, h) in [(63, 48), (64, 47), (0, 0), (1, 2), (3842, 2160), (3840, 2162), (4096, 2304)] {
            assert_eq!(check_size(w, h), Err(EncodeError::TooLarge), "{w}x{h}");
        }
        assert_eq!(even(1921, 1081), (1920, 1080));
        assert_eq!(even(1, 1), (2, 2));
        assert!(bitrate(1920, 1080, 15) <= 6_000_000 && bitrate(64, 48, 5) >= 400_000);
    }

    #[test]
    fn nals_are_found_with_three_and_four_byte_start_codes() {
        let mut d = au(&[7, 8]);
        d.extend_from_slice(&[0, 0, 1, 0x65, 1, 2, 3]);
        let n = nals(&d);
        assert_eq!(n.iter().map(|x| x.0).collect::<Vec<_>>(), vec![7, 8, 5]);
        assert_eq!(&d[n[0].1..n[0].2], &[0x07, 0xAA, 0xBB]);
        assert!(has_nal(&d, NAL_IDR) && !has_nal(&d, 1));
        assert!(nals(&[]).is_empty() && nals(&[0, 0, 1]).is_empty());
    }

    #[test]
    fn a_keyframe_without_parameter_sets_gets_them_and_others_are_left_alone() {
        let sps = [0x67, 1, 2];
        let pps = [0x68, 3];
        let key = au(&[5]);
        let out = with_parameter_sets(key.clone(), Some(&sps), Some(&pps));
        assert_eq!(nals(&out).iter().map(|x| x.0).collect::<Vec<_>>(), vec![7, 8, 5]);
        assert_eq!(with_parameter_sets(au(&[7, 8, 5]), Some(&sps), Some(&pps)), au(&[7, 8, 5]));
        assert_eq!(with_parameter_sets(au(&[1]), Some(&sps), Some(&pps)), au(&[1]));
        assert_eq!(with_parameter_sets(key.clone(), None, Some(&pps)), key, "nothing to add when they are not known");
        let (s, p) = find_parameter_sets(&au(&[7, 8, 5]));
        assert_eq!((s, p), (Some(vec![7, 0xAA, 0xBB]), Some(vec![8, 0xAA, 0xBB])));
    }

    #[test]
    fn avcc_becomes_annexb_and_bad_lengths_are_refused() {
        let sample = [0, 0, 0, 3, 0x65, 9, 9, 0, 0, 0, 2, 0x41, 7];
        let out = avcc_to_annexb(&sample, 4, true, &[0x67, 1], &[0x68, 2]).unwrap();
        assert_eq!(out, vec![0, 0, 0, 1, 0x67, 1, 0, 0, 0, 1, 0x68, 2, 0, 0, 0, 1, 0x65, 9, 9, 0, 0, 0, 1, 0x41, 7]);
        let delta = avcc_to_annexb(&sample[7..], 4, false, &[], &[]).unwrap();
        assert_eq!(delta, vec![0, 0, 0, 1, 0x41, 7]);
        assert!(avcc_to_annexb(&[0, 0, 0, 9, 1], 4, false, &[], &[]).is_none());
        assert!(avcc_to_annexb(&[0, 0, 0, 0], 4, false, &[], &[]).is_none());
        assert!(avcc_to_annexb(&[0, 1], 4, false, &[], &[]).is_none());
        assert!(avcc_to_annexb(&sample, 0, false, &[], &[]).is_none());
        assert_eq!(avcc_to_annexb(&[0, 2, 0x41, 7], 2, false, &[], &[]).unwrap(), vec![0, 0, 0, 1, 0x41, 7]);
    }

    #[test]
    fn nv12_has_the_right_size_and_grey_and_white_values() {
        let f = RawFrame { width: 4, height: 2, bgra: [255u8, 255, 255, 255].repeat(8) };
        let n = bgra_to_nv12(&f).unwrap();
        assert_eq!(n.len(), 4 * 2 * 3 / 2);
        assert!(n[..8].iter().all(|y| *y == 235), "white is Y 235");
        assert!(n[8..].iter().all(|c| (*c as i32 - 128).abs() <= 1), "no colour");
        let black = RawFrame { width: 2, height: 2, bgra: [0u8, 0, 0, 255].repeat(4) };
        assert!(bgra_to_nv12(&black).unwrap()[..4].iter().all(|y| *y == 16));
        assert!(bgra_to_nv12(&RawFrame { width: 3, height: 2, bgra: vec![0; 24] }).is_none());
        assert!(bgra_to_nv12(&RawFrame { width: 2, height: 2, bgra: vec![0; 3] }).is_none());
    }

    #[test]
    fn nothing_available_says_why_and_never_opens() {
        let n = NoH264("no encoder".into());
        assert_eq!(n.availability(), Err("no encoder".to_string()));
        assert!(open(&n, 64, 48, 10).is_err());
        assert_eq!(open(&n, 63, 48, 10).err(), Some(EncodeError::TooLarge));
        assert_eq!(reason_text("a\u{1}b\nc é"), "abc ");
    }
}
