//! Frame protocol between the Node agent and `ta-helper desk` (design 3.6).
//!
//! A frame on the wire is:
//!
//! ```text
//! u32 length (big-endian) | u8 kind | payload
//! ```
//!
//! `length` counts the bytes that follow it: the kind byte plus the payload (so it is `1 + payload.len()`).
//! Kind 1 is a JSON control message (UTF-8, at most 64 KiB). Kind 2 is a video frame: a 16-byte header followed
//! by the encoded bytes, at most `SCREEN_MAX_FRAME_BYTES`. Everything here is platform independent.

// The video half is used from M1 on; the skeleton only checks and tests it.
#![allow(dead_code)]

use std::fmt;
use std::io::{self, Read, Write};

pub const KIND_JSON: u8 = 1;
pub const KIND_VIDEO: u8 = 2;

/// Largest JSON control message (design 3.6).
pub const MAX_JSON_BYTES: usize = 64 * 1024;
/// Mirrors `LIMITS.screenMaxFrameBytes` in `packages/protocol`.
pub const SCREEN_MAX_FRAME_BYTES: usize = 4 * 1024 * 1024;
pub const VIDEO_HEADER_BYTES: usize = 16;
/// Largest payload of any frame.
pub const MAX_PAYLOAD_BYTES: usize = VIDEO_HEADER_BYTES + SCREEN_MAX_FRAME_BYTES;

#[derive(Debug)]
pub enum ProtoError {
    Io(io::Error),
    /// The stream ended inside a frame.
    Truncated,
    /// `length` is 0 (no kind byte) or larger than any frame may be.
    BadLength(u32),
    BadKind(u8),
    JsonTooLarge(usize),
    VideoTooLarge(usize),
    VideoTooShort(usize),
}

impl fmt::Display for ProtoError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            ProtoError::Io(e) => write!(f, "i/o error: {e}"),
            ProtoError::Truncated => write!(f, "stream ended inside a frame"),
            ProtoError::BadLength(n) => write!(f, "bad frame length {n}"),
            ProtoError::BadKind(k) => write!(f, "unknown frame kind {k}"),
            ProtoError::JsonTooLarge(n) => write!(f, "JSON message of {n} bytes is too large"),
            ProtoError::VideoTooLarge(n) => write!(f, "video frame of {n} bytes is too large"),
            ProtoError::VideoTooShort(n) => write!(f, "video frame of {n} bytes has no header"),
        }
    }
}

impl std::error::Error for ProtoError {}

impl From<io::Error> for ProtoError {
    fn from(e: io::Error) -> Self {
        ProtoError::Io(e)
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Frame {
    /// The UTF-8 bytes of one JSON object.
    Json(Vec<u8>),
    /// Header and encoded bytes, still joined.
    Video(Vec<u8>),
}

impl Frame {
    pub fn kind(&self) -> u8 {
        match self {
            Frame::Json(_) => KIND_JSON,
            Frame::Video(_) => KIND_VIDEO,
        }
    }
    pub fn payload(&self) -> &[u8] {
        match self {
            Frame::Json(p) | Frame::Video(p) => p,
        }
    }
}

/// Validate the payload size for a kind. Shared by the encoder and the decoder.
pub fn check_payload(kind: u8, len: usize) -> Result<(), ProtoError> {
    match kind {
        KIND_JSON if len > MAX_JSON_BYTES => Err(ProtoError::JsonTooLarge(len)),
        KIND_JSON => Ok(()),
        KIND_VIDEO if len < VIDEO_HEADER_BYTES => Err(ProtoError::VideoTooShort(len)),
        KIND_VIDEO if len > MAX_PAYLOAD_BYTES => Err(ProtoError::VideoTooLarge(len)),
        KIND_VIDEO => Ok(()),
        other => Err(ProtoError::BadKind(other)),
    }
}

pub fn encode(kind: u8, payload: &[u8]) -> Result<Vec<u8>, ProtoError> {
    check_payload(kind, payload.len())?;
    let mut out = Vec::with_capacity(5 + payload.len());
    out.extend_from_slice(&((payload.len() as u32) + 1).to_be_bytes());
    out.push(kind);
    out.extend_from_slice(payload);
    Ok(out)
}

pub fn encode_json(json: &[u8]) -> Result<Vec<u8>, ProtoError> {
    encode(KIND_JSON, json)
}

pub fn write_frame<W: Write>(w: &mut W, kind: u8, payload: &[u8]) -> Result<(), ProtoError> {
    let bytes = encode(kind, payload)?;
    w.write_all(&bytes)?;
    w.flush()?;
    Ok(())
}

/// Reads one frame. `Ok(None)` is a clean end of stream (between frames).
pub fn read_frame<R: Read>(r: &mut R) -> Result<Option<Frame>, ProtoError> {
    let mut len_buf = [0u8; 4];
    match read_exact_or_eof(r, &mut len_buf)? {
        Fill::Eof => return Ok(None),
        Fill::Partial => return Err(ProtoError::Truncated),
        Fill::Full => {}
    }
    let len = u32::from_be_bytes(len_buf);
    // Bound the length BEFORE allocating anything.
    if len == 0 || len as usize > 1 + MAX_PAYLOAD_BYTES {
        return Err(ProtoError::BadLength(len));
    }
    let mut kind = [0u8; 1];
    r.read_exact(&mut kind).map_err(eof_is_truncated)?;
    let payload_len = len as usize - 1;
    check_payload(kind[0], payload_len)?;
    let mut payload = vec![0u8; payload_len];
    r.read_exact(&mut payload).map_err(eof_is_truncated)?;
    Ok(Some(if kind[0] == KIND_JSON { Frame::Json(payload) } else { Frame::Video(payload) }))
}

fn eof_is_truncated(e: io::Error) -> ProtoError {
    if e.kind() == io::ErrorKind::UnexpectedEof {
        ProtoError::Truncated
    } else {
        ProtoError::Io(e)
    }
}

enum Fill {
    Eof,
    Partial,
    Full,
}

fn read_exact_or_eof<R: Read>(r: &mut R, buf: &mut [u8]) -> Result<Fill, ProtoError> {
    let mut got = 0;
    while got < buf.len() {
        match r.read(&mut buf[got..]) {
            Ok(0) => return Ok(if got == 0 { Fill::Eof } else { Fill::Partial }),
            Ok(n) => got += n,
            Err(e) if e.kind() == io::ErrorKind::Interrupted => {}
            Err(e) => return Err(ProtoError::Io(e)),
        }
    }
    Ok(Fill::Full)
}

/// The 16-byte header in front of every video frame (all integers big-endian):
/// `codec u8 | flags u8 | display u16 | width u16 | height u16 | seq u32 | ts u32`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct VideoHeader {
    pub codec: u8,
    pub flags: u8,
    pub display: u16,
    pub width: u16,
    pub height: u16,
    pub seq: u32,
    /// Milliseconds, wrapping.
    pub ts: u32,
}

pub const CODEC_H264: u8 = 1;
pub const CODEC_JPEG: u8 = 2;
pub const FLAG_KEYFRAME: u8 = 1;

impl VideoHeader {
    pub fn to_bytes(&self) -> [u8; VIDEO_HEADER_BYTES] {
        let mut b = [0u8; VIDEO_HEADER_BYTES];
        b[0] = self.codec;
        b[1] = self.flags;
        b[2..4].copy_from_slice(&self.display.to_be_bytes());
        b[4..6].copy_from_slice(&self.width.to_be_bytes());
        b[6..8].copy_from_slice(&self.height.to_be_bytes());
        b[8..12].copy_from_slice(&self.seq.to_be_bytes());
        b[12..16].copy_from_slice(&self.ts.to_be_bytes());
        b
    }

    pub fn parse(b: &[u8]) -> Option<VideoHeader> {
        if b.len() < VIDEO_HEADER_BYTES {
            return None;
        }
        Some(VideoHeader {
            codec: b[0],
            flags: b[1],
            display: u16::from_be_bytes([b[2], b[3]]),
            width: u16::from_be_bytes([b[4], b[5]]),
            height: u16::from_be_bytes([b[6], b[7]]),
            seq: u32::from_be_bytes([b[8], b[9], b[10], b[11]]),
            ts: u32::from_be_bytes([b[12], b[13], b[14], b[15]]),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Cursor;

    #[test]
    fn json_round_trip_and_wire_layout() {
        let wire = encode_json(b"{\"t\":\"hello\"}").unwrap();
        assert_eq!(&wire[..5], &[0, 0, 0, 14, 1]);
        let f = read_frame(&mut Cursor::new(wire)).unwrap().unwrap();
        assert_eq!(f, Frame::Json(b"{\"t\":\"hello\"}".to_vec()));
    }

    #[test]
    fn several_frames_then_clean_eof() {
        let mut wire = encode_json(b"{}").unwrap();
        wire.extend(encode_json(b"{\"a\":1}").unwrap());
        let mut c = Cursor::new(wire);
        assert!(read_frame(&mut c).unwrap().is_some());
        assert!(read_frame(&mut c).unwrap().is_some());
        assert!(read_frame(&mut c).unwrap().is_none());
    }

    #[test]
    fn truncated_streams_are_errors_not_eof() {
        let wire = encode_json(b"{\"t\":\"x\"}").unwrap();
        for cut in 1..wire.len() {
            let r = read_frame(&mut Cursor::new(wire[..cut].to_vec()));
            assert!(matches!(r, Err(ProtoError::Truncated)), "cut at {cut}: {r:?}");
        }
    }

    #[test]
    fn rejects_zero_and_huge_lengths_without_allocating() {
        assert!(matches!(read_frame(&mut Cursor::new(vec![0, 0, 0, 0])), Err(ProtoError::BadLength(0))));
        assert!(matches!(read_frame(&mut Cursor::new(vec![0xff, 0xff, 0xff, 0xff, 1])), Err(ProtoError::BadLength(_))));
    }

    #[test]
    fn rejects_unknown_kind_and_oversize_json() {
        assert!(matches!(read_frame(&mut Cursor::new(vec![0, 0, 0, 2, 9, 0])), Err(ProtoError::BadKind(9))));
        let mut wire = ((MAX_JSON_BYTES as u32) + 2).to_be_bytes().to_vec();
        wire.push(KIND_JSON);
        wire.extend(vec![b' '; MAX_JSON_BYTES + 1]);
        assert!(matches!(read_frame(&mut Cursor::new(wire)), Err(ProtoError::JsonTooLarge(_))));
        assert!(matches!(encode_json(&vec![b' '; MAX_JSON_BYTES + 1]), Err(ProtoError::JsonTooLarge(_))));
        assert!(encode_json(&vec![b' '; MAX_JSON_BYTES]).is_ok());
    }

    #[test]
    fn video_frames_need_a_header_and_a_size_bound() {
        assert!(matches!(encode(KIND_VIDEO, &[0u8; 15]), Err(ProtoError::VideoTooShort(15))));
        assert!(encode(KIND_VIDEO, &[0u8; 16]).is_ok());
        assert!(encode(KIND_VIDEO, &vec![0u8; MAX_PAYLOAD_BYTES]).is_ok());
        assert!(matches!(encode(KIND_VIDEO, &vec![0u8; MAX_PAYLOAD_BYTES + 1]), Err(ProtoError::VideoTooLarge(_))));
    }

    #[test]
    fn video_header_round_trip() {
        let h = VideoHeader { codec: CODEC_H264, flags: FLAG_KEYFRAME, display: 2, width: 1920, height: 1080, seq: 0xdead_beef, ts: 12345 };
        let b = h.to_bytes();
        assert_eq!(b.len(), 16);
        assert_eq!(&b[..8], &[1, 1, 0, 2, 7, 128, 4, 56]);
        assert_eq!(VideoHeader::parse(&b), Some(h));
        assert_eq!(VideoHeader::parse(&b[..15]), None);
        let mut payload = b.to_vec();
        payload.extend_from_slice(&[0, 0, 0, 1, 0x67]);
        let wire = encode(KIND_VIDEO, &payload).unwrap();
        assert_eq!(read_frame(&mut Cursor::new(wire)).unwrap().unwrap(), Frame::Video(payload));
    }
}
