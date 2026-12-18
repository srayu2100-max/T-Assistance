//! `ta-helper job` (design D3): run one process tree inside a Job Object.
//!
//! - the job has `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE` and NO breakaway flags;
//! - the child is created inside the job (`PROC_THREAD_ATTRIBUTE_JOB_LIST`), so it can never run, or sit suspended,
//!   outside it; where that is unsupported it is created suspended, assigned, then resumed;
//! - only the three standard handles are inherited (`PROC_THREAD_ATTRIBUTE_HANDLE_LIST`);
//! - a failure of the helper itself exits with `HELPER_FAILURE_EXIT`, never with a code a command could return;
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
use std::ptr::{null, null_mut};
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
    CreateProcessW, DeleteProcThreadAttributeList, GetExitCodeProcess, InitializeProcThreadAttributeList, ResumeThread,
    TerminateProcess, UpdateProcThreadAttribute, WaitForSingleObject, CREATE_NO_WINDOW, CREATE_SUSPENDED,
    EXTENDED_STARTUPINFO_PRESENT, INFINITE, LPPROC_THREAD_ATTRIBUTE_LIST, PROCESS_INFORMATION, PROC_THREAD_ATTRIBUTE_HANDLE_LIST,
    PROC_THREAD_ATTRIBUTE_JOB_LIST, STARTF_USESTDHANDLES, STARTUPINFOEXW,
};

pub(crate) struct Owned(pub(crate) HANDLE);
impl Drop for Owned {
    fn drop(&mut self) {
        if !self.0.is_null() && self.0 != INVALID_HANDLE_VALUE {
            unsafe { CloseHandle(self.0) };
        }
    }
}

pub(crate) fn wide(s: &str) -> Vec<u16> {
    std::ffi::OsStr::new(s).encode_wide().chain(std::iter::once(0)).collect()
}

pub(crate) fn last_error(what: &str) -> String {
    format!("{what} failed (Windows error {})", unsafe { GetLastError() })
}

/// A job whose only limit is kill-on-close. Dropping it kills everything still inside.
pub(crate) fn create_job() -> Result<Owned, String> {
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
            std::process::exit(HELPER_FAILURE_EXIT)
        }
    }
}

pub(crate) fn inheritable_std(which: u32) -> HANDLE {
    unsafe {
        let h = GetStdHandle(which);
        if !h.is_null() && h != INVALID_HANDLE_VALUE {
            SetHandleInformation(h, HANDLE_FLAG_INHERIT, HANDLE_FLAG_INHERIT);
        }
        h
    }
}

/// Exit code of the helper itself when IT failed (job or process creation, a bad command line), as opposed to the
/// command's own exit code. The agent maps it to `helper_unavailable`. 0x7A55 (31317) is not a code that cmd.exe or
/// PowerShell produce on their own.
pub const HELPER_FAILURE_EXIT: i32 = 0x7A55;

/// A process/thread attribute list that is freed on drop.
struct AttrList {
    _buf: Vec<u64>, // 8-byte aligned storage
    ptr: LPPROC_THREAD_ATTRIBUTE_LIST,
}
impl AttrList {
    unsafe fn new(count: u32) -> Result<AttrList, String> {
        let mut size: usize = 0;
        InitializeProcThreadAttributeList(null_mut(), count, 0, &mut size);
        let mut buf = vec![0u64; size.div_ceil(8).max(1)];
        let ptr = buf.as_mut_ptr() as LPPROC_THREAD_ATTRIBUTE_LIST;
        if InitializeProcThreadAttributeList(ptr, count, 0, &mut size) == 0 {
            return Err(last_error("InitializeProcThreadAttributeList"));
        }
        Ok(AttrList { _buf: buf, ptr })
    }
    unsafe fn set(&mut self, attr: u32, value: *const c_void, size: usize) -> Result<(), String> {
        if UpdateProcThreadAttribute(self.ptr, 0, attr as usize, value, size, null_mut(), null()) == 0 {
            return Err(last_error("UpdateProcThreadAttribute"));
        }
        Ok(())
    }
}
impl Drop for AttrList {
    fn drop(&mut self) {
        unsafe { DeleteProcThreadAttributeList(self.ptr) };
    }
}

/// The command's own process (and, if it was created suspended, its first thread).
struct Spawned {
    process: Owned,
    thread: Owned,
}

/// Starts the child with ONLY `std_handles` inherited (a handle list) and, when `job` is given, directly inside the
/// job (`PROC_THREAD_ATTRIBUTE_JOB_LIST`, Windows 10+), so there is no window in which it runs or waits outside it.
unsafe fn create_child(exe: &str, command_line: &str, job: Option<HANDLE>, std: [HANDLE; 3], suspended: bool) -> Result<Spawned, String> {
    let mut handles: Vec<HANDLE> = Vec::new();
    for h in std {
        if !h.is_null() && h != INVALID_HANDLE_VALUE && !handles.contains(&h) {
            handles.push(h);
        }
    }
    let count = (handles.len() > 0) as u32 + job.is_some() as u32;
    let mut attrs = AttrList::new(count)?;
    if !handles.is_empty() {
        attrs.set(PROC_THREAD_ATTRIBUTE_HANDLE_LIST, handles.as_ptr() as *const c_void, handles.len() * size_of::<HANDLE>())?;
    }
    let job_value = job;
    if let Some(j) = job_value.as_ref() {
        attrs.set(PROC_THREAD_ATTRIBUTE_JOB_LIST, j as *const HANDLE as *const c_void, size_of::<HANDLE>())?;
    }
    let mut si: STARTUPINFOEXW = zeroed();
    si.StartupInfo.cb = size_of::<STARTUPINFOEXW>() as u32;
    si.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
    si.StartupInfo.hStdInput = std[0];
    si.StartupInfo.hStdOutput = std[1];
    si.StartupInfo.hStdError = std[2];
    si.lpAttributeList = attrs.ptr;
    let mut pi: PROCESS_INFORMATION = zeroed();
    let exe_w = wide(exe);
    let mut cmd_w = wide(command_line); // CreateProcessW may write into this buffer
    let flags = EXTENDED_STARTUPINFO_PRESENT | CREATE_NO_WINDOW | if suspended { CREATE_SUSPENDED } else { 0 };
    let ok = CreateProcessW(
        exe_w.as_ptr(),
        cmd_w.as_mut_ptr(),
        null(),
        null(),
        1, // inheritance is limited to the handle list above
        flags,
        null(),
        null(), // same working directory and environment as the helper
        &si.StartupInfo,
        &mut pi,
    );
    if ok == 0 {
        return Err(last_error("CreateProcess"));
    }
    Ok(Spawned { process: Owned(pi.hProcess), thread: Owned(pi.hThread) })
}

fn run_in_job(exe: &str, command_line: &str) -> Result<u32, String> {
    let job = create_job()?;
    unsafe {
        let std = [inheritable_std(STD_INPUT_HANDLE), inheritable_std(STD_OUTPUT_HANDLE), inheritable_std(STD_ERROR_HANDLE)];
        // Preferred: born inside the job. If this Windows cannot do that, fall back to suspended + assign + resume,
        // which still never runs the command outside the job (fail closed).
        let child = match create_child(exe, command_line, Some(job.0), std, false) {
            Ok(c) => c,
            Err(_) => {
                let c = create_child(exe, command_line, None, std, true)?;
                if AssignProcessToJobObject(job.0, c.process.0) == 0 {
                    let e = last_error("AssignProcessToJobObject");
                    TerminateProcess(c.process.0, 1);
                    return Err(e);
                }
                if ResumeThread(c.thread.0) == u32::MAX {
                    let e = last_error("ResumeThread");
                    TerminateProcess(c.process.0, 1);
                    return Err(e);
                }
                c
            }
        };
        drop(child.thread);
        if WaitForSingleObject(child.process.0, INFINITE) != WAIT_OBJECT_0 {
            return Err(last_error("WaitForSingleObject"));
        }
        let mut code: u32 = 1;
        if GetExitCodeProcess(child.process.0, &mut code) == 0 {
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
                std::process::exit(HELPER_FAILURE_EXIT)
            }
        },
        Err(e) => {
            eprintln!("ta-helper job: {e}");
            std::process::exit(HELPER_FAILURE_EXIT)
        }
    }
}
