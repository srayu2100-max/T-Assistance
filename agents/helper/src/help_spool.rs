//! How a "Get help" request gets from the person's session to the root service on macOS (design D6). The per-user
//! LaunchAgent runs `ta-helper tray`, which shows the menu bar item; when the person sends text it is written as one small
//! file into a spool folder (`/Library/Application Support/T-Assistance/help`, mode 1733: anyone can add a file, nobody can
//! list or read others'). The service reads it, checks that the file's owner is the signed-in console user, files the
//! request with the server and deletes the file. Nothing else crosses: no socket, no command, only up to 500 characters of text.

use std::fs;
use std::io::Write;
use std::path::Path;

pub const MAX_HELP_CHARS: usize = 500;

/// Writes one request. The file is private to the person (0600), is never replaced and holds `{"problem":"..."}`.
pub fn write_request(dir: &Path, uid: u32, text: &str) -> Result<(), String> {
    let cleaned: String = text.chars().filter(|c| !c.is_control() || *c == '\n').collect();
    let problem: String = cleaned.trim().chars().take(MAX_HELP_CHARS).collect();
    let problem = problem.as_str();
    if problem.is_empty() {
        return Err("nothing to send".into());
    }
    let nanos = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_nanos()).unwrap_or(0);
    let path = dir.join(format!("help-{uid}-{nanos}.json"));
    let body = serde_json::json!({ "problem": problem }).to_string();
    let mut opts = fs::OpenOptions::new();
    opts.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    let mut f = opts.open(&path).map_err(|e| format!("cannot write the request: {e}"))?;
    f.write_all(body.as_bytes()).map_err(|e| format!("cannot write the request: {e}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_request_is_one_private_bounded_file() {
        let d = std::env::temp_dir().join(format!("ta-help-{}", std::process::id()));
        fs::create_dir_all(&d).unwrap();
        write_request(&d, 501, &format!("  {}\u{7}  ", "x".repeat(900))).unwrap();
        assert!(write_request(&d, 501, "   ").is_err());
        let files: Vec<_> = fs::read_dir(&d).unwrap().map(|e| e.unwrap().path()).collect();
        assert_eq!(files.len(), 1);
        let name = files[0].file_name().unwrap().to_string_lossy().into_owned();
        assert!(name.starts_with("help-501-") && name.ends_with(".json"), "{name}");
        let v: serde_json::Value = serde_json::from_slice(&fs::read(&files[0]).unwrap()).unwrap();
        assert_eq!(v["problem"].as_str().unwrap().chars().count(), 500);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(fs::metadata(&files[0]).unwrap().permissions().mode() & 0o777, 0o600);
        }
        fs::remove_dir_all(&d).unwrap();
    }
}
