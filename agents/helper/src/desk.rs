//! `ta-helper desk`: the stdio host (design 3.6). This is the M2 skeleton: it speaks the frame protocol, answers the
//! handshake and `displays`, and answers everything that needs a screen with an `unsupported` error. Capture, input,
//! the banner and consent windows arrive with M1 and M4 behind the same loop.
//!
//! The helper opens no ports and makes no network calls. It exits when its stdin closes.

use crate::proto::{self, Frame, ProtoError};
use serde_json::{json, Value};
use std::io::{Read, Write};

/// Version of the frame protocol and message set. The agent refuses a helper with another number.
pub const PROTOCOL_VERSION: u32 = 1;

pub fn platform_name() -> &'static str {
    if cfg!(windows) {
        "windows"
    } else if cfg!(target_os = "macos") {
        "macos"
    } else {
        "linux"
    }
}

/// Messages the agent may send (design 3.6). Anything else is an `error`.
const KNOWN: &[&str] = &[
    "hello", "displays", "capture.start", "capture.stop", "capture.keyframe", "capture.rate", "input", "banner.show",
    "banner.hide", "consent.ask", "sas.ask", "permission.check", "permission.request", "presence", "tray.enable",
];

fn send<W: Write>(w: &mut W, v: &Value) -> Result<(), ProtoError> {
    let bytes = serde_json::to_vec(v).expect("serialisable");
    proto::write_frame(w, proto::KIND_JSON, &bytes)
}

fn error<W: Write>(w: &mut W, code: &str, message: &str) -> Result<(), ProtoError> {
    send(w, &json!({ "t": "error", "code": code, "message": message }))
}

/// Handles one decoded control message. Returns `Ok(false)` when the helper should stop.
pub fn handle<W: Write>(msg: &Value, w: &mut W) -> Result<bool, ProtoError> {
    let t = match msg.get("t").and_then(Value::as_str) {
        Some(t) => t,
        None => {
            error(w, "bad_message", "a message needs a string field t")?;
            return Ok(true);
        }
    };
    if !KNOWN.contains(&t) {
        error(w, "bad_message", "unknown message type")?;
        return Ok(true);
    }
    match t {
        "hello" => {
            let want = msg.get("version").and_then(Value::as_u64);
            if want != Some(PROTOCOL_VERSION as u64) {
                error(w, "version", &format!("this helper speaks protocol {PROTOCOL_VERSION}"))?;
                return Ok(false);
            }
            send(
                w,
                &json!({ "t": "hello", "version": PROTOCOL_VERSION, "platform": platform_name(), "encoders": [], "features": [] }),
            )?;
        }
        "displays" => send(w, &json!({ "t": "displays", "list": [] }))?,
        // Stopping something that is not running is not an error.
        "capture.stop" | "capture.keyframe" | "capture.rate" | "banner.hide" => {}
        _ => error(w, "unsupported", &format!("{t} is not available in this helper build"))?,
    }
    Ok(true)
}

/// The main loop over any reader and writer (a pipe in production, memory in tests).
pub fn run<R: Read, W: Write>(r: &mut R, w: &mut W) -> Result<(), ProtoError> {
    loop {
        match proto::read_frame(r)? {
            None => return Ok(()),
            Some(Frame::Video(_)) => {
                // The agent never sends video; a malformed peer is dropped.
                error(w, "bad_message", "video frames only travel from the helper to the agent")?;
                return Ok(());
            }
            Some(Frame::Json(bytes)) => {
                let msg: Value = match serde_json::from_slice(&bytes) {
                    Ok(v) => v,
                    Err(_) => {
                        error(w, "bad_message", "the message is not valid JSON")?;
                        continue;
                    }
                };
                if !handle(&msg, w)? {
                    return Ok(());
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Cursor;

    fn frames(msgs: &[Value]) -> Vec<u8> {
        let mut out = Vec::new();
        for m in msgs {
            out.extend(proto::encode_json(&serde_json::to_vec(m).unwrap()).unwrap());
        }
        out
    }

    fn replies(out: Vec<u8>) -> Vec<Value> {
        let mut c = Cursor::new(out);
        let mut v = Vec::new();
        while let Some(Frame::Json(b)) = proto::read_frame(&mut c).unwrap() {
            v.push(serde_json::from_slice(&b).unwrap());
        }
        v
    }

    #[test]
    fn handshake_displays_and_unsupported() {
        let input = frames(&[
            json!({"t":"hello","version":1}),
            json!({"t":"displays"}),
            json!({"t":"capture.start","display":0,"fps":15,"maxWidth":1920,"codecs":["h264"]}),
            json!({"t":"capture.stop"}),
            json!({"t":"nonsense"}),
        ]);
        let mut out = Vec::new();
        run(&mut Cursor::new(input), &mut out).unwrap();
        let r = replies(out);
        assert_eq!(r.len(), 4);
        assert_eq!(r[0]["t"], "hello");
        assert_eq!(r[0]["version"], 1);
        assert_eq!(r[0]["encoders"], json!([]));
        assert_eq!(r[1], json!({"t":"displays","list":[]}));
        assert_eq!(r[2]["t"], "error");
        assert_eq!(r[2]["code"], "unsupported");
        assert_eq!(r[3]["code"], "bad_message");
    }

    #[test]
    fn wrong_protocol_version_stops_the_helper() {
        let input = frames(&[json!({"t":"hello","version":99}), json!({"t":"displays"})]);
        let mut out = Vec::new();
        run(&mut Cursor::new(input), &mut out).unwrap();
        let r = replies(out);
        assert_eq!(r.len(), 1);
        assert_eq!(r[0]["code"], "version");
    }

    #[test]
    fn exits_cleanly_when_stdin_closes_and_fails_on_a_cut_frame() {
        let mut out = Vec::new();
        run(&mut Cursor::new(Vec::<u8>::new()), &mut out).unwrap();
        assert!(out.is_empty());
        let mut cut = frames(&[json!({"t":"displays"})]);
        cut.pop();
        assert!(run(&mut Cursor::new(cut), &mut Vec::new()).is_err());
    }

    #[test]
    fn video_from_the_agent_and_bad_json_are_refused() {
        let mut input = proto::encode_json(b"not json").unwrap();
        input.extend(proto::encode(proto::KIND_VIDEO, &[0u8; 16]).unwrap());
        input.extend(frames(&[json!({"t":"displays"})]));
        let mut out = Vec::new();
        run(&mut Cursor::new(input), &mut out).unwrap();
        let r = replies(out);
        assert_eq!(r.len(), 2); // bad json, then the video error ends the loop
        assert!(r.iter().all(|m| m["t"] == "error"));
    }
}
