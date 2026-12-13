//! `ta-helper svc` (design D4): the Windows service host. The service `TAssistAgent` (LocalSystem, delayed automatic
//! start, restarts on failure; all set by the MSI) runs this binary. It reports to the service control manager and keeps
//! the Node agent running in service mode: `<install dir>\node\node.exe <install dir>\app\main.mjs service`.
//!
//! The paths come from this executable's own location, never from arguments or the environment. The agent runs inside a
//! kill-on-close Job Object, so stopping the service (or this process dying) ends it. If it exits, it is started again
//! after a pause that grows to a minute.

use crate::job_win::{create_job, last_error, wide, Owned};
use std::mem::{size_of, zeroed};
use std::process::ExitCode;
use std::ptr::{null, null_mut};
use std::sync::atomic::{AtomicIsize, AtomicU32, Ordering};
use std::sync::{Condvar, Mutex};
use std::time::Duration;
use windows_sys::Win32::Foundation::{GetLastError, NO_ERROR};
use windows_sys::Win32::System::JobObjects::AssignProcessToJobObject;
use windows_sys::Win32::System::Services::{
    RegisterServiceCtrlHandlerExW, SetServiceStatus, StartServiceCtrlDispatcherW, SERVICE_ACCEPT_STOP, SERVICE_CONTROL_INTERROGATE, SERVICE_CONTROL_SHUTDOWN, SERVICE_CONTROL_STOP,
    SERVICE_RUNNING, SERVICE_START_PENDING, SERVICE_STATUS, SERVICE_STATUS_HANDLE, SERVICE_STOPPED, SERVICE_STOP_PENDING, SERVICE_TABLE_ENTRYW, SERVICE_WIN32_OWN_PROCESS,
};
use windows_sys::Win32::System::Threading::{CreateProcessW, GetExitCodeProcess, ResumeThread, TerminateProcess, WaitForSingleObject, CREATE_NO_WINDOW, CREATE_SUSPENDED, PROCESS_INFORMATION, STARTUPINFOW};

pub const SERVICE_NAME: &str = "TAssistAgent";

static STATUS_HANDLE: AtomicIsize = AtomicIsize::new(0);
static STATE: AtomicU32 = AtomicU32::new(SERVICE_START_PENDING);
static STOP: (Mutex<bool>, Condvar) = (Mutex::new(false), Condvar::new());

fn report(state: u32, wait_hint_ms: u32) {
    STATE.store(state, Ordering::SeqCst);
    let mut s: SERVICE_STATUS = unsafe { zeroed() };
    s.dwServiceType = SERVICE_WIN32_OWN_PROCESS;
    s.dwCurrentState = state;
    s.dwControlsAccepted = if state == SERVICE_START_PENDING { 0 } else { SERVICE_ACCEPT_STOP | windows_sys::Win32::System::Services::SERVICE_ACCEPT_SHUTDOWN };
    s.dwWin32ExitCode = NO_ERROR;
    s.dwWaitHint = wait_hint_ms;
    unsafe { SetServiceStatus(STATUS_HANDLE.load(Ordering::SeqCst) as SERVICE_STATUS_HANDLE, &s) };
}

fn stopping() -> bool {
    *STOP.0.lock().unwrap_or_else(|e| e.into_inner())
}

fn request_stop() {
    *STOP.0.lock().unwrap_or_else(|e| e.into_inner()) = true;
    STOP.1.notify_all();
}

/// Sleeps up to `d`, or returns early when the service is stopping.
fn pause(d: Duration) {
    let g = STOP.0.lock().unwrap_or_else(|e| e.into_inner());
    let _ = STOP.1.wait_timeout_while(g, d, |stop| !*stop);
}

unsafe extern "system" fn handler(control: u32, _event: u32, _data: *mut std::ffi::c_void, _ctx: *mut std::ffi::c_void) -> u32 {
    match control {
        SERVICE_CONTROL_STOP | SERVICE_CONTROL_SHUTDOWN => {
            report(SERVICE_STOP_PENDING, 10_000);
            request_stop();
            NO_ERROR
        }
        SERVICE_CONTROL_INTERROGATE => {
            report(STATE.load(Ordering::SeqCst), 0);
            NO_ERROR
        }
        _ => 120, // ERROR_CALL_NOT_IMPLEMENTED
    }
}

/// `node.exe`, `main.mjs` and the working folder, from this executable's location.
fn layout() -> Result<(String, String, std::path::PathBuf), String> {
    let exe = std::env::current_exe().map_err(|e| e.to_string())?;
    let dir = exe.parent().ok_or("no install folder")?.to_path_buf();
    let node = dir.join("node").join("node.exe");
    let main = dir.join("app").join("main.mjs");
    if !node.exists() || !main.exists() {
        return Err(format!("the agent is not where it should be ({})", dir.display()));
    }
    Ok((node.to_string_lossy().into_owned(), main.to_string_lossy().into_owned(), dir))
}

/// One run of the agent. Returns when it exits or the service stops.
fn run_agent(node: &str, main: &str, dir: &std::path::Path) -> Result<u32, String> {
    let job = create_job()?;
    unsafe {
        let mut si: STARTUPINFOW = zeroed();
        si.cb = size_of::<STARTUPINFOW>() as u32;
        let mut pi: PROCESS_INFORMATION = zeroed();
        let mut cmd = wide(&format!("\"{node}\" \"{main}\" service"));
        let node_w = wide(node);
        let dir_w = wide(&dir.to_string_lossy());
        if CreateProcessW(node_w.as_ptr(), cmd.as_mut_ptr(), null(), null(), 0, CREATE_NO_WINDOW | CREATE_SUSPENDED, null(), dir_w.as_ptr(), &si, &mut pi) == 0 {
            return Err(last_error("CreateProcess"));
        }
        let (process, thread) = (Owned(pi.hProcess), Owned(pi.hThread));
        if AssignProcessToJobObject(job.0, process.0) == 0 {
            let e = last_error("AssignProcessToJobObject");
            TerminateProcess(process.0, 1);
            return Err(e);
        }
        ResumeThread(thread.0);
        drop(thread);
        loop {
            if stopping() {
                TerminateProcess(process.0, 0);
                return Ok(0);
            }
            if WaitForSingleObject(process.0, 500) == 0 {
                let mut code = 1u32;
                GetExitCodeProcess(process.0, &mut code);
                return Ok(code);
            }
        }
    }
}

unsafe extern "system" fn service_main(_argc: u32, _argv: *mut *mut u16) {
    let name = wide(SERVICE_NAME);
    let h = RegisterServiceCtrlHandlerExW(name.as_ptr(), Some(handler), null());
    if h.is_null() {
        return;
    }
    STATUS_HANDLE.store(h as isize, Ordering::SeqCst);
    report(SERVICE_START_PENDING, 10_000);
    let layout = layout();
    report(SERVICE_RUNNING, 0);
    let mut delay = Duration::from_secs(2);
    match layout {
        Ok((node, main, dir)) => {
            while !stopping() {
                let started = std::time::Instant::now();
                let _ = run_agent(&node, &main, &dir);
                if stopping() {
                    break;
                }
                // A run that lasted a while was healthy: start again quickly. A crash loop backs off to a minute.
                delay = if started.elapsed() > Duration::from_secs(120) { Duration::from_secs(2) } else { (delay * 2).min(Duration::from_secs(60)) };
                pause(delay);
            }
        }
        Err(_) => {
            // Without the agent there is nothing to run; the service control manager's failure actions restart this process, so exit with an error.
            report(SERVICE_STOPPED, 0);
            return;
        }
    }
    report(SERVICE_STOPPED, 0);
}

pub fn main() -> ExitCode {
    let name = wide(SERVICE_NAME);
    let table = [SERVICE_TABLE_ENTRYW { lpServiceName: name.as_ptr() as *mut u16, lpServiceProc: Some(service_main) }, SERVICE_TABLE_ENTRYW { lpServiceName: null_mut(), lpServiceProc: None }];
    if unsafe { StartServiceCtrlDispatcherW(table.as_ptr()) } == 0 {
        eprintln!("ta-helper svc: only the service control manager starts this ({})", unsafe { GetLastError() });
        return ExitCode::from(2);
    }
    ExitCode::SUCCESS
}
