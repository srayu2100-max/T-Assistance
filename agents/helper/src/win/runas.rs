//! `ta-helper runas-user -- <absolute exe> [args...]` (design D4): run one process tree as the person signed in at the
//! console, from the SYSTEM service. It takes the console session's user token, starts the command on that user's
//! desktop with their environment, inside a kill-on-close Job Object (the same containment as `job`), passes stdio
//! through and exits with the command's exit code. Nobody signed in: it fails (the agent then answers `nobody_present`).
//! Like `job`, a failure of the helper itself exits with `HELPER_FAILURE_EXIT`.

use super::presence::console_session;
use crate::cmdline::{parse_runas_user, JobCommand};
use crate::job_win::{create_job, inheritable_std, last_error, wide, Owned, HELPER_FAILURE_EXIT};
use std::mem::{size_of, zeroed};
use std::process::ExitCode;
use std::ptr::{null, null_mut};
use windows_sys::Win32::Foundation::{HANDLE, WAIT_OBJECT_0};
use windows_sys::Win32::Security::{DuplicateTokenEx, SecurityImpersonation, TokenPrimary, TOKEN_ALL_ACCESS};
use windows_sys::Win32::System::Console::{STD_ERROR_HANDLE, STD_INPUT_HANDLE, STD_OUTPUT_HANDLE};
use windows_sys::Win32::System::Environment::{CreateEnvironmentBlock, DestroyEnvironmentBlock, GetCommandLineW};
use windows_sys::Win32::System::JobObjects::AssignProcessToJobObject;
use windows_sys::Win32::System::RemoteDesktop::WTSQueryUserToken;
use windows_sys::Win32::System::Threading::{
    CreateProcessAsUserW, GetExitCodeProcess, ResumeThread, TerminateProcess, WaitForSingleObject, CREATE_NO_WINDOW, CREATE_SUSPENDED, CREATE_UNICODE_ENVIRONMENT, INFINITE,
    PROCESS_INFORMATION, STARTF_USESTDHANDLES, STARTUPINFOW,
};
use windows_sys::Win32::Foundation::CloseHandle;
use windows_sys::Win32::System::Threading::GetCurrentProcess;

fn user_primary_token() -> Result<Owned, String> {
    let session = console_session().ok_or("nobody is signed in at this computer")?;
    unsafe {
        let mut t: HANDLE = null_mut();
        if WTSQueryUserToken(session, &mut t) == 0 {
            return Err(last_error("WTSQueryUserToken"));
        }
        let t = Owned(t);
        let mut dup: HANDLE = null_mut();
        if DuplicateTokenEx(t.0, TOKEN_ALL_ACCESS, null(), SecurityImpersonation, TokenPrimary, &mut dup) == 0 {
            return Err(last_error("DuplicateTokenEx"));
        }
        Ok(Owned(dup))
    }
}

fn run(exe: &str, command_line: &str) -> Result<u32, String> {
    let token = user_primary_token()?;
    let job = create_job()?;
    unsafe {
        let mut env: *mut std::ffi::c_void = null_mut();
        if CreateEnvironmentBlock(&mut env, token.0, 0) == 0 {
            return Err(last_error("CreateEnvironmentBlock"));
        }
        let std_in = inheritable_std(STD_INPUT_HANDLE);
        let std_out = inheritable_std(STD_OUTPUT_HANDLE);
        let std_err = inheritable_std(STD_ERROR_HANDLE);
        let mut desktop = wide("winsta0\\default");
        let mut si: STARTUPINFOW = zeroed();
        si.cb = size_of::<STARTUPINFOW>() as u32;
        si.dwFlags = STARTF_USESTDHANDLES;
        si.hStdInput = std_in;
        si.hStdOutput = std_out;
        si.hStdError = std_err;
        si.lpDesktop = desktop.as_mut_ptr();
        let mut pi: PROCESS_INFORMATION = zeroed();
        let exe_w = wide(exe);
        let mut cmd_w = wide(command_line);
        // Suspended, assigned to the job, then resumed: the command never runs outside the job (fail closed).
        let ok = CreateProcessAsUserW(token.0, exe_w.as_ptr(), cmd_w.as_mut_ptr(), null(), null(), 1, CREATE_UNICODE_ENVIRONMENT | CREATE_NO_WINDOW | CREATE_SUSPENDED, env, null(), &si, &mut pi);
        DestroyEnvironmentBlock(env);
        if ok == 0 {
            return Err(last_error("CreateProcessAsUser"));
        }
        let (process, thread) = (Owned(pi.hProcess), Owned(pi.hThread));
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
        let _ = (GetCurrentProcess, CloseHandle);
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
    match parse_runas_user(&raw) {
        Ok(JobCommand::Run { exe, command_line }) => match run(&exe, &command_line) {
            Ok(code) => std::process::exit(code as i32),
            Err(e) => {
                eprintln!("ta-helper runas-user: {e}");
                std::process::exit(HELPER_FAILURE_EXIT)
            }
        },
        Ok(JobCommand::SelfTest) | Err(_) => {
            eprintln!("usage: ta-helper runas-user -- <absolute exe> [args...]");
            std::process::exit(HELPER_FAILURE_EXIT)
        }
    }
}
