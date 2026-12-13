//! ta-launch: see lib.rs. Console program (double-click opens its own console window, where the agent runs).
use std::fs::File;
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::PathBuf;
use std::process::{Command, ExitCode};
use ta_launch::*;

/// The version folder name: this crate's version, which the release script keeps equal to the agent version.
const VERSION: &str = env!("CARGO_PKG_VERSION");

fn fail(msg: &str) -> ExitCode {
    eprintln!("T-Assistance: {msg}");
    eprintln!();
    eprintln!("Press Enter to close.");
    let mut s = String::new();
    let _ = std::io::stdin().read_line(&mut s);
    ExitCode::from(1)
}

fn local_app_data() -> Option<PathBuf> {
    if let Some(v) = std::env::var_os("LOCALAPPDATA") { return Some(PathBuf::from(v)); }
    if cfg!(windows) { return None; }
    std::env::var_os("HOME").map(|h| PathBuf::from(h).join(".local").join("share"))
}

/// Review M1: the token of this process says whether it is elevated. Nothing is started by name (a `whoami.exe` planted next to a
/// downloaded file would have been found first), so there is nothing to plant.
#[cfg(windows)]
fn elevated() -> Result<bool, String> {
    use windows_sys::Win32::Foundation::{CloseHandle, HANDLE};
    use windows_sys::Win32::Security::{GetTokenInformation, TokenElevation, TOKEN_ELEVATION, TOKEN_QUERY};
    use windows_sys::Win32::System::Threading::{GetCurrentProcess, OpenProcessToken};
    unsafe {
        let mut token: HANDLE = std::ptr::null_mut();
        if OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token) == 0 { return Err("could not check your rights (OpenProcessToken)".into()); }
        let mut e = TOKEN_ELEVATION { TokenIsElevated: 0 };
        let mut got = 0u32;
        let ok = GetTokenInformation(token, TokenElevation, &mut e as *mut TOKEN_ELEVATION as *mut core::ffi::c_void, std::mem::size_of::<TOKEN_ELEVATION>() as u32, &mut got);
        CloseHandle(token);
        if ok == 0 { return Err("could not check your rights (GetTokenInformation)".into()); }
        Ok(is_elevated(e.TokenIsElevated))
    }
}
#[cfg(not(windows))]
fn elevated() -> Result<bool, String> { Ok(false) }

/// Review M1: from here on only System32 is searched for a DLL that is loaded later (never the folder the file was downloaded to).
/// The DLLs the exe imports statically are loaded before main: scripts/check-pe-imports.mjs checks that they are all KnownDLLs.
#[cfg(windows)]
fn lock_dll_search() {
    use windows_sys::Win32::System::LibraryLoader::{SetDefaultDllDirectories, LOAD_LIBRARY_SEARCH_SYSTEM32};
    unsafe { SetDefaultDllDirectories(LOAD_LIBRARY_SEARCH_SYSTEM32) };
}
#[cfg(not(windows))]
fn lock_dll_search() {}

/// A name for this download's pending-join file. It only has to be different for every download (create_new settles a tie), not secret, so it is
/// the SHA-256 of the time, the process id and an address; std's random hasher is avoided on purpose, because on Windows it pulls in one more DLL
/// (bcryptprimitives.dll) that is not a KnownDLL. `attempt` (the retry index) goes into the seed: with the clock not moved, a retry still gets a new name.
fn random_u64(attempt: u32) -> u64 {
    let marker = 0u8;
    let mut seed = Vec::new();
    seed.extend_from_slice(&std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_nanos()).unwrap_or(0).to_le_bytes());
    seed.extend_from_slice(&std::process::id().to_le_bytes());
    seed.extend_from_slice(&attempt.to_le_bytes());
    seed.extend_from_slice(&(&marker as *const u8 as usize).to_le_bytes());
    seed.extend_from_slice(&std::env::current_exe().map(|p| p.to_string_lossy().into_owned()).unwrap_or_default().into_bytes());
    let h = sha256_of(&seed);
    u64::from_le_bytes([h[0], h[1], h[2], h[3], h[4], h[5], h[6], h[7]])
}

#[cfg(windows)]
fn set_title() {
    let w: Vec<u16> = "T-Assistance Agent\0".encode_utf16().collect();
    unsafe { windows_sys::Win32::System::Console::SetConsoleTitleW(w.as_ptr()) };
}
#[cfg(not(windows))]
fn set_title() {}

fn run() -> Result<i32, String> {
    lock_dll_search();
    // 1. never as administrator (the agent refuses too, design 6.4 item 21)
    match elevated() {
        Ok(false) => {}
        Ok(true) => return Err("Do not run the support app as administrator. Close this window and open the file again the normal way.".into()),
        Err(e) => return Err(format!("{e}. The app will not start without that check.")),
    }
    let exe = std::env::current_exe().map_err(|e| format!("cannot find myself: {e}"))?;
    let mut f = File::open(&exe).map_err(|e| format!("cannot open {}: {e}", exe.display()))?;
    let len = f.metadata().map_err(|e| e.to_string())?.len();
    let want = (TAIL_LEN as u64).min(len);
    f.seek(SeekFrom::Start(len - want)).map_err(|e| e.to_string())?;
    let mut tail = vec![0u8; want as usize];
    f.read_exact(&mut tail).map_err(|e| e.to_string())?;
    let t = parse_trailers(&tail, len).map_err(|e| e.to_string())?;
    // 2. read the payload and check its SHA-256 BEFORE anything is unpacked or run
    f.seek(SeekFrom::Start(t.payload_offset)).map_err(|e| e.to_string())?;
    let mut payload = vec![0u8; t.payload_len as usize];
    f.read_exact(&mut payload).map_err(|e| e.to_string())?;
    verify_payload(&payload, &t.sha256).map_err(|e| e.to_string())?;
    let lad = local_app_data().ok_or("LOCALAPPDATA is not set")?;
    let dir = extract_dir(&lad, VERSION, &t.sha256);
    // 3. unpack once to the user's own folder (marker last)
    if needs_extract(&dir) {
        println!("Preparing the support app (first time only)...");
        extract(&payload, &dir).map_err(|e| e.to_string())?;
    }
    drop(payload);
    // 4. hand the one-time join ticket to the agent (only its exact shape is passed on)
    let mut pending: Option<String> = None;
    if let Some(j) = &t.join {
        if valid_ticket(j) {
            // L2: a file of its own per download; create_new never replaces another download's ticket
            let mut written = None;
            for attempt in 0..8u32 {
                let name = pending_join_name(random_u64(attempt));
                let p = pending_join_path(&lad, &name);
                if let Some(d) = p.parent() { std::fs::create_dir_all(d).map_err(|e| e.to_string())?; }
                match std::fs::OpenOptions::new().write(true).create_new(true).open(&p) {
                    Ok(mut x) => { x.write_all(j).map_err(|e| e.to_string())?; written = Some(name); break; }
                    Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => continue,
                    Err(e) => return Err(e.to_string()),
                }
            }
            pending = Some(written.ok_or("could not write the join ticket")?);
        }
    }
    // 5. run the agent in this console window and return its exit code
    set_title();
    let node = if cfg!(windows) { dir.join("node").join("node.exe") } else { dir.join("node").join("node") };
    let mut cmd = Command::new(&node);
    cmd.arg(dir.join("app").join("main.mjs")).current_dir(&dir).env_remove(PENDING_ENV);
    if let Some(n) = &pending { cmd.env(PENDING_ENV, n); }   // the file's name, not the token
    let status = cmd.status()
        .map_err(|e| format!("cannot start the support app ({}): {e}", node.display()))?;
    Ok(status.code().unwrap_or(1))
}

fn main() -> ExitCode {
    match run() {
        Ok(0) => ExitCode::SUCCESS,
        Ok(c) => ExitCode::from(c.clamp(1, 255) as u8),
        Err(m) => fail(&m),
    }
}
