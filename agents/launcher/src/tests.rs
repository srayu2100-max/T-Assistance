use super::*;
use miniz_oxide::deflate::compress_to_vec;

/// A minimal zip writer for the tests: `(name, data, deflate?)`, with an optional unix mode in the external attributes.
fn make_zip(files: &[(&str, &[u8], bool)]) -> Vec<u8> { make_zip_mode(&files.iter().map(|(n, d, c)| (*n, *d, *c, 0o100644u32)).collect::<Vec<_>>()) }
fn make_zip_mode(files: &[(&str, &[u8], bool, u32)]) -> Vec<u8> {
    let mut out = Vec::new();
    let mut cd = Vec::new();
    for (name, data, deflate, mode) in files {
        let comp = if *deflate { compress_to_vec(data, 6) } else { data.to_vec() };
        let method: u16 = if *deflate { 8 } else { 0 };
        let off = out.len() as u32;
        out.extend_from_slice(&0x0403_4b50u32.to_le_bytes());
        out.extend_from_slice(&[20, 0, 0, 8]); // version, flags 0x0800
        out.extend_from_slice(&method.to_le_bytes());
        out.extend_from_slice(&[0, 0, 0x21, 0]);
        out.extend_from_slice(&crc32(data).to_le_bytes());
        out.extend_from_slice(&(comp.len() as u32).to_le_bytes());
        out.extend_from_slice(&(data.len() as u32).to_le_bytes());
        out.extend_from_slice(&(name.len() as u16).to_le_bytes());
        out.extend_from_slice(&0u16.to_le_bytes());
        out.extend_from_slice(name.as_bytes());
        out.extend_from_slice(&comp);
        cd.extend_from_slice(&0x0201_4b50u32.to_le_bytes());
        cd.extend_from_slice(&[0x1e, 3, 20, 0, 0, 8]);
        cd.extend_from_slice(&method.to_le_bytes());
        cd.extend_from_slice(&[0, 0, 0x21, 0]);
        cd.extend_from_slice(&crc32(data).to_le_bytes());
        cd.extend_from_slice(&(comp.len() as u32).to_le_bytes());
        cd.extend_from_slice(&(data.len() as u32).to_le_bytes());
        cd.extend_from_slice(&(name.len() as u16).to_le_bytes());
        cd.extend_from_slice(&[0, 0, 0, 0, 0, 0, 0, 0]);
        cd.extend_from_slice(&(mode << 16).to_le_bytes());
        cd.extend_from_slice(&off.to_le_bytes());
        cd.extend_from_slice(name.as_bytes());
    }
    let cd_off = out.len() as u32;
    out.extend_from_slice(&cd);
    out.extend_from_slice(&0x0605_4b50u32.to_le_bytes());
    out.extend_from_slice(&[0, 0, 0, 0]);
    out.extend_from_slice(&(files.len() as u16).to_le_bytes());
    out.extend_from_slice(&(files.len() as u16).to_le_bytes());
    out.extend_from_slice(&(cd.len() as u32).to_le_bytes());
    out.extend_from_slice(&cd_off.to_le_bytes());
    out.extend_from_slice(&0u16.to_le_bytes());
    out
}
fn pkg_trailer(off: u64, len: u64, sha: &[u8; 32]) -> Vec<u8> {
    let mut t = Vec::new();
    t.extend_from_slice(PKG_MAGIC); t.extend_from_slice(&off.to_le_bytes()); t.extend_from_slice(&len.to_le_bytes()); t.extend_from_slice(sha);
    t
}
fn join_trailer(ticket: &[u8]) -> Vec<u8> { let mut t = ticket.to_vec(); t.extend_from_slice(&(ticket.len() as u32).to_le_bytes()); t.extend_from_slice(JOIN_MAGIC); t }
const TICKET: &[u8] = br#"{"v":1,"link":"k7Qx_-Zr2Wm9AaBbCcDdEeFfGgHhIiJjKkLlMmNnOoPp"}"#;
fn ticket43() -> Vec<u8> { format!("{{\"v\":1,\"link\":\"{}\"}}", "k".repeat(43)).into_bytes() }
fn tmpdir(tag: &str) -> PathBuf {
    let d = std::env::temp_dir().join(format!("ta-launch-{tag}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&d);
    std::fs::create_dir_all(&d).unwrap();
    d
}
/// stub + payload + trailer, as the release exe is.
fn exe_with(payload: &[u8]) -> (Vec<u8>, u64) {
    let stub = vec![0x4du8; 1000];
    let mut f = stub.clone();
    f.extend_from_slice(payload);
    f.extend_from_slice(&pkg_trailer(stub.len() as u64, payload.len() as u64, &sha256_of(payload)));
    let len = f.len() as u64;
    (f, len)
}
fn tail_of(f: &[u8]) -> &[u8] { &f[f.len().saturating_sub(TAIL_LEN)..] }

#[test]
fn trailer_without_a_join_trailer() {
    let payload = make_zip(&[("a.txt", b"hello", true)]);
    let (f, len) = exe_with(&payload);
    let t = parse_trailers(tail_of(&f), len).unwrap();
    assert_eq!(t.join, None);
    assert_eq!(t.payload_offset, 1000);
    assert_eq!(t.payload_len, payload.len() as u64);
    assert_eq!(t.sha256, sha256_of(&payload));
    assert!(verify_payload(&payload, &t.sha256).is_ok());
}
#[test]
fn trailer_with_a_join_trailer() {
    let payload = make_zip(&[("a.txt", b"hello", false)]);
    let (mut f, _) = exe_with(&payload);
    f.extend_from_slice(&join_trailer(TICKET));
    let len = f.len() as u64;
    let t = parse_trailers(tail_of(&f), len).unwrap();
    assert_eq!(t.join.as_deref(), Some(TICKET));
    assert_eq!(t.payload_offset, 1000);
    assert_eq!(t.sha256, sha256_of(&payload));
}
#[test]
fn a_file_without_the_package_trailer_or_with_a_lying_one_is_refused() {
    let plain = vec![1u8; 300];
    assert_eq!(parse_trailers(&plain, 300), Err(Error::NoPackage));
    let payload = make_zip(&[("a", b"x", false)]);
    // payload claims to reach past its own trailer
    let mut f = vec![0u8; 100];
    f.extend_from_slice(&pkg_trailer(50, 10_000, &sha256_of(&payload)));
    assert_eq!(parse_trailers(&f, f.len() as u64), Err(Error::BadTrailer));
    // zero length payload
    let mut g = vec![0u8; 100];
    g.extend_from_slice(&pkg_trailer(10, 0, &[0; 32]));
    assert_eq!(parse_trailers(&g, g.len() as u64), Err(Error::BadTrailer));
    // a join trailer whose length is larger than 512
    let (mut h, _) = exe_with(&payload);
    let mut bad = vec![0u8; 100]; bad.extend_from_slice(&(9999u32).to_le_bytes()); bad.extend_from_slice(JOIN_MAGIC);
    h.extend_from_slice(&bad);
    let hl = h.len() as u64;
    assert_eq!(parse_trailers(tail_of(&h), hl), Err(Error::BadTrailer));
}
#[test]
fn a_bad_payload_hash_is_refused() {
    let payload = make_zip(&[("a.txt", b"hello", true)]);
    let mut other = payload.clone();
    other[10] ^= 0xff;
    assert_eq!(verify_payload(&other, &sha256_of(&payload)), Err(Error::HashMismatch));
}
#[test]
fn zip_slip_names_are_refused() {
    for bad in ["../evil.txt", "a/../../evil", "/abs/path", "C:/Windows/x", "C:\\Windows\\x", "a\\b", "a/./b", "a//b", "", "x\0y", "dir/..", "..", "name.", "con:stream", "\\\\server\\share\\f"] {
        assert!(matches!(safe_parts(bad), Err(Error::UnsafeName(_))), "{bad:?} should be refused");
    }
    assert_eq!(safe_parts("node/node.exe").unwrap(), vec!["node", "node.exe"]);
    assert_eq!(safe_parts("app/node_modules/@node-datachannel/win32-x64-msvc/").unwrap().len(), 4);
    assert_eq!(safe_parts("agent.config.json").unwrap(), vec!["agent.config.json"]);
}
#[test]
fn extract_refuses_a_zip_with_one_unsafe_name_before_writing_anything() {
    let zip = make_zip(&[("good.txt", b"x", false), ("../evil.txt", b"y", false)]);
    let d = tmpdir("slip");
    let dest = d.join("out");
    assert!(matches!(extract(&zip, &dest), Err(Error::UnsafeName(_))));
    assert!(!dest.exists());
    assert!(!d.join("evil.txt").exists());
    let _ = std::fs::remove_dir_all(d);
}
#[test]
fn extract_writes_files_stored_and_deflated_and_the_marker_last() {
    let big: Vec<u8> = (0..100_000u32).map(|i| (i % 251) as u8).collect();
    let zip = make_zip(&[("node/", b"", false), ("node/node.exe", &big, true), ("app/main.mjs", b"console.log(1)\n", false), ("agent.config.json", b"{}\n", true)]);
    let d = tmpdir("ok");
    let dest = d.join("Agent").join("0.1.0-abcd1234");
    assert!(needs_extract(&dest));
    extract(&zip, &dest).unwrap();
    assert!(!needs_extract(&dest));
    assert_eq!(std::fs::read(dest.join("node").join("node.exe")).unwrap(), big);
    assert_eq!(std::fs::read(dest.join("app").join("main.mjs")).unwrap(), b"console.log(1)\n");
    assert_eq!(std::fs::read(dest.join("agent.config.json")).unwrap(), b"{}\n");
    let _ = std::fs::remove_dir_all(d);
}
#[test]
fn an_incomplete_folder_without_the_marker_is_extracted_again() {
    let zip = make_zip(&[("app/main.mjs", b"new\n", false)]);
    let d = tmpdir("partial");
    let dest = d.join("v");
    std::fs::create_dir_all(dest.join("app")).unwrap();
    std::fs::write(dest.join("app").join("main.mjs"), b"half written").unwrap();
    std::fs::write(dest.join("stale.txt"), b"old").unwrap();
    assert!(needs_extract(&dest));
    extract(&zip, &dest).unwrap();
    assert!(!needs_extract(&dest));
    assert_eq!(std::fs::read(dest.join("app").join("main.mjs")).unwrap(), b"new\n");
    assert!(!dest.join("stale.txt").exists(), "leftovers of the interrupted unpacking are removed");
    let _ = std::fs::remove_dir_all(d);
}
#[test]
fn the_extract_path_is_under_local_app_data() {
    let local = Path::new("C:\\Users\\nita\\AppData\\Local");
    let sha = sha256_of(b"x");
    let p = extract_dir(local, "0.1.0", &sha);
    assert!(p.starts_with(local));
    assert!(p.to_string_lossy().contains("T-Assistance"));
    assert!(p.file_name().unwrap().to_string_lossy().starts_with("0.1.0-"));
    assert_eq!(p.file_name().unwrap().to_string_lossy().len(), "0.1.0-".len() + 8);
    let n = pending_join_name(0x0123_4567_89ab_cdef);
    assert_eq!(n, "pending-join-0123456789abcdef.json");
    assert!(valid_pending_name(&n));
    assert!(pending_join_path(local, &n).starts_with(local));
    assert_eq!(pending_join_path(local, &n).file_name().unwrap().to_string_lossy(), n);
}
#[test]
fn every_download_gets_its_own_pending_file() {
    assert_ne!(pending_join_name(1), pending_join_name(2));
    assert!(valid_pending_name(&pending_join_name(0)) && valid_pending_name(&pending_join_name(u64::MAX)));
    for bad in ["pending-join.json", "pending-join-0123456789abcde.json", "pending-join-0123456789abcdeff.json", "pending-join-0123456789ABCDEF.json", "pending-join-0123456789abcdeg.json",
        "../pending-join-0123456789abcdef.json", "pending-join-0123456789abcdef.json.tmp", "pending-join-..\\abcdef012345.json", ""] {
        assert!(!valid_pending_name(bad), "{bad}");
    }
}
#[test]
fn damaged_zips_are_refused_not_trusted() {
    let zip = make_zip(&[("a.txt", b"hello world hello world", true)]);
    let mut z = zip.clone();
    z[35] ^= 0x55; // inside the entry data
    let entries = read_entries(&z).unwrap();
    assert!(entry_bytes(&z, &entries[0]).is_err());
    assert!(read_entries(&zip[..zip.len() - 5]).is_err());
    assert!(read_entries(&[1, 2, 3]).is_err());
}
#[test]
fn a_symbolic_link_entry_is_refused() {
    let zip = make_zip_mode(&[("link", b"/etc/passwd", false, 0o120777)]);
    assert!(matches!(read_entries(&zip), Err(Error::Unsupported(_))));
}
#[test]
fn a_zip_bomb_is_refused() {
    // a directory that claims more than the cap is refused before anything is written
    let mut zip = make_zip(&[("a.bin", b"abc", false), ("b.bin", b"abc", false)]);
    let e = zip.len() - 22;
    let cd_off = u32::from_le_bytes(zip[e + 16..e + 20].try_into().unwrap()) as usize;
    zip[cd_off + 24..cd_off + 28].copy_from_slice(&0x7fff_ffffu32.to_le_bytes());
    let first_len = 46 + "a.bin".len();
    zip[cd_off + first_len + 24..cd_off + first_len + 28].copy_from_slice(&0x7fff_ffffu32.to_le_bytes());
    let d = tmpdir("bomb");
    assert_eq!(extract(&zip, &d.join("x")), Err(Error::TooLarge));
    assert!(!d.join("x").exists());
    let _ = std::fs::remove_dir_all(d);
}
#[test]
fn the_join_ticket_is_passed_on_only_in_its_exact_shape() {
    assert!(valid_ticket(&ticket43()));
    assert!(!valid_ticket(TICKET));
    assert!(!valid_ticket(br#"{"v":1,"link":"kkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkk","serverUrl":"x"}"#));
    let mut t = ticket43(); t[20] = b'/';
    assert!(!valid_ticket(&t));
    assert!(!valid_ticket(b""));
}
#[test]
fn an_elevated_token_is_recognised() {
    // TOKEN_ELEVATION.TokenIsElevated: 0 is a standard token, anything else is elevated (no child process such as whoami is started)
    assert!(is_elevated(1));
    assert!(is_elevated(0xFFFF_FFFF));
    assert!(!is_elevated(0));
}
#[test]
fn crc32_matches_the_known_value() { assert_eq!(crc32(b"123456789"), 0xCBF4_3926); }
