//! `ta-helper`: one small native binary per OS (design D1). M2 provides `job` (Windows) and the `desk` skeleton.

// Parsed on Windows only, but compiled (and unit tested) everywhere.
#[cfg_attr(not(windows), allow(dead_code))]
mod cmdline;
mod banner;
mod desk;
#[cfg_attr(not(any(windows, target_os = "macos")), allow(dead_code))]
mod dialogtext;
mod devkey;
mod encode;
mod h264;
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
mod help_spool;
#[cfg(windows)]
mod job_win;
mod keymap;
#[cfg(target_os = "macos")]
mod mac;
mod platform;
mod presence;
mod proto;
#[cfg(any(test, not(any(windows, target_os = "macos"))))]
mod synthetic;
#[cfg(windows)]
mod win;

use std::io::{self, Write};
use std::process::ExitCode;

fn usage() -> ExitCode {
    eprintln!("usage: ta-helper desk | job --selftest | job -- <absolute exe> [args...] | runas-user -- <absolute exe> [args...] | devkey init|sign|delete | presence | svc | --version");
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
        Some("devkey") => {
            let sub = args.next();
            let code = devkey::run_native(sub.as_deref().and_then(|s| s.to_str()).unwrap_or(""), &mut io::stdin().lock(), &mut io::stdout());
            let _ = io::stdout().flush();
            ExitCode::from(code as u8)
        }
        Some("presence") => {
            // `presence --session` (macOS, run inside the person's session by the service) answers the one thing the daemon cannot see itself.
            #[cfg(target_os = "macos")]
            if args.next().as_deref().and_then(|s| s.to_str()) == Some("--session") {
                println!("{}", serde_json::json!({ "locked": mac::presence::session_locked() }));
                return ExitCode::SUCCESS;
            }
            println!("{}", presence::read_native().to_json());
            ExitCode::SUCCESS
        }
        Some("runas-user") => runas_user(),
        Some("tray") => tray(),
        Some("svc") => svc(),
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

#[cfg(windows)]
fn runas_user() -> ExitCode {
    win::runas::main()
}

#[cfg(not(windows))]
fn runas_user() -> ExitCode {
    eprintln!("ta-helper runas-user is only available on Windows (macOS starts per-user work with launchctl asuser)");
    ExitCode::from(2)
}

/// macOS: the per-user LaunchAgent. Shows the menu bar item and spools "Get help" text for the service (see `help_spool`).
#[cfg(target_os = "macos")]
fn tray() -> ExitCode {
    mac::run_tray()
}

#[cfg(not(target_os = "macos"))]
fn tray() -> ExitCode {
    eprintln!("ta-helper tray is only available on macOS (on Windows the service starts the tray inside the desk helper)");
    ExitCode::from(2)
}

/// The Windows service host: `ta-helper svc` is what the service control manager starts (design D4).
#[cfg(windows)]
fn svc() -> ExitCode {
    win::svc::main()
}

#[cfg(not(windows))]
fn svc() -> ExitCode {
    eprintln!("ta-helper svc is only available on Windows (macOS uses a LaunchDaemon)");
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
