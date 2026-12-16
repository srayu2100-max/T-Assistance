//! The words of the helper's own windows (design D10: plain language, what is asked and by whom). Platform independent
//! so the text is tested on any machine; the windows in `win/` and `mac/` only lay it out.

use crate::platform::{ConsentRequest, FileRequest, SasRequest};

/// A capability in the words the person reads.
pub fn cap_words(cap: &str) -> &'static str {
    match cap {
        "view" => "see your screen",
        "control" => "use your mouse and keyboard",
        "chat" => "chat with you",
        "sysinfo" => "read system information (hardware, software, settings)",
        "shell" => "run commands",
        "files_push" => "send files to this computer",
        "files_pull" => "get files from this computer",
        "files_manage" => "create, rename and delete files and folders",
        "registry_write" => "change Windows settings in the registry",
        "elevated" => "do the above as administrator (with full rights)",
        _ => "do something this version does not know",
    }
}

pub fn consent_title() -> &'static str {
    "T-Assistance: IT support asks to connect"
}

/// The lines of the consent dialog. The last line says what happens when nobody answers.
pub fn consent_lines(r: &ConsentRequest) -> Vec<String> {
    let mut v = vec![format!("{} from IT support wants to connect to this computer.", r.technician), "They ask to:".to_string()];
    for c in &r.caps {
        v.push(format!("   - {}", cap_words(c)));
    }
    if let Some(reason) = &r.reason {
        v.push(format!("Reason given: {reason}"));
    }
    v.push(format!("If you choose Allow, you will then type a {}-digit security code that they read to you.", r.sas_digits));
    v.push(format!("If you do nothing for {} seconds, or choose Don't allow, the connection is refused.", r.timeout.as_secs()));
    v
}

pub fn file_title() -> &'static str {
    "T-Assistance: IT support asks for a file"
}

/// The lines of the file dialog: who, which file (the real path and the size), and what silence means.
pub fn file_lines(r: &FileRequest) -> Vec<String> {
    let size = r.size.map(|n| format!(" ({} bytes)", n)).unwrap_or_default();
    vec![
        format!("{} from IT support asks to copy this file from your computer:", r.technician),
        format!("   {}{}", r.path, size),
        format!("If you do nothing for {} seconds, or choose Don't send, nothing is sent.", r.timeout.as_secs()),
    ]
}

pub fn sas_title() -> &'static str {
    "T-Assistance: security code"
}

pub fn sas_lines(r: &SasRequest) -> Vec<String> {
    vec![
        format!("Type the {}-digit code that {} reads to you.", r.digits, r.technician),
        "It proves that the person on the phone is the one connected. Do not type a code that someone else asks you to read out.".to_string(),
    ]
}

pub fn help_title() -> &'static str {
    "T-Assistance: Get help"
}

pub fn help_lines() -> Vec<String> {
    vec!["Tell IT support what is wrong (up to 500 characters). They will see your name, this computer and this text, and nothing else.".to_string()]
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;

    #[test]
    fn consent_text_says_who_what_why_and_what_silence_means() {
        let r = ConsentRequest { technician: "Anna (anna, Hotel One)".into(), caps: vec!["sysinfo".into(), "shell".into(), "elevated".into()], reason: Some("Printer is down".into()), timeout: Duration::from_secs(60), sas_digits: 6 };
        let t = consent_lines(&r).join("\n");
        assert!(t.contains("Anna (anna, Hotel One)"));
        assert!(t.contains("read system information") && t.contains("run commands") && t.contains("as administrator"));
        assert!(t.contains("Printer is down"));
        assert!(t.contains("6-digit"));
        assert!(t.contains("60 seconds") && t.contains("refused"));
    }

    #[test]
    fn every_known_capability_has_words_and_an_unknown_one_is_not_hidden() {
        for c in ["view", "control", "chat", "sysinfo", "shell", "files_push", "files_pull", "files_manage", "registry_write", "elevated"] {
            assert!(!cap_words(c).starts_with("do something"), "{c}");
        }
        assert!(cap_words("teleport").starts_with("do something"));
    }

    #[test]
    fn sas_text_warns_against_reading_codes_out() {
        let t = sas_lines(&SasRequest { technician: "Anna".into(), digits: 6, timeout: Duration::from_secs(120) }).join(" ");
        assert!(t.contains("6-digit") && t.contains("Do not type a code that someone else asks you"));
    }
}
