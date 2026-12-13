//! The device key's protection on Windows (design D4): DPAPI in machine scope, so only code on this computer (not another
//! computer, not a copied profile) can unwrap it, and a file ACL that lets only SYSTEM and Administrators open it.

use crate::devkey::Protect;
use std::os::windows::ffi::OsStrExt;
use std::path::Path;
use std::ptr::{null, null_mut};
use windows_sys::Win32::Foundation::{LocalFree, GetLastError};
use windows_sys::Win32::Security::Authorization::{ConvertStringSecurityDescriptorToSecurityDescriptorW, SetNamedSecurityInfoW, SDDL_REVISION_1, SE_FILE_OBJECT};
use windows_sys::Win32::Security::Cryptography::{CryptProtectData, CryptUnprotectData, CRYPTPROTECT_LOCAL_MACHINE, CRYPTPROTECT_UI_FORBIDDEN, CRYPT_INTEGER_BLOB};
use windows_sys::Win32::Security::{GetSecurityDescriptorDacl, DACL_SECURITY_INFORMATION, PROTECTED_DACL_SECURITY_INFORMATION};

/// "device key": mixed into the DPAPI blob so a blob made for another purpose does not unwrap here.
const ENTROPY: &[u8] = b"T-Assistance device key v1";

/// Protected DACL: SYSTEM and Administrators get full control, nobody else gets anything, and nothing is inherited.
const SDDL: &str = "D:P(A;;FA;;;SY)(A;;FA;;;BA)";

pub struct Dpapi;

fn blob(data: &[u8]) -> CRYPT_INTEGER_BLOB {
    CRYPT_INTEGER_BLOB { cbData: data.len() as u32, pbData: data.as_ptr() as *mut u8 }
}

fn take(out: CRYPT_INTEGER_BLOB) -> Vec<u8> {
    let v = unsafe { std::slice::from_raw_parts(out.pbData, out.cbData as usize) }.to_vec();
    unsafe { LocalFree(out.pbData as _) };
    v
}

impl Protect for Dpapi {
    fn wrap(&self, plain: &[u8]) -> Result<Vec<u8>, String> {
        let (input, entropy) = (blob(plain), blob(ENTROPY));
        let mut out = CRYPT_INTEGER_BLOB { cbData: 0, pbData: null_mut() };
        let ok = unsafe { CryptProtectData(&input, null(), &entropy, null(), null(), CRYPTPROTECT_LOCAL_MACHINE | CRYPTPROTECT_UI_FORBIDDEN, &mut out) };
        if ok == 0 {
            return Err(format!("CryptProtectData failed (Windows error {})", unsafe { GetLastError() }));
        }
        Ok(take(out))
    }

    fn unwrap(&self, wrapped: &[u8]) -> Result<Vec<u8>, String> {
        let (input, entropy) = (blob(wrapped), blob(ENTROPY));
        let mut out = CRYPT_INTEGER_BLOB { cbData: 0, pbData: null_mut() };
        let ok = unsafe { CryptUnprotectData(&input, null_mut(), &entropy, null(), null(), CRYPTPROTECT_UI_FORBIDDEN, &mut out) };
        if ok == 0 {
            return Err(format!("CryptUnprotectData failed (Windows error {})", unsafe { GetLastError() }));
        }
        Ok(take(out))
    }

    fn secure_file(&self, path: &Path) -> Result<(), String> {
        let sddl: Vec<u16> = SDDL.encode_utf16().chain(std::iter::once(0)).collect();
        let wpath: Vec<u16> = path.as_os_str().encode_wide().chain(std::iter::once(0)).collect();
        unsafe {
            let mut sd = null_mut();
            if ConvertStringSecurityDescriptorToSecurityDescriptorW(sddl.as_ptr(), SDDL_REVISION_1, &mut sd, null_mut()) == 0 {
                return Err(format!("the key file's access list could not be made (Windows error {})", GetLastError()));
            }
            let (mut present, mut defaulted) = (0, 0);
            let mut dacl = null_mut();
            let got = GetSecurityDescriptorDacl(sd, &mut present, &mut dacl, &mut defaulted);
            let rc = if got != 0 && present != 0 {
                SetNamedSecurityInfoW(wpath.as_ptr() as *mut u16, SE_FILE_OBJECT, DACL_SECURITY_INFORMATION | PROTECTED_DACL_SECURITY_INFORMATION, null_mut(), null_mut(), dacl, null_mut())
            } else {
                1
            };
            LocalFree(sd as _);
            if rc != 0 {
                return Err(format!("the key file's access list could not be set (Windows error {rc})"));
            }
        }
        Ok(())
    }
}
