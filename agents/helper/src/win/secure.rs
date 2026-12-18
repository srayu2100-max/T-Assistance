//! The device key's protection on Windows (design D4): DPAPI in machine scope, so only code on this computer (not another
//! computer, not a copied profile) can unwrap it, and a file ACL that lets only SYSTEM and Administrators open it.

use crate::devkey::{PathKind, Protect};
use std::os::windows::ffi::OsStrExt;
use std::path::Path;
use std::ptr::{null, null_mut};
use windows_sys::Win32::Foundation::{LocalFree, GetLastError};
use windows_sys::Win32::Security::Authorization::{ConvertSidToStringSidW, ConvertStringSecurityDescriptorToSecurityDescriptorW, GetNamedSecurityInfoW, SetNamedSecurityInfoW, SDDL_REVISION_1, SE_FILE_OBJECT};
use windows_sys::Win32::Security::Cryptography::{CryptProtectData, CryptUnprotectData, CRYPTPROTECT_LOCAL_MACHINE, CRYPTPROTECT_UI_FORBIDDEN, CRYPT_INTEGER_BLOB};
use windows_sys::Win32::Security::{AclSizeInformation, GetAce, GetAclInformation, GetSecurityDescriptorDacl, ACCESS_ALLOWED_ACE, ACE_HEADER, ACL, ACL_SIZE_INFORMATION, DACL_SECURITY_INFORMATION, OWNER_SECURITY_INFORMATION, PROTECTED_DACL_SECURITY_INFORMATION};

/// "device key": mixed into the DPAPI blob so a blob made for another purpose does not unwrap here.
const ENTROPY: &[u8] = b"T-Assistance device key v1";

/// Protected DACL: SYSTEM and Administrators get full control, nobody else gets anything, and nothing is inherited.
const SDDL: &str = "D:P(A;;FA;;;SY)(A;;FA;;;BA)";

/// The data folder: the same, and inherited by what is made inside it (state, logs, the key).
const SDDL_DIR: &str = "D:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)";

/// Who may own the folder and the key and hold any right on them: SYSTEM, Administrators, TrustedInstaller.
const TRUSTED_SIDS: [&str; 3] = ["S-1-5-18", "S-1-5-32-544", "S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464"];

/// Rights that change a folder or what is in it: write data, append, write extended attributes, delete child, write
/// attributes, DELETE, change the ACL, take ownership, generic write, generic all.
const WRITE_MASK: u32 = 0x0000_0002 | 0x0000_0004 | 0x0000_0010 | 0x0000_0040 | 0x0000_0100 | 0x0001_0000 | 0x0004_0000 | 0x0008_0000 | 0x4000_0000 | 0x1000_0000;

pub struct Dpapi;

fn wide(p: &Path) -> Vec<u16> {
    p.as_os_str().encode_wide().chain(std::iter::once(0)).collect()
}

fn sid_string(sid: *mut core::ffi::c_void) -> Option<String> {
    unsafe {
        let mut s: *mut u16 = null_mut();
        if ConvertSidToStringSidW(sid, &mut s) == 0 || s.is_null() {
            return None;
        }
        let mut n = 0;
        while *s.add(n) != 0 {
            n += 1;
        }
        let out = String::from_utf16_lossy(std::slice::from_raw_parts(s, n));
        LocalFree(s as _);
        Some(out)
    }
}

fn trusted(sid: &str) -> bool {
    TRUSTED_SIDS.contains(&sid)
}

/// Owner and access list of a file or folder, checked: the owner is trusted, there is an access list, and no ACE of a
/// trusted-by-nobody account grants write rights (a folder) or any right (the key file). Anything unreadable fails.
fn check_acl(path: &Path, kind: PathKind) -> Result<(), String> {
    let name = if kind == PathKind::Dir { "data folder" } else { "device key file" };
    unsafe {
        let wpath = wide(path);
        let (mut owner, mut dacl, mut sd): (*mut core::ffi::c_void, *mut ACL, *mut core::ffi::c_void) = (null_mut(), null_mut(), null_mut());
        let rc = GetNamedSecurityInfoW(wpath.as_ptr(), SE_FILE_OBJECT, OWNER_SECURITY_INFORMATION | DACL_SECURITY_INFORMATION, &mut owner, null_mut(), &mut dacl, null_mut(), &mut sd);
        if rc != 0 {
            return Err(format!("the {name} could not be checked (Windows error {rc})"));
        }
        let result = (|| {
            let o = sid_string(owner).ok_or_else(|| format!("the owner of the {name} could not be read"))?;
            if !trusted(&o) {
                return Err(format!("the {name} was not made by the service (its owner is {o}); refusing to use it"));
            }
            if dacl.is_null() {
                return Err(format!("the {name} has no access list (everyone has access); refusing to use it"));
            }
            let mut info = ACL_SIZE_INFORMATION { AceCount: 0, AclBytesInUse: 0, AclBytesFree: 0 };
            if GetAclInformation(dacl, &mut info as *mut _ as *mut core::ffi::c_void, std::mem::size_of::<ACL_SIZE_INFORMATION>() as u32, AclSizeInformation) == 0 {
                return Err(format!("the access list of the {name} could not be read"));
            }
            for i in 0..info.AceCount {
                let mut ace: *mut core::ffi::c_void = null_mut();
                if GetAce(dacl, i, &mut ace) == 0 || ace.is_null() {
                    return Err(format!("the access list of the {name} could not be read"));
                }
                let header = &*(ace as *const ACE_HEADER);
                match header.AceType {
                    0 => {}                                                  // ACCESS_ALLOWED_ACE_TYPE: read below
                    5 | 9 | 11 | 15 | 17 => return Err(format!("the {name}'s access list has an entry type this helper does not read; refusing to use it")), // object, callback and resource-attribute allows
                    _ => continue,                                           // deny, audit and alarm entries only take rights away or record
                }
                let a = &*(ace as *const ACCESS_ALLOWED_ACE);
                let sid = std::ptr::addr_of!(a.SidStart) as *mut core::ffi::c_void;
                let who = sid_string(sid).ok_or_else(|| format!("an entry of the {name}'s access list could not be read"))?;
                if trusted(&who) {
                    continue;
                }
                let bad = if kind == PathKind::Dir { a.Mask & WRITE_MASK != 0 } else { a.Mask != 0 };
                if bad {
                    return Err(format!("the {name} gives rights to {who}; only SYSTEM and Administrators may have them"));
                }
            }
            Ok(())
        })();
        LocalFree(sd as _);
        result
    }
}

fn set_dacl(path: &Path, sddl_text: &str) -> Result<(), String> {
    let sddl: Vec<u16> = sddl_text.encode_utf16().chain(std::iter::once(0)).collect();
    let wpath = wide(path);
    unsafe {
        let mut sd = null_mut();
        if ConvertStringSecurityDescriptorToSecurityDescriptorW(sddl.as_ptr(), SDDL_REVISION_1, &mut sd, null_mut()) == 0 {
            return Err(format!("the access list could not be made (Windows error {})", GetLastError()));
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
            return Err(format!("the access list could not be set (Windows error {rc})"));
        }
    }
    Ok(())
}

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
        set_dacl(path, SDDL).map_err(|e| format!("the key file's {e}"))
    }

    fn secure_dir(&self, dir: &Path) -> Result<(), String> {
        if dir.exists() {
            // Somebody may have made this folder before the service did (a standard user can create folders in ProgramData): then they own it, and it is refused.
            check_owner_only(dir)?;
        } else {
            std::fs::create_dir_all(dir).map_err(|e| format!("cannot create {}: {e}", dir.display()))?;
        }
        set_dacl(dir, SDDL_DIR).map_err(|e| format!("the data folder's {e}"))?;
        check_acl(dir, PathKind::Dir)
    }

    fn purge_untrusted(&self, dir: &Path) -> Result<(), String> {
        let entries = std::fs::read_dir(dir).map_err(|e| format!("cannot read {}: {e}", dir.display()))?;
        for e in entries.flatten() {
            let p = e.path();
            if check_owner_only(&p).is_err() {
                let gone = if e.file_type().map(|t| t.is_dir()).unwrap_or(false) { std::fs::remove_dir_all(&p) } else { std::fs::remove_file(&p) };
                gone.map_err(|e| format!("cannot remove {}, which was not made by the service: {e}", p.display()))?;
            }
        }
        Ok(())
    }

    fn check_private(&self, path: &Path, kind: PathKind) -> Result<(), String> {
        check_acl(path, kind)
    }
}

/// Only the owner part of `check_acl`: used before the access list is replaced.
fn check_owner_only(path: &Path) -> Result<(), String> {
    unsafe {
        let wpath = wide(path);
        let (mut owner, mut sd): (*mut core::ffi::c_void, *mut core::ffi::c_void) = (null_mut(), null_mut());
        let rc = GetNamedSecurityInfoW(wpath.as_ptr(), SE_FILE_OBJECT, OWNER_SECURITY_INFORMATION, &mut owner, null_mut(), null_mut(), null_mut(), &mut sd);
        if rc != 0 {
            return Err(format!("the data folder could not be checked (Windows error {rc})"));
        }
        let o = sid_string(owner);
        LocalFree(sd as _);
        match o {
            Some(o) if trusted(&o) => Ok(()),
            Some(o) => Err(format!("the data folder was not made by the service (its owner is {o}); refusing to use it")),
            None => Err("the owner of the data folder could not be read".into()),
        }
    }
}
