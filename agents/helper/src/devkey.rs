//! `ta-helper devkey init | sign | delete` (design D4): the device key of an unattended computer.
//!
//! The key is an ECDSA P-256 key pair made on the computer. The private half never leaves this program: the Node
//! service asks for a signature and gets 64 bytes back (IEEE P1363, `r || s`), the form `crypto.subtle` and the
//! server use. Where the key lives:
//!
//! - Windows: `%ProgramData%\T-Assistance\device.key`, the scalar wrapped with DPAPI in machine scope
//!   (`CRYPTPROTECT_LOCAL_MACHINE`), and the file's ACL allows only SYSTEM and Administrators;
//! - macOS: `/Library/Application Support/T-Assistance/device.key`, mode 0600, owned by root (the process must be
//!   root, so an ordinary user's `ta-helper devkey sign` fails);
//! - other systems (development only): `/var/lib/t-assistance/device.key`, mode 0600.
//!
//! The commands print one JSON line: `{"jwk":{...}}`, `{"sig":"..."}` or `{"ok":true}`; a failure prints
//! `{"error":"..."}` and exits 1. Everything except the DPAPI and ACL calls is platform independent and tested here.

use p256::ecdsa::signature::Signer;
use p256::ecdsa::{Signature, SigningKey};
use std::fs;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};

/// What `sign` accepts at most on stdin (a proof message is a few hundred bytes).
pub const MAX_SIGN_INPUT: usize = 4096;

const B64: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

/// base64url without padding.
pub fn b64url(data: &[u8]) -> String {
    let mut out = String::with_capacity(data.len().div_ceil(3) * 4);
    for c in data.chunks(3) {
        let n = (c[0] as u32) << 16 | (*c.get(1).unwrap_or(&0) as u32) << 8 | *c.get(2).unwrap_or(&0) as u32;
        out.push(B64[(n >> 18) as usize & 63] as char);
        out.push(B64[(n >> 12) as usize & 63] as char);
        if c.len() > 1 {
            out.push(B64[(n >> 6) as usize & 63] as char);
        }
        if c.len() > 2 {
            out.push(B64[n as usize & 63] as char);
        }
    }
    out
}

/// How the scalar is wrapped before it is written. `Plain` is for macOS and development, where the root-only file
/// mode is the protection; Windows wraps with DPAPI.
pub trait Protect {
    fn wrap(&self, plain: &[u8]) -> Result<Vec<u8>, String>;
    fn unwrap(&self, blob: &[u8]) -> Result<Vec<u8>, String>;
    /// Called after the file exists (Windows: sets the ACL). Must fail closed.
    fn secure_file(&self, _path: &Path) -> Result<(), String> {
        Ok(())
    }
    /// Called before the key is made: the folder that will hold it exists and only SYSTEM and Administrators can change it.
    /// Windows: refuses a folder somebody else made (its owner is not SYSTEM or Administrators), then sets a protected ACL.
    fn secure_dir(&self, _dir: &Path) -> Result<(), String> {
        Ok(())
    }
    /// Called at service start after `secure_dir`: whatever in the folder was not made by SYSTEM or Administrators (a file a user planted before the
    /// folder was closed) is removed. Windows only.
    fn purge_untrusted(&self, _dir: &Path) -> Result<(), String> {
        Ok(())
    }
    /// Called every time before the key is read: the folder and the file are still private. Windows: owner is SYSTEM or
    /// Administrators and nobody else has write access to the folder (or any access to the file).
    fn check_private(&self, _path: &Path, _kind: PathKind) -> Result<(), String> {
        Ok(())
    }
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum PathKind {
    Dir,
    File,
}

#[cfg_attr(windows, allow(dead_code))]
pub struct Plain;
impl Protect for Plain {
    fn wrap(&self, plain: &[u8]) -> Result<Vec<u8>, String> {
        Ok(plain.to_vec())
    }
    fn unwrap(&self, blob: &[u8]) -> Result<Vec<u8>, String> {
        Ok(blob.to_vec())
    }
}

pub struct KeyFile<P: Protect> {
    pub path: PathBuf,
    pub protect: P,
    /// Refuse a file that anyone but its owner can read (unix), or that is not owned by this process's user.
    pub check_mode: bool,
}

#[cfg(unix)]
fn write_private(path: &Path, bytes: &[u8]) -> Result<(), String> {
    use std::os::unix::fs::{DirBuilderExt, OpenOptionsExt};
    if let Some(dir) = path.parent() {
        fs::DirBuilder::new().recursive(true).mode(0o700).create(dir).map_err(|e| format!("cannot create {}: {e}", dir.display()))?;
    }
    // `create_new`: never follow or replace something that is already there.
    let mut f = fs::OpenOptions::new().write(true).create_new(true).mode(0o600).open(path).map_err(|e| format!("cannot create the key file: {e}"))?;
    f.write_all(bytes).map_err(|e| format!("cannot write the key file: {e}"))?;
    f.sync_all().map_err(|e| format!("cannot write the key file: {e}"))
}

#[cfg(not(unix))]
fn write_private(path: &Path, bytes: &[u8]) -> Result<(), String> {
    if let Some(dir) = path.parent() {
        fs::create_dir_all(dir).map_err(|e| format!("cannot create {}: {e}", dir.display()))?;
    }
    let mut f = fs::OpenOptions::new().write(true).create_new(true).open(path).map_err(|e| format!("cannot create the key file: {e}"))?;
    f.write_all(bytes).map_err(|e| format!("cannot write the key file: {e}"))?;
    f.sync_all().map_err(|e| format!("cannot write the key file: {e}"))
}

#[cfg(unix)]
fn mode_ok(path: &Path) -> Result<(), String> {
    use std::os::unix::fs::MetadataExt;
    let m = fs::symlink_metadata(path).map_err(|e| format!("cannot read the key file: {e}"))?;
    if !m.file_type().is_file() {
        return Err("the key file is not a regular file".into());
    }
    if m.mode() & 0o077 != 0 {
        return Err("the key file is readable by others".into());
    }
    // SAFETY: geteuid has no preconditions.
    if m.uid() != unsafe { libc::geteuid() } {
        return Err("the key file belongs to someone else".into());
    }
    Ok(())
}

#[cfg(not(unix))]
fn mode_ok(_path: &Path) -> Result<(), String> {
    Ok(())
}

impl<P: Protect> KeyFile<P> {
    pub fn load(&self) -> Result<Option<SigningKey>, String> {
        let blob = match fs::read(&self.path) {
            Ok(b) => b,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            Err(e) => return Err(format!("cannot read the key file: {e}")),
        };
        self.check_private()?;
        if self.check_mode {
            mode_ok(&self.path)?;
        }
        let plain = self.protect.unwrap(&blob)?;
        SigningKey::from_slice(&plain).map(Some).map_err(|_| "the key file is damaged".to_string())
    }

    /// Service start: close the folder (protected ACL, owner checked), remove what is not trusted, then check everything. Makes the folder when it is missing.
    pub fn secure_and_check(&self) -> Result<(), String> {
        if let Some(dir) = self.path.parent() {
            self.protect.secure_dir(dir)?;
            self.protect.purge_untrusted(dir)?;
        }
        self.check_private()
    }

    /// The folder and the key file (when there is one) are still private to SYSTEM and Administrators. Creates nothing.
    pub fn check_private(&self) -> Result<(), String> {
        if let Some(dir) = self.path.parent() {
            if dir.exists() {
                self.protect.check_private(dir, PathKind::Dir)?;
            }
        }
        if self.path.exists() {
            self.protect.check_private(&self.path, PathKind::File)?;
        }
        Ok(())
    }

    /// The key that is there, or a new one.
    pub fn load_or_create(&self) -> Result<SigningKey, String> {
        if let Some(k) = self.load()? {
            return Ok(k);
        }
        if let Some(dir) = self.path.parent() {
            self.protect.secure_dir(dir)?;
        }
        let key = SigningKey::random(&mut rand_core::OsRng);
        let wrapped = self.protect.wrap(&key.to_bytes()[..])?;
        write_private(&self.path, &wrapped)?;
        if let Err(e) = self.protect.secure_file(&self.path) {
            let _ = fs::remove_file(&self.path);
            return Err(e);
        }
        Ok(key)
    }

    pub fn delete(&self) -> Result<(), String> {
        match fs::remove_file(&self.path) {
            Ok(()) => Ok(()),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
            Err(e) => Err(format!("cannot delete the key file: {e}")),
        }
    }
}

pub fn jwk_json(key: &SigningKey) -> String {
    let point = key.verifying_key().to_encoded_point(false);
    let (x, y) = (point.x().expect("uncompressed"), point.y().expect("uncompressed"));
    format!(r#"{{"kty":"EC","crv":"P-256","x":"{}","y":"{}"}}"#, b64url(x), b64url(y))
}

/// 64 bytes, `r || s`.
pub fn sign(key: &SigningKey, data: &[u8]) -> [u8; 64] {
    let sig: Signature = key.sign(data);
    let mut out = [0u8; 64];
    out.copy_from_slice(&sig.to_bytes()[..]);
    out
}

/// The command line `ta-helper devkey <init|sign|delete>`. Returns the process exit code.
pub fn run<P: Protect>(sub: &str, store: &KeyFile<P>, stdin: &mut dyn Read, stdout: &mut dyn Write) -> i32 {
    let fail = |stdout: &mut dyn Write, msg: &str| {
        let _ = writeln!(stdout, r#"{{"error":{}}}"#, serde_json::to_string(msg).unwrap_or_else(|_| "\"failed\"".into()));
        1
    };
    match sub {
        "init" => match store.load_or_create() {
            Ok(k) => {
                let _ = writeln!(stdout, r#"{{"jwk":{}}}"#, jwk_json(&k));
                0
            }
            Err(e) => fail(stdout, &e),
        },
        "sign" => {
            let mut data = Vec::new();
            if stdin.take(MAX_SIGN_INPUT as u64 + 1).read_to_end(&mut data).is_err() {
                return fail(stdout, "cannot read the data to sign");
            }
            if data.is_empty() || data.len() > MAX_SIGN_INPUT {
                return fail(stdout, "the data to sign must be 1 to 4096 bytes");
            }
            match store.load() {
                Ok(Some(k)) => {
                    let _ = writeln!(stdout, r#"{{"sig":"{}"}}"#, b64url(&sign(&k, &data)));
                    0
                }
                Ok(None) => fail(stdout, "no device key"),
                Err(e) => fail(stdout, &e),
            }
        }
        "check" => match store.secure_and_check() {
            Ok(()) => {
                let _ = writeln!(stdout, r#"{{"ok":true}}"#);
                0
            }
            Err(e) => fail(stdout, &e),
        },
        "delete" => match store.delete() {
            Ok(()) => {
                let _ = writeln!(stdout, r#"{{"ok":true}}"#);
                0
            }
            Err(e) => fail(stdout, &e),
        },
        _ => fail(stdout, "usage: ta-helper devkey init | sign | check | delete"),
    }
}

/// `ta-helper devkey ...` on this system.
pub fn run_native(sub: &str, stdin: &mut dyn Read, stdout: &mut dyn Write) -> i32 {
    #[cfg(windows)]
    {
        let base = std::env::var_os("ProgramData").map(PathBuf::from).unwrap_or_else(|| PathBuf::from(r"C:\ProgramData"));
        let store = KeyFile { path: base.join("T-Assistance").join("device.key"), protect: crate::win::secure::Dpapi, check_mode: false };
        run(sub, &store, stdin, stdout)
    }
    #[cfg(not(windows))]
    {
        // SAFETY: geteuid has no preconditions.
        let root = unsafe { libc::geteuid() } == 0;
        #[cfg(target_os = "macos")]
        let dir = PathBuf::from("/Library/Application Support/T-Assistance");
        #[cfg(not(target_os = "macos"))]
        let dir = PathBuf::from("/var/lib/t-assistance");
        // The key belongs to the system service: an ordinary user cannot read (or make) it, so cannot sign as this computer.
        if !root && cfg!(target_os = "macos") {
            let _ = writeln!(stdout, r#"{{"error":"the device key is only available to the system service"}}"#);
            return 1;
        }
        let store = KeyFile { path: dir.join("device.key"), protect: Plain, check_mode: true };
        run(sub, &store, stdin, stdout)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use p256::ecdsa::signature::Verifier;
    use p256::ecdsa::VerifyingKey;
    use std::io::Cursor;

    fn tmpdir(name: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("ta-devkey-{}-{}-{name}", std::process::id(), std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos()));
        fs::create_dir_all(&d).unwrap();
        d
    }
    fn store(dir: &Path) -> KeyFile<Plain> {
        KeyFile { path: dir.join("sub").join("device.key"), protect: Plain, check_mode: true }
    }
    fn call(s: &KeyFile<Plain>, sub: &str, input: &[u8]) -> (i32, String) {
        let mut out = Vec::new();
        let code = run(sub, s, &mut Cursor::new(input.to_vec()), &mut out);
        (code, String::from_utf8(out).unwrap())
    }

    #[test]
    fn base64url_matches_known_values() {
        assert_eq!(b64url(b""), "");
        assert_eq!(b64url(b"f"), "Zg");
        assert_eq!(b64url(b"fo"), "Zm8");
        assert_eq!(b64url(b"foo"), "Zm9v");
        assert_eq!(b64url(&[0xfb, 0xff, 0xfe]), "-__-");
    }

    #[test]
    fn init_makes_a_jwk_that_verifies_what_sign_signs() {
        let d = tmpdir("a");
        let s = store(&d);
        let (code, out) = call(&s, "init", b"");
        assert_eq!(code, 0, "{out}");
        let v: serde_json::Value = serde_json::from_str(&out).unwrap();
        let jwk = &v["jwk"];
        assert_eq!((jwk["kty"].as_str(), jwk["crv"].as_str()), (Some("EC"), Some("P-256")));
        assert_eq!(jwk["x"].as_str().unwrap().len(), 43);
        assert_eq!(jwk["y"].as_str().unwrap().len(), 43);
        // the same key the second time
        assert_eq!(call(&s, "init", b"").1, out);
        let msg = b"tassist-device-v1\nheartbeat\nasset\n7\nabc";
        let (code, sig_out) = call(&s, "sign", msg);
        assert_eq!(code, 0, "{sig_out}");
        let sig_b64 = serde_json::from_str::<serde_json::Value>(&sig_out).unwrap()["sig"].as_str().unwrap().to_string();
        assert_eq!(sig_b64.len(), 86);
        // verify with the public key rebuilt from the JWK
        let k = s.load().unwrap().unwrap();
        let vk: VerifyingKey = *k.verifying_key();
        let mut raw = [0u8; 64];
        let bytes = sign(&k, msg);
        raw.copy_from_slice(&bytes);
        assert!(vk.verify(msg, &Signature::from_slice(&raw).unwrap()).is_ok());
        assert!(vk.verify(b"another message", &Signature::from_slice(&raw).unwrap()).is_err());
        assert_eq!(b64url(&bytes), sig_b64, "the command prints the same signature (RFC 6979 is deterministic)");
        fs::remove_dir_all(d).unwrap();
    }

    #[test]
    fn sign_needs_a_key_and_bounded_input() {
        let d = tmpdir("b");
        let s = store(&d);
        let (code, out) = call(&s, "sign", b"data");
        assert_eq!(code, 1);
        assert!(out.contains("no device key"), "{out}");
        call(&s, "init", b"");
        assert_eq!(call(&s, "sign", b"").0, 1);
        assert_eq!(call(&s, "sign", &vec![1u8; MAX_SIGN_INPUT + 1]).0, 1);
        assert_eq!(call(&s, "sign", &vec![1u8; MAX_SIGN_INPUT]).0, 0);
        fs::remove_dir_all(d).unwrap();
    }

    #[test]
    fn delete_forgets_the_key_and_a_new_one_differs() {
        let d = tmpdir("c");
        let s = store(&d);
        let first = call(&s, "init", b"").1;
        assert_eq!(call(&s, "delete", b""), (0, "{\"ok\":true}\n".to_string()));
        assert_eq!(call(&s, "delete", b"").0, 0, "deleting twice is fine");
        assert_eq!(call(&s, "sign", b"x").0, 1);
        assert_ne!(call(&s, "init", b"").1, first);
        fs::remove_dir_all(d).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn the_file_is_private_and_a_loose_one_is_refused() {
        use std::os::unix::fs::PermissionsExt;
        let d = tmpdir("d");
        let s = store(&d);
        call(&s, "init", b"");
        assert_eq!(fs::metadata(&s.path).unwrap().permissions().mode() & 0o777, 0o600);
        assert_eq!(fs::metadata(s.path.parent().unwrap()).unwrap().permissions().mode() & 0o777, 0o700);
        fs::set_permissions(&s.path, fs::Permissions::from_mode(0o644)).unwrap();
        let (code, out) = call(&s, "sign", b"x");
        assert_eq!(code, 1);
        assert!(out.contains("readable by others"), "{out}");
        fs::remove_dir_all(d).unwrap();
    }

    #[test]
    fn a_damaged_file_is_an_error_not_a_new_key() {
        let d = tmpdir("e");
        let s = store(&d);
        call(&s, "init", b"");
        fs::write(&s.path, b"short").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&s.path, fs::Permissions::from_mode(0o600)).unwrap();
        }
        assert_eq!(call(&s, "init", b"").0, 1);
        assert!(fs::read(&s.path).unwrap() == b"short", "the damaged file is left alone");
        fs::remove_dir_all(d).unwrap();
    }

    #[test]
    fn unknown_subcommand_is_usage() {
        let d = tmpdir("f");
        assert_eq!(call(&store(&d), "dance", b"").0, 1);
        fs::remove_dir_all(d).unwrap();
    }

    /// A protection that records what it was asked and can say "not private" (what the Windows ACL check does for a folder a user made).
    struct Guard {
        dir_secured: std::cell::Cell<u32>,
        private: bool,
    }
    impl Protect for Guard {
        fn wrap(&self, plain: &[u8]) -> Result<Vec<u8>, String> {
            Ok(plain.to_vec())
        }
        fn unwrap(&self, blob: &[u8]) -> Result<Vec<u8>, String> {
            Ok(blob.to_vec())
        }
        fn secure_dir(&self, _dir: &Path) -> Result<(), String> {
            self.dir_secured.set(self.dir_secured.get() + 1);
            if self.private { Ok(()) } else { Err("the data folder was not made by the service".into()) }
        }
        fn check_private(&self, _p: &Path, _k: PathKind) -> Result<(), String> {
            if self.private { Ok(()) } else { Err("the data folder is writable by others".into()) }
        }
    }

    #[test]
    fn the_folder_is_secured_before_a_key_is_made_and_a_folder_that_is_not_private_refuses_everything() {
        let d = tmpdir("g");
        let ok = KeyFile { path: d.join("sub").join("device.key"), protect: Guard { dir_secured: Default::default(), private: true }, check_mode: false };
        let mut out = Vec::new();
        assert_eq!(run("init", &ok, &mut Cursor::new(Vec::new()), &mut out), 0);
        assert_eq!(ok.protect.dir_secured.get(), 1);
        // the same key file, now judged not private: sign, check and init all refuse
        let bad = KeyFile { path: ok.path.clone(), protect: Guard { dir_secured: Default::default(), private: false }, check_mode: false };
        for sub in ["sign", "check", "init"] {
            let mut o = Vec::new();
            assert_eq!(run(sub, &bad, &mut Cursor::new(b"data".to_vec()), &mut o), 1, "{sub}");
            assert!(String::from_utf8(o).unwrap().contains("error"), "{sub}");
        }
        assert!(ok.path.exists(), "a refused key is not deleted");
        // a new key is not made in a folder somebody else made
        let planted = KeyFile { path: d.join("planted").join("device.key"), protect: Guard { dir_secured: Default::default(), private: false }, check_mode: false };
        assert_eq!(run("init", &planted, &mut Cursor::new(Vec::new()), &mut Vec::new()), 1);
        assert!(!planted.path.exists());
        fs::remove_dir_all(d).unwrap();
    }

    #[test]
    fn check_secures_the_folder_first_and_refuses_when_that_fails() {
        let d = tmpdir("i");
        let ok = KeyFile { path: d.join("sub").join("device.key"), protect: Guard { dir_secured: Default::default(), private: true }, check_mode: false };
        assert_eq!(run("check", &ok, &mut Cursor::new(Vec::new()), &mut Vec::new()), 0);
        assert_eq!(ok.protect.dir_secured.get(), 1, "secure_dir ran before the check");
        let bad = KeyFile { path: d.join("sub").join("device.key"), protect: Guard { dir_secured: Default::default(), private: false }, check_mode: false };
        assert_eq!(run("check", &bad, &mut Cursor::new(Vec::new()), &mut Vec::new()), 1);
        fs::remove_dir_all(d).unwrap();
    }

    #[test]
    fn check_creates_nothing_and_passes_on_a_missing_folder() {
        let d = tmpdir("h");
        let s = store(&d);
        assert_eq!(call(&s, "check", b"").0, 0);
        assert!(!s.path.exists());
        fs::remove_dir_all(d).unwrap();
    }
}
