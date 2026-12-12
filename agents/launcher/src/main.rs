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

fn elevated() -> Result<bool, String> {
    if !cfg!(windows) { return Ok(false); }
    let out = Command::new("whoami").arg("/groups").output().map_err(|e| format!("could not check your rights: {e}"))?;
    Ok(is_elevated(&String::from_utf8_lossy(&out.stdout)))
}

#[cfg(windows)]
fn set_title() {
    let w: Vec<u16> = "T-Assistance Agent\0".encode_utf16().collect();
    unsafe { windows_sys::Win32::System::Console::SetConsoleTitleW(w.as_ptr()) };
}
#[cfg(not(windows))]
fn set_title() {}

fn run() -> Result<i32, String> {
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
    if let Some(j) = &t.join {
        if valid_ticket(j) {
            let p = pending_join_path(&lad);
            if let Some(d) = p.parent() { std::fs::create_dir_all(d).map_err(|e| e.to_string())?; }
            let tmp = p.with_extension("json.tmp");
            File::create(&tmp).and_then(|mut x| x.write_all(j)).map_err(|e| e.to_string())?;
            std::fs::rename(&tmp, &p).map_err(|e| e.to_string())?;
        }
    }
    // 5. run the agent in this console window and return its exit code
    set_title();
    let node = if cfg!(windows) { dir.join("node").join("node.exe") } else { dir.join("node").join("node") };
    let status = Command::new(&node).arg(dir.join("app").join("main.mjs")).current_dir(&dir).status()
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
