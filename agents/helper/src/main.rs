//! `ta-helper`: one small native binary per OS (design D1). M2 provides `job` (Windows) and the `desk` skeleton.

// Parsed on Windows only, but compiled (and unit tested) everywhere.
#[cfg_attr(not(windows), allow(dead_code))]
mod cmdline;
mod banner;
mod desk;
mod encode;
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
        Some("desk") => {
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
