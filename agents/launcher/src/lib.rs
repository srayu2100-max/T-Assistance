//! ta-launch: the Windows support app is ONE .exe: `[this launcher][agent zip][package trailer]`, and the download adds
//! `[join.json][u32 length]["TAJOIN01"]` after the last byte (design v2-ways-to-help D-W3, D-W4). Everything here is pure (bytes and paths
//! in, results out) so `cargo test` covers it on any system; `main.rs` does the file and process work.
//!
//! Package trailer (little endian), the last 56 bytes of the package: "TAPKG001", u64 payload offset, u64 payload length, 32 bytes SHA-256
//! of the payload. The same layout is written by `encodePkgTrailer` in packages/protocol/src/download.ts.

use miniz_oxide::inflate::decompress_to_vec_with_limit;
use sha2::{Digest, Sha256};
use std::path::{Component, Path, PathBuf};

pub const PKG_MAGIC: &[u8; 8] = b"TAPKG001";
pub const JOIN_MAGIC: &[u8; 8] = b"TAJOIN01";
pub const PKG_TRAILER_LEN: usize = 8 + 8 + 8 + 32;
pub const JOIN_MAX: usize = 512;
/// The most bytes read from the end of the file to find both trailers.
pub const TAIL_LEN: usize = PKG_TRAILER_LEN + 12 + JOIN_MAX;
pub const COMPLETE_MARKER: &str = ".complete";
/// A payload may not unpack to more than this (a zip bomb guard; the real agent is about 130 MB).
pub const MAX_UNPACKED: u64 = 1 << 30;
pub const MAX_ENTRIES: usize = 20_000;

#[derive(Debug, PartialEq, Eq)]
pub enum Error {
    NoPackage,
    BadTrailer,
    HashMismatch,
    BadZip(&'static str),
    UnsafeName(String),
    TooLarge,
    Unsupported(&'static str),
    Io(String),
}
impl std::fmt::Display for Error {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Error::NoPackage => write!(f, "this file does not contain the support app (it is damaged; download it again)"),
            Error::BadTrailer => write!(f, "the package information at the end of this file is not valid (download it again)"),
            Error::HashMismatch => write!(f, "the support app inside this file is damaged (checksum differs); download it again"),
            Error::BadZip(w) => write!(f, "the support app inside this file is damaged ({w})"),
            Error::UnsafeName(n) => write!(f, "refusing an unsafe file name inside the package: {n:?}"),
            Error::TooLarge => write!(f, "the support app unpacks to more than the allowed size"),
            Error::Unsupported(w) => write!(f, "unsupported package content: {w}"),
            Error::Io(w) => write!(f, "{w}"),
        }
    }
}
impl std::error::Error for Error {}

/// What the end of the file says.
#[derive(Debug, PartialEq, Eq)]
pub struct Trailers {
    /// The ticket the download added (at most 512 bytes), if any.
    pub join: Option<Vec<u8>>,
    pub payload_offset: u64,
    pub payload_len: u64,
    pub sha256: [u8; 32],
}

fn u32le(b: &[u8]) -> u32 { u32::from_le_bytes(b[..4].try_into().unwrap()) }
fn u16le(b: &[u8]) -> u16 { u16::from_le_bytes(b[..2].try_into().unwrap()) }
fn u64le(b: &[u8]) -> u64 { u64::from_le_bytes(b[..8].try_into().unwrap()) }

/// `tail` is the last `min(TAIL_LEN, file_len)` bytes of the file.
pub fn parse_trailers(tail: &[u8], file_len: u64) -> Result<Trailers, Error> {
    let mut end = tail.len();
    let mut join = None;
    let mut body_end = file_len;
    if end >= 12 && &tail[end - 8..] == JOIN_MAGIC {
        let n = u32le(&tail[end - 12..end - 8]) as usize;
        if n > JOIN_MAX || n + 12 > end || (n + 12) as u64 > file_len { return Err(Error::BadTrailer); }
        join = Some(tail[end - 12 - n..end - 12].to_vec());
        end -= 12 + n;
        body_end -= (12 + n) as u64;
    }
    if end < PKG_TRAILER_LEN { return Err(Error::NoPackage); }
    let t = &tail[end - PKG_TRAILER_LEN..end];
    if &t[..8] != PKG_MAGIC { return Err(Error::NoPackage); }
    let payload_offset = u64le(&t[8..16]);
    let payload_len = u64le(&t[16..24]);
    let mut sha256 = [0u8; 32];
    sha256.copy_from_slice(&t[24..56]);
    // The payload must lie wholly before its own trailer.
    let trailer_start = body_end - PKG_TRAILER_LEN as u64;
    match payload_offset.checked_add(payload_len) {
        Some(e) if payload_len > 0 && e <= trailer_start => {}
        _ => return Err(Error::BadTrailer),
    }
    Ok(Trailers { join, payload_offset, payload_len, sha256 })
}

pub fn sha256_of(data: &[u8]) -> [u8; 32] { Sha256::digest(data).into() }
pub fn hex8(sha: &[u8; 32]) -> String { sha[..4].iter().map(|b| format!("{b:02x}")).collect() }
/// Refuses the payload unless its SHA-256 equals the one in the trailer.
pub fn verify_payload(payload: &[u8], expected: &[u8; 32]) -> Result<(), Error> {
    if &sha256_of(payload) == expected { Ok(()) } else { Err(Error::HashMismatch) }
}

/// `%LOCALAPPDATA%\T-Assistance\Agent\<version>-<sha8>`: a new release unpacks next to the old one.
pub fn extract_dir(local_app_data: &Path, version: &str, sha: &[u8; 32]) -> PathBuf {
    local_app_data.join("T-Assistance").join("Agent").join(format!("{}-{}", version, hex8(sha)))
}
/// Review L2: every download hands over its own file, `pending-join-<16 hex>.json`, and tells the agent its name in `TA_PENDING_JOIN`
/// (an environment variable, never a command-line argument). Two downloads opened at once cannot overwrite each other's ticket.
pub const PENDING_ENV: &str = "TA_PENDING_JOIN";
pub fn pending_join_name(random: u64) -> String { format!("pending-join-{random:016x}.json") }
pub fn valid_pending_name(n: &str) -> bool {
    n.len() == "pending-join-".len() + 16 + ".json".len() && n.starts_with("pending-join-") && n.ends_with(".json")
        && n["pending-join-".len()..n.len() - 5].bytes().all(|c| matches!(c, b'0'..=b'9' | b'a'..=b'f'))
}
pub fn pending_join_path(local_app_data: &Path, name: &str) -> PathBuf { local_app_data.join("T-Assistance").join(name) }
/// An unpacked folder is trusted only when its last file, the marker, exists; otherwise it is unpacked again.
pub fn needs_extract(dir: &Path) -> bool { !dir.join(COMPLETE_MARKER).is_file() }

/// The ticket the Worker wrote, exactly `{"v":1,"link":"<43 base64url characters>"}`; anything else is not passed on.
pub fn valid_ticket(b: &[u8]) -> bool {
    const P: &[u8] = b"{\"v\":1,\"link\":\"";
    b.len() == P.len() + 43 + 2 && b.starts_with(P) && b.ends_with(b"\"}") && b[P.len()..P.len() + 43].iter().all(|c| c.is_ascii_alphanumeric() || *c == b'-' || *c == b'_')
}

/// `TOKEN_ELEVATION.TokenIsElevated` of the process token: any value but 0 means elevated (review M1: no child process is started for this).
pub fn is_elevated(token_is_elevated: u32) -> bool { token_is_elevated != 0 }

// ------------------------------------------------------------------ zip
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Entry { pub name: String, pub method: u16, pub crc: u32, pub csize: u64, pub size: u64, pub offset: u64, pub is_dir: bool }

/// Reads the central directory of `zip` (no zip64, no comment-tricks: the end record must be found within the last 64 KiB).
pub fn read_entries(zip: &[u8]) -> Result<Vec<Entry>, Error> {
    if zip.len() < 22 { return Err(Error::BadZip("too short")); }
    let min = zip.len().saturating_sub(22 + 65_535);
    let mut e = None;
    for i in (min..=zip.len() - 22).rev() {
        if u32le(&zip[i..]) == 0x0605_4b50 && i + 22 + u16le(&zip[i + 20..]) as usize == zip.len() { e = Some(i); break; }
    }
    let e = e.ok_or(Error::BadZip("no end record"))?;
    let count = u16le(&zip[e + 10..]) as usize;
    let cd_size = u32le(&zip[e + 12..]) as usize;
    let cd_off = u32le(&zip[e + 16..]) as usize;
    if count == 0xffff || cd_size == 0xffff_ffff || cd_off == 0xffff_ffff { return Err(Error::Unsupported("zip64")); }
    if count > MAX_ENTRIES { return Err(Error::TooLarge); }
    if cd_off.checked_add(cd_size).map_or(true, |x| x > e) { return Err(Error::BadZip("central directory out of range")); }
    let mut p = cd_off;
    let mut out = Vec::with_capacity(count);
    for _ in 0..count {
        if p + 46 > cd_off + cd_size || u32le(&zip[p..]) != 0x0201_4b50 { return Err(Error::BadZip("bad directory record")); }
        let flags = u16le(&zip[p + 8..]);
        let method = u16le(&zip[p + 10..]);
        let crc = u32le(&zip[p + 16..]);
        let csize = u32le(&zip[p + 20..]) as u64;
        let size = u32le(&zip[p + 24..]) as u64;
        let nl = u16le(&zip[p + 28..]) as usize;
        let xl = u16le(&zip[p + 30..]) as usize;
        let cl = u16le(&zip[p + 32..]) as usize;
        let ext = u32le(&zip[p + 38..]);
        let offset = u32le(&zip[p + 42..]) as u64;
        if p + 46 + nl + xl + cl > cd_off + cd_size { return Err(Error::BadZip("bad directory record")); }
        if flags & 1 != 0 { return Err(Error::Unsupported("encrypted entry")); }
        if csize == 0xffff_ffff || size == 0xffff_ffff || offset == 0xffff_ffff { return Err(Error::Unsupported("zip64")); }
        let name = String::from_utf8(zip[p + 46..p + 46 + nl].to_vec()).map_err(|_| Error::BadZip("name is not UTF-8"))?;
        // A unix symbolic link (mode 0o120000 in the high half of the external attributes) is never unpacked.
        if (ext >> 16) & 0o170000 == 0o120000 { return Err(Error::Unsupported("symbolic link")); }
        let is_dir = name.ends_with('/');
        out.push(Entry { name, method, crc, csize, size, offset, is_dir });
        p += 46 + nl + xl + cl;
    }
    Ok(out)
}

/// Zip-slip guard: a relative path made only of ordinary names. No `..`, no root, no drive letter or stream (`:`), no backslash tricks, no NUL,
/// no empty or `.` parts. Returns the path parts.
pub fn safe_parts(name: &str) -> Result<Vec<String>, Error> {
    let bad = || Error::UnsafeName(name.chars().take(80).collect());
    let n = name.strip_suffix('/').unwrap_or(name);
    if n.is_empty() || n.contains('\0') || n.contains('\\') || n.contains(':') || n.starts_with('/') { return Err(bad()); }
    let mut parts = Vec::new();
    for part in n.split('/') {
        if part.is_empty() || part == "." || part == ".." || part.ends_with('.') || part.ends_with(' ') { return Err(bad()); }
        if Path::new(part).components().any(|c| !matches!(c, Component::Normal(_))) { return Err(bad()); }
        parts.push(part.to_string());
    }
    Ok(parts)
}

pub fn crc32(data: &[u8]) -> u32 {
    let mut c = 0xffff_ffffu32;
    for &b in data {
        c ^= b as u32;
        for _ in 0..8 { c = if c & 1 != 0 { 0xedb8_8320 ^ (c >> 1) } else { c >> 1 }; }
    }
    !c
}

/// The bytes of one entry (stored or deflated), checked against its size and CRC.
pub fn entry_bytes(zip: &[u8], e: &Entry) -> Result<Vec<u8>, Error> {
    let o = e.offset as usize;
    if o.checked_add(30).map_or(true, |x| x > zip.len()) || u32le(&zip[o..]) != 0x0403_4b50 { return Err(Error::BadZip("bad local header")); }
    let start = o + 30 + u16le(&zip[o + 26..]) as usize + u16le(&zip[o + 28..]) as usize;
    let end = start.checked_add(e.csize as usize).filter(|x| *x <= zip.len()).ok_or(Error::BadZip("entry out of range"))?;
    let raw = &zip[start..end];
    let data = match e.method {
        0 => raw.to_vec(),
        8 => decompress_to_vec_with_limit(raw, e.size as usize).map_err(|_| Error::BadZip("cannot inflate"))?,
        _ => return Err(Error::Unsupported("compression method")),
    };
    if data.len() as u64 != e.size || crc32(&data) != e.crc { return Err(Error::BadZip("size or checksum differs")); }
    Ok(data)
}

/// Every name is checked BEFORE anything is written, then the files are written, and the marker last. `dest` is wiped first when it exists
/// without its marker (an interrupted earlier unpacking).
pub fn extract(zip: &[u8], dest: &Path) -> Result<(), Error> {
    let io = |e: std::io::Error| Error::Io(format!("cannot write {}: {e}", dest.display()));
    let entries = read_entries(zip)?;
    let mut total = 0u64;
    let mut planned = Vec::new();
    for e in &entries {
        let parts = safe_parts(&e.name)?;
        total = total.saturating_add(e.size);
        if total > MAX_UNPACKED { return Err(Error::TooLarge); }
        planned.push((parts, e));
    }
    if dest.exists() { std::fs::remove_dir_all(dest).map_err(io)?; }
    std::fs::create_dir_all(dest).map_err(io)?;
    for (parts, e) in planned {
        let mut p = dest.to_path_buf();
        for part in &parts { p.push(part); }
        if e.is_dir { std::fs::create_dir_all(&p).map_err(io)?; continue; }
        if let Some(d) = p.parent() { std::fs::create_dir_all(d).map_err(io)?; }
        std::fs::write(&p, entry_bytes(zip, e)?).map_err(io)?;
    }
    std::fs::write(dest.join(COMPLETE_MARKER), b"ok\n").map_err(io)?;
    Ok(())
}

#[cfg(test)]
mod tests;
