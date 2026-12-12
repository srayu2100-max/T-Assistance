//! Scaling, change detection and JPEG encoding of captured frames (design D1: JPEG is the fallback encoder, and in
//! this build the only one; H.264 needs the OS encoders, see the hardware checklist).
//!
//! Pure functions: no I/O, no clock, tested on any machine.

use crate::platform::RawFrame;
use jpeg_encoder::{ColorType, Encoder};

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
