//! Who is at this Mac (design D4). The service is a root LaunchDaemon with no GUI session of its own, so:
//! - the console user is the owner of `/dev/console` (root means the login window: nobody);
//! - idle time is `HIDIdleTime` from `ioreg` (nanoseconds since the last keyboard or mouse event, system wide);
//! - whether the screen is locked is only visible from inside the person's session, so `ta-helper presence` asks a copy
//!   of itself started with `launchctl asuser <uid> ta-helper presence --session`.
//! Anything that cannot be read is "unknown" (idle `null`, not locked), which the service treats as present: the stricter side.

use crate::presence::PresenceInfo;
use std::ffi::{c_char, c_void, CStr, CString};
use std::os::unix::fs::MetadataExt;
use std::process::Command;
use std::time::Duration;

/// `HIDIdleTime` in nanoseconds from the text `ioreg -c IOHIDSystem -d 4` prints (`"HIDIdleTime" = 4294967296`), as seconds.
pub fn parse_hid_idle(ioreg: &str) -> Option<u64> {
    let line = ioreg.lines().find(|l| l.contains("\"HIDIdleTime\""))?;
    let n: u64 = line.split('=').nth(1)?.trim().trim_end_matches(',').parse().ok()?;
    Some(n / 1_000_000_000)
}

fn run_with_timeout(mut cmd: Command, limit: Duration) -> Option<String> {
    use std::io::Read;
    let mut child = cmd.stdout(std::process::Stdio::piped()).stderr(std::process::Stdio::null()).stdin(std::process::Stdio::null()).spawn().ok()?;
    let end = std::time::Instant::now() + limit;
    loop {
        match child.try_wait().ok()? {
            Some(st) if st.success() => {
                let mut s = String::new();
                child.stdout.take()?.read_to_string(&mut s).ok()?;
                return Some(s);
            }
            Some(_) => return None,
            None if std::time::Instant::now() > end => {
                let _ = child.kill();
                let _ = child.wait();
                return None;
            }
            None => std::thread::sleep(Duration::from_millis(20)),
        }
    }
}

fn passwd(uid: u32) -> Option<(String, String)> {
    let mut buf = vec![0 as c_char; 4096];
    let mut pw: libc::passwd = unsafe { std::mem::zeroed() };
    let mut out: *mut libc::passwd = std::ptr::null_mut();
    let rc = unsafe { libc::getpwuid_r(uid, &mut pw, buf.as_mut_ptr(), buf.len(), &mut out) };
    if rc != 0 || out.is_null() {
        return None;
    }
    let name = unsafe { CStr::from_ptr(pw.pw_name) }.to_string_lossy().into_owned();
    let home = unsafe { CStr::from_ptr(pw.pw_dir) }.to_string_lossy().into_owned();
    Some((name, home))
}

// --- CoreFoundation / CoreGraphics, only what the lock check needs ---
type CFTypeRef = *const c_void;
#[link(name = "CoreFoundation", kind = "framework")]
extern "C" {
    fn CFStringCreateWithCString(alloc: CFTypeRef, s: *const c_char, enc: u32) -> CFTypeRef;
    fn CFDictionaryGetValue(d: CFTypeRef, key: CFTypeRef) -> CFTypeRef;
    fn CFBooleanGetValue(b: CFTypeRef) -> u8;
    fn CFRelease(o: CFTypeRef);
}
#[link(name = "CoreGraphics", kind = "framework")]
extern "C" {
    fn CGSessionCopyCurrentDictionary() -> CFTypeRef;
}

/// True when the screen is locked, from inside the person's session. Unknown reads as unlocked.
pub fn session_locked() -> bool {
    const UTF8: u32 = 0x0800_0100;
    unsafe {
        let d = CGSessionCopyCurrentDictionary();
        if d.is_null() {
            return false;
        }
        let key = CString::new("CGSSessionScreenIsLocked").expect("no NUL");
        let k = CFStringCreateWithCString(std::ptr::null(), key.as_ptr(), UTF8);
        let v = if k.is_null() { std::ptr::null() } else { CFDictionaryGetValue(d, k) };
        let locked = !v.is_null() && CFBooleanGetValue(v) != 0;
        if !k.is_null() {
            CFRelease(k);
        }
        CFRelease(d);
        locked
    }
}

pub fn read() -> PresenceInfo {
    let Ok(m) = std::fs::metadata("/dev/console") else { return PresenceInfo::default() };
    let uid = m.uid();
    // root owns the console at the login window; nobody is signed in.
    if uid == 0 {
        return PresenceInfo::nobody();
    }
    let Some((name, home)) = passwd(uid) else { return PresenceInfo::nobody() };
    let idle_s = run_with_timeout({
        let mut c = Command::new("/usr/sbin/ioreg");
        c.args(["-c", "IOHIDSystem", "-d", "4"]);
        c
    }, Duration::from_secs(5))
    .and_then(|o| parse_hid_idle(&o));
    // SAFETY: geteuid has no preconditions.
    let locked = if unsafe { libc::geteuid() } == 0 {
        let me = std::env::current_exe().ok();
        me.and_then(|exe| {
            let mut c = Command::new("/bin/launchctl");
            c.arg("asuser").arg(uid.to_string()).arg(exe).args(["presence", "--session"]);
            run_with_timeout(c, Duration::from_secs(5))
        })
        .and_then(|o| serde_json::from_str::<serde_json::Value>(o.trim()).ok())
        .and_then(|v| v["locked"].as_bool())
        .unwrap_or(false)
    } else {
        session_locked()
    };
    PresenceInfo { console_user: Some(name), uid: Some(uid), gid: Some(m.gid()), home: Some(home), locked, idle_s }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hid_idle_is_read_in_seconds() {
        let text = "    | |   \"HIDIdleTime\" = 12345678901\n    | |   \"Other\" = 5\n";
        assert_eq!(parse_hid_idle(text), Some(12));
        assert_eq!(parse_hid_idle("nothing here"), None);
        assert_eq!(parse_hid_idle("\"HIDIdleTime\" = soon"), None);
    }
}
