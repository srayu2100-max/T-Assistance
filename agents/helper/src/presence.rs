//! Who is at the computer (design D4): the console user, whether the session is locked, and how long since the last
//! keyboard or mouse input. `ta-helper presence` prints this as one JSON line for the service; the desk answers the same
//! question for `presence` messages. The platform parts are in `win/` and `mac/`; the shape and the arithmetic are here.

use serde_json::{json, Value};

#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct PresenceInfo {
    /// The name of the person signed in at the console, `None` when nobody is (login window, no session).
    pub console_user: Option<String>,
    pub uid: Option<u32>,
    pub gid: Option<u32>,
    /// Their home folder (macOS) or profile folder (Windows).
    pub home: Option<String>,
    pub locked: bool,
    /// Seconds since the last input; `None` when this system cannot tell.
    pub idle_s: Option<u64>,
}

impl PresenceInfo {
    pub fn nobody() -> PresenceInfo {
        PresenceInfo::default()
    }

    /// The line the Node service parses (`parseConsoleInfo`): camelCase, `null` for "nobody" and for "unknown idle time".
    pub fn to_json(&self) -> Value {
        let mut v = json!({ "consoleUser": self.console_user, "locked": self.locked, "idleS": self.idle_s });
        if let Some(u) = self.uid {
            v["uid"] = json!(u);
        }
        if let Some(g) = self.gid {
            v["gid"] = json!(g);
        }
        if let Some(h) = &self.home {
            v["home"] = json!(h);
        }
        v
    }
}

/// Seconds between two Windows 100 ns counters (`WTSINFOEX` `LastInputTime` and `CurrentTime`). `None` for a counter
/// that was never set (0) or runs backwards.
#[cfg_attr(not(windows), allow(dead_code))]
pub fn idle_seconds_from_100ns(current: i64, last_input: i64) -> Option<u64> {
    if last_input <= 0 || current <= 0 || current < last_input {
        return None;
    }
    Some(((current - last_input) / 10_000_000) as u64)
}

/// Reads presence on this system. Selected by the build target.
pub fn read_native() -> PresenceInfo {
    #[cfg(windows)]
    {
        crate::win::presence::read()
    }
    #[cfg(target_os = "macos")]
    {
        crate::mac::presence::read()
    }
    #[cfg(not(any(windows, target_os = "macos")))]
    {
        // Development systems have no console concept: nobody.
        PresenceInfo::nobody()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn json_has_the_shape_the_service_parses() {
        assert_eq!(PresenceInfo::nobody().to_json(), json!({ "consoleUser": null, "locked": false, "idleS": null }));
        let p = PresenceInfo { console_user: Some("ann".into()), uid: Some(501), gid: Some(20), home: Some("/Users/ann".into()), locked: true, idle_s: Some(12) };
        assert_eq!(p.to_json(), json!({ "consoleUser": "ann", "uid": 501, "gid": 20, "home": "/Users/ann", "locked": true, "idleS": 12 }));
    }

    #[test]
    fn idle_arithmetic() {
        assert_eq!(idle_seconds_from_100ns(100_000_000_000, 99_000_000_000), Some(100));
        assert_eq!(idle_seconds_from_100ns(100_000_000_000, 0), None);
        assert_eq!(idle_seconds_from_100ns(10, 20), None);
        assert_eq!(idle_seconds_from_100ns(0, 0), None);
    }
}
