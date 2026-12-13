//! Key code tables: `KeyboardEvent.code` (the physical key, as the console sends it) to the Windows virtual key and
//! scan code and to the macOS virtual key code (design 3.2 and M1 acceptance 3). Every entry of the allow-list in
//! `packages/protocol` (`INPUT_KEY_CODES`) has a row, and the test reads the shared fixture to prove it.
//!
//! The Windows helper injects by scan code (`KEYEVENTF_SCANCODE`), so the key is the physical key whatever layout
//! the person uses (US, Thai, Lao, French, ...); `win_vk` is used for keys that have no usable scan code, and by the
//! tests. macOS keycodes are the ANSI/ISO hardware codes (`kVK_*`), also independent of the layout.

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Key {
    pub code: &'static str,
    pub win_vk: u16,
    /// Set 1 scan code without the 0xE0 prefix.
    pub win_scan: u16,
    /// The scan code carries the 0xE0 prefix (and the extended-key flag).
    pub win_ext: bool,
    /// None: the key does not exist on a Mac keyboard (F21 to F24, PrintScreen, ScrollLock, Pause), so it is refused there.
    pub mac: Option<u16>,
}

pub const KEYS: &[Key] = &[
    Key { code: "KeyA", win_vk: 0x41, win_scan: 0x1E, win_ext: false, mac: Some(0x00) },
    Key { code: "KeyB", win_vk: 0x42, win_scan: 0x30, win_ext: false, mac: Some(0x0B) },
    Key { code: "KeyC", win_vk: 0x43, win_scan: 0x2E, win_ext: false, mac: Some(0x08) },
    Key { code: "KeyD", win_vk: 0x44, win_scan: 0x20, win_ext: false, mac: Some(0x02) },
    Key { code: "KeyE", win_vk: 0x45, win_scan: 0x12, win_ext: false, mac: Some(0x0E) },
    Key { code: "KeyF", win_vk: 0x46, win_scan: 0x21, win_ext: false, mac: Some(0x03) },
    Key { code: "KeyG", win_vk: 0x47, win_scan: 0x22, win_ext: false, mac: Some(0x05) },
    Key { code: "KeyH", win_vk: 0x48, win_scan: 0x23, win_ext: false, mac: Some(0x04) },
    Key { code: "KeyI", win_vk: 0x49, win_scan: 0x17, win_ext: false, mac: Some(0x22) },
    Key { code: "KeyJ", win_vk: 0x4A, win_scan: 0x24, win_ext: false, mac: Some(0x26) },
    Key { code: "KeyK", win_vk: 0x4B, win_scan: 0x25, win_ext: false, mac: Some(0x28) },
    Key { code: "KeyL", win_vk: 0x4C, win_scan: 0x26, win_ext: false, mac: Some(0x25) },
    Key { code: "KeyM", win_vk: 0x4D, win_scan: 0x32, win_ext: false, mac: Some(0x2E) },
    Key { code: "KeyN", win_vk: 0x4E, win_scan: 0x31, win_ext: false, mac: Some(0x2D) },
    Key { code: "KeyO", win_vk: 0x4F, win_scan: 0x18, win_ext: false, mac: Some(0x1F) },
    Key { code: "KeyP", win_vk: 0x50, win_scan: 0x19, win_ext: false, mac: Some(0x23) },
    Key { code: "KeyQ", win_vk: 0x51, win_scan: 0x10, win_ext: false, mac: Some(0x0C) },
    Key { code: "KeyR", win_vk: 0x52, win_scan: 0x13, win_ext: false, mac: Some(0x0F) },
    Key { code: "KeyS", win_vk: 0x53, win_scan: 0x1F, win_ext: false, mac: Some(0x01) },
    Key { code: "KeyT", win_vk: 0x54, win_scan: 0x14, win_ext: false, mac: Some(0x11) },
    Key { code: "KeyU", win_vk: 0x55, win_scan: 0x16, win_ext: false, mac: Some(0x20) },
    Key { code: "KeyV", win_vk: 0x56, win_scan: 0x2F, win_ext: false, mac: Some(0x09) },
    Key { code: "KeyW", win_vk: 0x57, win_scan: 0x11, win_ext: false, mac: Some(0x0D) },
    Key { code: "KeyX", win_vk: 0x58, win_scan: 0x2D, win_ext: false, mac: Some(0x07) },
    Key { code: "KeyY", win_vk: 0x59, win_scan: 0x15, win_ext: false, mac: Some(0x10) },
    Key { code: "KeyZ", win_vk: 0x5A, win_scan: 0x2C, win_ext: false, mac: Some(0x06) },
    Key { code: "Digit0", win_vk: 0x30, win_scan: 0x0B, win_ext: false, mac: Some(0x1D) },
    Key { code: "Numpad0", win_vk: 0x60, win_scan: 0x52, win_ext: false, mac: Some(0x52) },
    Key { code: "Digit1", win_vk: 0x31, win_scan: 0x02, win_ext: false, mac: Some(0x12) },
    Key { code: "Numpad1", win_vk: 0x61, win_scan: 0x4F, win_ext: false, mac: Some(0x53) },
    Key { code: "Digit2", win_vk: 0x32, win_scan: 0x03, win_ext: false, mac: Some(0x13) },
    Key { code: "Numpad2", win_vk: 0x62, win_scan: 0x50, win_ext: false, mac: Some(0x54) },
    Key { code: "Digit3", win_vk: 0x33, win_scan: 0x04, win_ext: false, mac: Some(0x14) },
    Key { code: "Numpad3", win_vk: 0x63, win_scan: 0x51, win_ext: false, mac: Some(0x55) },
    Key { code: "Digit4", win_vk: 0x34, win_scan: 0x05, win_ext: false, mac: Some(0x15) },
    Key { code: "Numpad4", win_vk: 0x64, win_scan: 0x4B, win_ext: false, mac: Some(0x56) },
    Key { code: "Digit5", win_vk: 0x35, win_scan: 0x06, win_ext: false, mac: Some(0x17) },
    Key { code: "Numpad5", win_vk: 0x65, win_scan: 0x4C, win_ext: false, mac: Some(0x57) },
    Key { code: "Digit6", win_vk: 0x36, win_scan: 0x07, win_ext: false, mac: Some(0x16) },
    Key { code: "Numpad6", win_vk: 0x66, win_scan: 0x4D, win_ext: false, mac: Some(0x58) },
    Key { code: "Digit7", win_vk: 0x37, win_scan: 0x08, win_ext: false, mac: Some(0x1A) },
    Key { code: "Numpad7", win_vk: 0x67, win_scan: 0x47, win_ext: false, mac: Some(0x59) },
    Key { code: "Digit8", win_vk: 0x38, win_scan: 0x09, win_ext: false, mac: Some(0x1C) },
    Key { code: "Numpad8", win_vk: 0x68, win_scan: 0x48, win_ext: false, mac: Some(0x5B) },
    Key { code: "Digit9", win_vk: 0x39, win_scan: 0x0A, win_ext: false, mac: Some(0x19) },
    Key { code: "Numpad9", win_vk: 0x69, win_scan: 0x49, win_ext: false, mac: Some(0x5C) },
    Key { code: "F1", win_vk: 0x70, win_scan: 0x3B, win_ext: false, mac: Some(0x7A) },
    Key { code: "F2", win_vk: 0x71, win_scan: 0x3C, win_ext: false, mac: Some(0x78) },
    Key { code: "F3", win_vk: 0x72, win_scan: 0x3D, win_ext: false, mac: Some(0x63) },
    Key { code: "F4", win_vk: 0x73, win_scan: 0x3E, win_ext: false, mac: Some(0x76) },
    Key { code: "F5", win_vk: 0x74, win_scan: 0x3F, win_ext: false, mac: Some(0x60) },
    Key { code: "F6", win_vk: 0x75, win_scan: 0x40, win_ext: false, mac: Some(0x61) },
    Key { code: "F7", win_vk: 0x76, win_scan: 0x41, win_ext: false, mac: Some(0x62) },
    Key { code: "F8", win_vk: 0x77, win_scan: 0x42, win_ext: false, mac: Some(0x64) },
    Key { code: "F9", win_vk: 0x78, win_scan: 0x43, win_ext: false, mac: Some(0x65) },
    Key { code: "F10", win_vk: 0x79, win_scan: 0x44, win_ext: false, mac: Some(0x6D) },
    Key { code: "F11", win_vk: 0x7A, win_scan: 0x57, win_ext: false, mac: Some(0x67) },
    Key { code: "F12", win_vk: 0x7B, win_scan: 0x58, win_ext: false, mac: Some(0x6F) },
    Key { code: "F13", win_vk: 0x7C, win_scan: 0x64, win_ext: false, mac: Some(0x69) },
    Key { code: "F14", win_vk: 0x7D, win_scan: 0x65, win_ext: false, mac: Some(0x6B) },
    Key { code: "F15", win_vk: 0x7E, win_scan: 0x66, win_ext: false, mac: Some(0x71) },
    Key { code: "F16", win_vk: 0x7F, win_scan: 0x67, win_ext: false, mac: Some(0x6A) },
    Key { code: "F17", win_vk: 0x80, win_scan: 0x68, win_ext: false, mac: Some(0x40) },
    Key { code: "F18", win_vk: 0x81, win_scan: 0x69, win_ext: false, mac: Some(0x4F) },
    Key { code: "F19", win_vk: 0x82, win_scan: 0x6A, win_ext: false, mac: Some(0x50) },
    Key { code: "F20", win_vk: 0x83, win_scan: 0x6B, win_ext: false, mac: Some(0x5A) },
    Key { code: "F21", win_vk: 0x84, win_scan: 0x6C, win_ext: false, mac: None },
    Key { code: "F22", win_vk: 0x85, win_scan: 0x6D, win_ext: false, mac: None },
    Key { code: "F23", win_vk: 0x86, win_scan: 0x6E, win_ext: false, mac: None },
    Key { code: "F24", win_vk: 0x87, win_scan: 0x76, win_ext: false, mac: None },
    Key { code: "Backquote", win_vk: 0xC0, win_scan: 0x29, win_ext: false, mac: Some(0x32) },
    Key { code: "Minus", win_vk: 0xBD, win_scan: 0x0C, win_ext: false, mac: Some(0x1B) },
    Key { code: "Equal", win_vk: 0xBB, win_scan: 0x0D, win_ext: false, mac: Some(0x18) },
    Key { code: "BracketLeft", win_vk: 0xDB, win_scan: 0x1A, win_ext: false, mac: Some(0x21) },
    Key { code: "BracketRight", win_vk: 0xDD, win_scan: 0x1B, win_ext: false, mac: Some(0x1E) },
    Key { code: "Backslash", win_vk: 0xDC, win_scan: 0x2B, win_ext: false, mac: Some(0x2A) },
    Key { code: "Semicolon", win_vk: 0xBA, win_scan: 0x27, win_ext: false, mac: Some(0x29) },
    Key { code: "Quote", win_vk: 0xDE, win_scan: 0x28, win_ext: false, mac: Some(0x27) },
    Key { code: "Comma", win_vk: 0xBC, win_scan: 0x33, win_ext: false, mac: Some(0x2B) },
    Key { code: "Period", win_vk: 0xBE, win_scan: 0x34, win_ext: false, mac: Some(0x2F) },
    Key { code: "Slash", win_vk: 0xBF, win_scan: 0x35, win_ext: false, mac: Some(0x2C) },
    Key { code: "ArrowUp", win_vk: 0x26, win_scan: 0x48, win_ext: true, mac: Some(0x7E) },
    Key { code: "ArrowDown", win_vk: 0x28, win_scan: 0x50, win_ext: true, mac: Some(0x7D) },
    Key { code: "ArrowLeft", win_vk: 0x25, win_scan: 0x4B, win_ext: true, mac: Some(0x7B) },
    Key { code: "ArrowRight", win_vk: 0x27, win_scan: 0x4D, win_ext: true, mac: Some(0x7C) },
    Key { code: "Home", win_vk: 0x24, win_scan: 0x47, win_ext: true, mac: Some(0x73) },
    Key { code: "End", win_vk: 0x23, win_scan: 0x4F, win_ext: true, mac: Some(0x77) },
    Key { code: "PageUp", win_vk: 0x21, win_scan: 0x49, win_ext: true, mac: Some(0x74) },
    Key { code: "PageDown", win_vk: 0x22, win_scan: 0x51, win_ext: true, mac: Some(0x79) },
    Key { code: "Insert", win_vk: 0x2D, win_scan: 0x52, win_ext: true, mac: Some(0x72) },
    Key { code: "Delete", win_vk: 0x2E, win_scan: 0x53, win_ext: true, mac: Some(0x75) },
    Key { code: "Escape", win_vk: 0x1B, win_scan: 0x01, win_ext: false, mac: Some(0x35) },
    Key { code: "Tab", win_vk: 0x09, win_scan: 0x0F, win_ext: false, mac: Some(0x30) },
    Key { code: "Enter", win_vk: 0x0D, win_scan: 0x1C, win_ext: false, mac: Some(0x24) },
    Key { code: "Backspace", win_vk: 0x08, win_scan: 0x0E, win_ext: false, mac: Some(0x33) },
    Key { code: "Space", win_vk: 0x20, win_scan: 0x39, win_ext: false, mac: Some(0x31) },
    Key { code: "ContextMenu", win_vk: 0x5D, win_scan: 0x5D, win_ext: true, mac: Some(0x6E) },
    Key { code: "PrintScreen", win_vk: 0x2C, win_scan: 0x37, win_ext: true, mac: None },
    Key { code: "Pause", win_vk: 0x13, win_scan: 0x45, win_ext: true, mac: None },
    Key { code: "ShiftLeft", win_vk: 0xA0, win_scan: 0x2A, win_ext: false, mac: Some(0x38) },
    Key { code: "ShiftRight", win_vk: 0xA1, win_scan: 0x36, win_ext: false, mac: Some(0x3C) },
    Key { code: "ControlLeft", win_vk: 0xA2, win_scan: 0x1D, win_ext: false, mac: Some(0x3B) },
    Key { code: "ControlRight", win_vk: 0xA3, win_scan: 0x1D, win_ext: true, mac: Some(0x3E) },
    Key { code: "AltLeft", win_vk: 0xA4, win_scan: 0x38, win_ext: false, mac: Some(0x3A) },
    Key { code: "AltRight", win_vk: 0xA5, win_scan: 0x38, win_ext: true, mac: Some(0x3D) },
    Key { code: "CapsLock", win_vk: 0x14, win_scan: 0x3A, win_ext: false, mac: Some(0x39) },
    Key { code: "NumLock", win_vk: 0x90, win_scan: 0x45, win_ext: false, mac: Some(0x47) },
    Key { code: "ScrollLock", win_vk: 0x91, win_scan: 0x46, win_ext: false, mac: None },
    Key { code: "NumpadAdd", win_vk: 0x6B, win_scan: 0x4E, win_ext: false, mac: Some(0x45) },
    Key { code: "NumpadSubtract", win_vk: 0x6D, win_scan: 0x4A, win_ext: false, mac: Some(0x4E) },
    Key { code: "NumpadMultiply", win_vk: 0x6A, win_scan: 0x37, win_ext: false, mac: Some(0x43) },
    Key { code: "NumpadDivide", win_vk: 0x6F, win_scan: 0x35, win_ext: true, mac: Some(0x4B) },
    Key { code: "NumpadDecimal", win_vk: 0x6E, win_scan: 0x53, win_ext: false, mac: Some(0x41) },
    Key { code: "NumpadEnter", win_vk: 0x0D, win_scan: 0x1C, win_ext: true, mac: Some(0x4C) },
    Key { code: "NumpadEqual", win_vk: 0x92, win_scan: 0x59, win_ext: false, mac: Some(0x51) },
    Key { code: "IntlBackslash", win_vk: 0xE2, win_scan: 0x56, win_ext: false, mac: Some(0x0A) },
    Key { code: "IntlRo", win_vk: 0xC1, win_scan: 0x73, win_ext: false, mac: Some(0x5E) },
    Key { code: "IntlYen", win_vk: 0xFF, win_scan: 0x7D, win_ext: false, mac: Some(0x5D) },
];

pub fn lookup(code: &str) -> Option<&'static Key> {
    KEYS.iter().find(|k| k.code == code)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashSet;

    fn allow_list() -> Vec<String> {
        // Written from `INPUT_KEY_CODES` and compared with it by a test in packages/protocol.
        let json = include_str!("../../../packages/protocol/test/fixtures/input-key-codes.json");
        serde_json::from_str(json).expect("fixture is a JSON array of strings")
    }

    #[test]
    fn every_allowed_code_has_a_row_and_nothing_else_does() {
        let list = allow_list();
        assert!(list.len() > 100);
        for code in &list {
            assert!(lookup(code).is_some(), "no key table row for {code}");
        }
        let have: HashSet<&str> = KEYS.iter().map(|k| k.code).collect();
        assert_eq!(have.len(), KEYS.len(), "duplicate code in the table");
        let want: HashSet<&str> = list.iter().map(String::as_str).collect();
        assert_eq!(have, want, "the table and the allow-list differ");
    }

    #[test]
    fn windows_entries_are_sane_and_distinct_where_they_must_be() {
        for k in KEYS {
            assert!(k.win_vk > 0 && k.win_vk <= 0xFF, "{}", k.code);
            assert!(k.win_scan > 0 && k.win_scan < 0x100, "{}", k.code);
        }
        // Two physical keys never share (scan, extended) except where Windows itself shares them
        // (numpad * and PrintScreen both use 0x37, told apart by the extended bit).
        let mut seen = HashSet::new();
        for k in KEYS {
            assert!(seen.insert((k.win_scan, k.win_ext)), "{} shares a scan code", k.code);
        }
        assert_eq!(lookup("KeyA").unwrap().win_vk, 0x41);
        assert_eq!(lookup("Digit0").unwrap().win_vk, 0x30);
        assert_eq!(lookup("F24").unwrap().win_vk, 0x87);
        assert!(lookup("ArrowLeft").unwrap().win_ext);
        assert!(!lookup("Numpad4").unwrap().win_ext);
        assert!(lookup("MetaLeft").is_none(), "Windows and Command keys are out of scope (design D10)");
    }

    #[test]
    fn mac_keycodes_cover_everything_except_the_keys_a_mac_lacks_and_are_distinct() {
        let mut seen = HashSet::new();
        for k in KEYS {
            match k.mac {
                Some(m) => assert!(seen.insert(m), "{} reuses mac keycode {m:#x}", k.code),
                None => assert!(matches!(k.code, "F21" | "F22" | "F23" | "F24" | "PrintScreen" | "ScrollLock" | "Pause"), "{} has no mac keycode", k.code),
            }
        }
        assert_eq!(lookup("KeyA").unwrap().mac, Some(0x00));
        assert_eq!(lookup("Enter").unwrap().mac, Some(0x24));
        assert_eq!(lookup("Space").unwrap().mac, Some(0x31));
    }
}
