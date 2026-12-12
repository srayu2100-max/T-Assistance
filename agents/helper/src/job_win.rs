//! `ta-helper job` (design D3): run one process tree inside a Job Object.
//!
//! - the job has `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE` and NO breakaway flags;
//! - the child is created suspended, put in the job, then resumed, so it can never run outside the job;
//! - stdio is passed through; the helper waits and exits with the child's exit code;
//! - when the helper dies for any reason (cancel, revoke, the agent crashing) Windows closes the job handle and kills
//!   the whole tree, including `start /b` orphans. When the child exits normally the job is closed too, so nothing
//!   outlives the command.
//!
//! There is no fallback: if any step fails the child is terminated and the helper exits non-zero (fail closed).

use crate::cmdline::{parse_job, JobCommand};
use std::ffi::c_void;
use std::mem::{size_of, zeroed};
use std::os::windows::ffi::OsStrExt;
use std::process::ExitCode;
use std::ptr::null;
use windows_sys::Win32::Foundation::{
    CloseHandle, GetLastError, SetHandleInformation, HANDLE, HANDLE_FLAG_INHERIT, INVALID_HANDLE_VALUE, WAIT_OBJECT_0,
};
use windows_sys::Win32::System::Console::{GetStdHandle, STD_ERROR_HANDLE, STD_INPUT_HANDLE, STD_OUTPUT_HANDLE};
use windows_sys::Win32::System::Environment::GetCommandLineW;
use windows_sys::Win32::System::JobObjects::{
    AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation, SetInformationJobObject,
    JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
};
use windows_sys::Win32::System::Threading::{
    CreateProcessW, GetExitCodeProcess, ResumeThread, TerminateProcess, WaitForSingleObject, CREATE_NO_WINDOW, CREATE_SUSPENDED,
    INFINITE, PROCESS_INFORMATION, STARTF_USESTDHANDLES, STARTUPINFOW,
};

struct Owned(HANDLE);
impl Drop for Owned {
    fn drop(&mut self) {
        if !self.0.is_null() && self.0 != INVALID_HANDLE_VALUE {
            unsafe { CloseHandle(self.0) };
        }
    }
}

fn wide(s: &str) -> Vec<u16> {
    std::ffi::OsStr::new(s).encode_wide().chain(std::iter::once(0)).collect()
}

fn last_error(what: &str) -> String {
    format!("{what} failed (Windows error {})", unsafe { GetLastError() })
}

/// A job whose only limit is kill-on-close. Dropping it kills everything still inside.
fn create_job() -> Result<Owned, String> {
    unsafe {
        let job = CreateJobObjectW(null(), null());
        if job.is_null() {
            return Err(last_error("CreateJobObject"));
        }
        let job = Owned(job);
        let mut info: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = zeroed();
        info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        let ok = SetInformationJobObject(
            job.0,
            JobObjectExtendedLimitInformation,
            &info as *const _ as *const c_void,
            size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
        );
        if ok == 0 {
            return Err(last_error("SetInformationJobObject"));
        }
        Ok(job)
    }
}

fn selftest() -> ExitCode {
    match create_job() {
        Ok(job) => {
            drop(job); // create and close
            println!("ok job");
            ExitCode::SUCCESS
        }
        Err(e) => {
            eprintln!("ta-helper job --selftest: {e}");
            ExitCode::from(1)
        }
    }
}

fn inheritable_std(which: u32) -> HANDLE {
    unsafe {
        let h = GetStdHandle(which);
        if !h.is_null() && h != INVALID_HANDLE_VALUE {
            SetHandleInformation(h, HANDLE_FLAG_INHERIT, HANDLE_FLAG_INHERIT);
        }
        h
    }
}

fn run_in_job(exe: &str, command_line: &str) -> Result<u32, String> {
    let job = create_job()?;
    unsafe {
        let mut si: STARTUPINFOW = zeroed();
        si.cb = size_of::<STARTUPINFOW>() as u32;
        si.dwFlags = STARTF_USESTDHANDLES;
        si.hStdInput = inheritable_std(STD_INPUT_HANDLE);
        si.hStdOutput = inheritable_std(STD_OUTPUT_HANDLE);
        si.hStdError = inheritable_std(STD_ERROR_HANDLE);
        let mut pi: PROCESS_INFORMATION = zeroed();
        let exe_w = wide(exe);
        let mut cmd_w = wide(command_line); // CreateProcessW may write into this buffer
        let ok = CreateProcessW(
            exe_w.as_ptr(),
            cmd_w.as_mut_ptr(),
            null(),
            null(),
            1, // inherit the (inheritable) standard handles
            CREATE_SUSPENDED | CREATE_NO_WINDOW,
            null(),
            null(), // same working directory and environment as the helper
            &si,
            &mut pi,
        );
        if ok == 0 {
            return Err(last_error("CreateProcess"));
        }
        let process = Owned(pi.hProcess);
        let thread = Owned(pi.hThread);
        if AssignProcessToJobObject(job.0, process.0) == 0 {
            let e = last_error("AssignProcessToJobObject");
            TerminateProcess(process.0, 1);
            return Err(e);
        }
        if ResumeThread(thread.0) == u32::MAX {
            let e = last_error("ResumeThread");
            TerminateProcess(process.0, 1);
            return Err(e);
        }
        drop(thread);
        if WaitForSingleObject(process.0, INFINITE) != WAIT_OBJECT_0 {
            return Err(last_error("WaitForSingleObject"));
        }
        let mut code: u32 = 1;
        if GetExitCodeProcess(process.0, &mut code) == 0 {
            return Err(last_error("GetExitCodeProcess"));
        }
        // `job` drops here: background children of the command are killed with it.
        Ok(code)
    }
}

pub fn main() -> ExitCode {
    let raw = unsafe {
        let p = GetCommandLineW();
        let mut len = 0;
        while *p.add(len) != 0 {
            len += 1;
        }
        String::from_utf16_lossy(std::slice::from_raw_parts(p, len))
    };
    match parse_job(&raw) {
        Ok(JobCommand::SelfTest) => selftest(),
        Ok(JobCommand::Run { exe, command_line }) => match run_in_job(&exe, &command_line) {
            Ok(code) => std::process::exit(code as i32),
            Err(e) => {
                eprintln!("ta-helper job: {e}");
                ExitCode::from(1)
            }
        },
        Err(e) => {
            eprintln!("ta-helper job: {e}");
            ExitCode::from(2)
        }
    }
}
