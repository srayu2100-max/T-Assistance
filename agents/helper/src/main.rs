//! `ta-helper`: one small native binary per OS (design D1). M2 provides `job` (Windows) and the `desk` skeleton.

// Parsed on Windows only, but compiled (and unit tested) everywhere.
#[cfg_attr(not(windows), allow(dead_code))]
mod cmdline;
mod banner;
mod desk;
mod encode;
mod h264;
#[cfg(windows)]
mod job_win;
mod keymap;
#[cfg(target_os = "macos")]
mod mac;
mod platform;
mod proto;
#[cfg(any(test, not(any(windows, target_os = "macos"))))]
mod synthetic;
#[cfg(windows)]
mod win;

use std::io::{self, Write};
use std::process::ExitCode;

fn usage() -> ExitCode {
    eprintln!("usage: ta-helper desk | job --selftest | job -- <absolute exe> [args...] | --version");
    ExitCode::from(2)
}

fn main() -> ExitCode {
    let mut args = std::env::args_os().skip(1);
    let sub = args.next();
    match sub.as_deref().and_then(|s| s.to_str()) {
        Some("--version") => {
            println!("ta-helper {} protocol {}", env!("CARGO_PKG_VERSION"), desk::PROTOCOL_VERSION);
            ExitCode::SUCCESS
        }
        Some("desk") => desk_main(),
        Some("job") => job(),
        _ => usage(),
    }
}

#[cfg(windows)]
fn job() -> ExitCode {
    job_win::main()
}

#[cfg(not(windows))]
fn job() -> ExitCode {
    eprintln!("ta-helper job is only available on Windows");
    ExitCode::from(2)
}

/// Runs the desk protocol on stdin and stdout.
#[cfg(not(target_os = "macos"))]
fn desk_main() -> ExitCode {
    run_desk()
}

/// AppKit wants the main thread for the banner, so the desk loop runs on a second thread and the main thread runs the
/// application loop until the desk loop ends.
#[cfg(target_os = "macos")]
fn desk_main() -> ExitCode {
    let t = std::thread::Builder::new().name("desk".into()).spawn(|| {
        let code = run_desk();
        // ExitCode has no accessor; map it to a plain status for process::exit.
        std::process::exit(if code == ExitCode::SUCCESS { 0 } else { 1 });
    });
    if t.is_err() {
        return ExitCode::from(1);
    }
    mac::run_main_loop()
}

fn run_desk() -> ExitCode {
    let stdin = io::stdin();
    let mut r = stdin.lock();
    match desk::run(&mut r, io::stdout(), platform::native) {
        Ok(()) => {
            let _ = io::stdout().flush();
            ExitCode::SUCCESS
        }
        Err(e) => {
            eprintln!("ta-helper desk: {e}");
            ExitCode::from(1)
        }
    }
}
