//! Who is at this Windows computer (design D4), read from the service (SYSTEM) with the Remote Desktop session APIs:
//! the console session's user, whether it is locked (`WTSINFOEX` session flags) and the time of the last input
//! (`LastInputTime`, which is what `GetLastInputInfo` reports for that session, readable from outside it).

use crate::presence::{idle_seconds_from_100ns, PresenceInfo};
use std::ptr::null_mut;
use windows_sys::Win32::Foundation::{CloseHandle, HANDLE};
use windows_sys::Win32::System::RemoteDesktop::{
    WTSFreeMemory, WTSGetActiveConsoleSessionId, WTSQuerySessionInformationW, WTSQueryUserToken, WTSSessionInfoEx, WTSUserName, WTSINFOEXW, WTS_CURRENT_SERVER_HANDLE,
};

/// `WTS_SESSIONSTATE_LOCK` in `WTSINFOEX_LEVEL1.SessionFlags`.
const SESSION_LOCKED: i32 = 0;

pub fn console_session() -> Option<u32> {
    let id = unsafe { WTSGetActiveConsoleSessionId() };
    (id != 0xFFFF_FFFF).then_some(id)
}

fn query_string(session: u32, class: i32) -> Option<String> {
    let mut p: *mut u16 = null_mut();
    let mut len = 0u32;
    let ok = unsafe { WTSQuerySessionInformationW(WTS_CURRENT_SERVER_HANDLE, session, class, &mut p, &mut len) };
    if ok == 0 || p.is_null() {
        return None;
    }
    let chars = (len as usize / 2).saturating_sub(1);
    let s = String::from_utf16_lossy(unsafe { std::slice::from_raw_parts(p, chars) });
    unsafe { WTSFreeMemory(p as _) };
    let s = s.trim_end_matches('\0').to_string();
    (!s.is_empty()).then_some(s)
}

fn session_ex(session: u32) -> Option<(bool, Option<u64>)> {
    let mut p: *mut u16 = null_mut();
    let mut len = 0u32;
    let ok = unsafe { WTSQuerySessionInformationW(WTS_CURRENT_SERVER_HANDLE, session, WTSSessionInfoEx, &mut p, &mut len) };
    if ok == 0 || p.is_null() || (len as usize) < std::mem::size_of::<WTSINFOEXW>() {
        if !p.is_null() {
            unsafe { WTSFreeMemory(p as _) };
        }
        return None;
    }
    let info = unsafe { &*(p as *const WTSINFOEXW) };
    let l1 = unsafe { info.Data.WTSInfoExLevel1 };
    let locked = l1.SessionFlags == SESSION_LOCKED;
    let idle = idle_seconds_from_100ns(l1.CurrentTime, l1.LastInputTime);
    unsafe { WTSFreeMemory(p as _) };
    Some((locked, idle))
}

/// The user's profile folder, from their token.
fn profile_dir(session: u32) -> Option<String> {
    use windows_sys::Win32::UI::Shell::GetUserProfileDirectoryW;
    let mut token: HANDLE = null_mut();
    if unsafe { WTSQueryUserToken(session, &mut token) } == 0 {
        return None;
    }
    let mut buf = vec![0u16; 520];
    let mut len = buf.len() as u32;
    let ok = unsafe { GetUserProfileDirectoryW(token, buf.as_mut_ptr(), &mut len) };
    unsafe { CloseHandle(token) };
    (ok != 0).then(|| String::from_utf16_lossy(&buf[..(len as usize).saturating_sub(1)]))
}

pub fn read() -> PresenceInfo {
    let Some(session) = console_session() else { return PresenceInfo::nobody() };
    // At the sign-in screen the console session exists but has no user name.
    let Some(user) = query_string(session, WTSUserName) else { return PresenceInfo::nobody() };
    let (locked, idle_s) = session_ex(session).unwrap_or((false, None));
    PresenceInfo { console_user: Some(user), uid: None, gid: None, home: profile_dir(session), locked, idle_s }
}
