//! Pure parsing of the helper's own Windows command line, so the child gets its arguments exactly as the agent
//! wrote them (design D3 and M2: no re-quoting of `cmd.exe /d /s /c` verbatim arguments).
//!
//! The Node agent starts the helper with `windowsVerbatimArguments: true` and pre-quotes what needs quoting:
//!
//! ```text
//! ta-helper.exe job -- C:\Windows\System32\cmd.exe /d /s /c "chcp 65001>nul & dir"
//! ```
//!
//! Rust's `std::env::args()` would split this line and lose the quotes, and rebuilding a line from the pieces cannot
//! be exact for cmd.exe. So on Windows the helper reads the raw line (`GetCommandLineW`) and passes everything after
//! the executable on to the child byte for byte. This module is platform independent so `cargo test` covers it on Linux.

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum JobCommand {
    /// `job --selftest`
    SelfTest,
    /// `job -- <exe> <rest>`: run `exe`, with `command_line` as its complete command line.
    Run { exe: String, command_line: String },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CmdlineError {
    NotJob,
    MissingSeparator,
    MissingExecutable,
    UnterminatedQuote,
    NotAbsolute(String),
}

impl std::fmt::Display for CmdlineError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            CmdlineError::NotJob => write!(f, "usage: ta-helper job --selftest | job -- <absolute exe> [args...]"),
            CmdlineError::MissingSeparator => write!(f, "expected `--` after `job`"),
            CmdlineError::MissingExecutable => write!(f, "no executable after `--`"),
            CmdlineError::UnterminatedQuote => write!(f, "unterminated quote in the command line"),
            CmdlineError::NotAbsolute(p) => write!(f, "the executable must be an absolute path: {p}"),
        }
    }
}

impl std::error::Error for CmdlineError {}

fn is_ws(c: char) -> bool {
    c == ' ' || c == '\t'
}

/// Splits off one token: `"quoted path"` (quotes removed) or up to the next space or tab.
/// Returns the token and the untouched rest.
fn take_token(s: &str) -> Result<(String, &str), CmdlineError> {
    if let Some(rest) = s.strip_prefix('"') {
        match rest.find('"') {
            Some(i) => Ok((rest[..i].to_string(), &rest[i + 1..])),
            None => Err(CmdlineError::UnterminatedQuote),
        }
    } else {
        let end = s.find(is_ws).unwrap_or(s.len());
        Ok((s[..end].to_string(), &s[end..]))
    }
}

/// True for `C:\...`, `C:/...` and `\\server\share\...`.
pub fn is_absolute_windows(p: &str) -> bool {
    let b = p.as_bytes();
    (b.len() >= 3 && b[0].is_ascii_alphabetic() && b[1] == b':' && (b[2] == b'\\' || b[2] == b'/')) || p.starts_with("\\\\")
}

/// `raw` is the whole command line of the helper process, program name included.
pub fn parse_job(raw: &str) -> Result<JobCommand, CmdlineError> {
    parse_with(raw, "job", true)
}

/// `ta-helper runas-user -- <absolute exe> [args...]`: the same shape as `job -- ...` (design D4), without a self test.
pub fn parse_runas_user(raw: &str) -> Result<JobCommand, CmdlineError> {
    parse_with(raw, "runas-user", false)
}

fn parse_with(raw: &str, name: &str, selftest: bool) -> Result<JobCommand, CmdlineError> {
    let (_program, rest) = take_token(raw.trim_start_matches(is_ws))?;
    let rest = rest.trim_start_matches(is_ws);
    let (sub, rest) = take_token(rest)?;
    if sub != name {
        return Err(CmdlineError::NotJob);
    }
    let rest = rest.trim_start_matches(is_ws);
    let (flag, after) = take_token(rest)?;
    if selftest && flag == "--selftest" {
        return if after.trim_matches(is_ws).is_empty() { Ok(JobCommand::SelfTest) } else { Err(CmdlineError::NotJob) };
    }
    if flag != "--" {
        return Err(CmdlineError::MissingSeparator);
    }
    let after = after.trim_start_matches(is_ws);
    if after.is_empty() {
        return Err(CmdlineError::MissingExecutable);
    }
    let (exe, tail) = take_token(after)?;
    if exe.is_empty() {
        return Err(CmdlineError::MissingExecutable);
    }
    if !is_absolute_windows(&exe) {
        return Err(CmdlineError::NotAbsolute(exe));
    }
    // The tail is copied exactly, including its first separator and every quote.
    let command_line = format!("\"{exe}\"{tail}");
    Ok(JobCommand::Run { exe, command_line })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn run(raw: &str) -> (String, String) {
        match parse_job(raw).unwrap() {
            JobCommand::Run { exe, command_line } => (exe, command_line),
            other => panic!("{other:?}"),
        }
    }

    #[test]
    fn cmd_verbatim_arguments_are_not_requoted() {
        let (exe, line) = run(r#""C:\Program Files\T-Assistance\ta-helper.exe" job -- C:\Windows\System32\cmd.exe /d /s /c "chcp 65001>nul & echo "a b" & dir""#);
        assert_eq!(exe, r"C:\Windows\System32\cmd.exe");
        assert_eq!(line, r#""C:\Windows\System32\cmd.exe" /d /s /c "chcp 65001>nul & echo "a b" & dir""#);
    }

    #[test]
    fn powershell_arguments_pass_through_exactly() {
        let raw = r#"ta-helper.exe job -- "C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe" -NoLogo -NoProfile -NonInteractive -Command "[Console]::OutputEncoding=[Text.Encoding]::UTF8;Get-Date \"x\"""#;
        let (exe, line) = run(raw);
        assert_eq!(exe, r"C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe");
        assert_eq!(
            line,
            r#""C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe" -NoLogo -NoProfile -NonInteractive -Command "[Console]::OutputEncoding=[Text.Encoding]::UTF8;Get-Date \"x\"""#
        );
    }

    #[test]
    fn spacing_inside_the_tail_is_kept() {
        let (_, line) = run(r"h.exe job -- C:\x\a.exe  one   two ");
        assert_eq!(line, "\"C:\\x\\a.exe\"  one   two ");
    }

    #[test]
    fn no_arguments_is_just_the_quoted_exe() {
        let (_, line) = run(r"h.exe job -- C:\x\a.exe");
        assert_eq!(line, "\"C:\\x\\a.exe\"");
    }

    #[test]
    fn a_literal_dashdash_after_the_exe_is_data() {
        let (exe, line) = run(r"h.exe job -- C:\x\a.exe -- job --selftest");
        assert_eq!(exe, r"C:\x\a.exe");
        assert_eq!(line, "\"C:\\x\\a.exe\" -- job --selftest");
    }

    #[test]
    fn selftest() {
        assert_eq!(parse_job(r#""C:\a b\ta-helper.exe" job --selftest"#).unwrap(), JobCommand::SelfTest);
        assert_eq!(parse_job("ta-helper job --selftest  ").unwrap(), JobCommand::SelfTest);
        assert!(parse_job("ta-helper job --selftest extra").is_err());
    }

    #[test]
    fn refuses_what_it_must_not_run() {
        assert_eq!(parse_job("ta-helper desk"), Err(CmdlineError::NotJob));
        assert_eq!(parse_job("ta-helper job"), Err(CmdlineError::MissingSeparator));
        assert_eq!(parse_job("ta-helper job x"), Err(CmdlineError::MissingSeparator));
        assert_eq!(parse_job("ta-helper job --"), Err(CmdlineError::MissingExecutable));
        assert!(matches!(parse_job("ta-helper job -- cmd.exe /c dir"), Err(CmdlineError::NotAbsolute(_))));
        assert!(matches!(parse_job(r"ta-helper job -- .\cmd.exe"), Err(CmdlineError::NotAbsolute(_))));
        assert_eq!(parse_job(r#"ta-helper job -- "C:\unterminated"#), Err(CmdlineError::UnterminatedQuote));
    }

    #[test]
    fn runas_user_has_the_same_shape_and_no_selftest() {
        match parse_runas_user(r#""C:\h\ta-helper.exe" runas-user -- C:\Windows\System32\cmd.exe /d /s /c "dir & echo "x y"""#).unwrap() {
            JobCommand::Run { exe, command_line } => {
                assert_eq!(exe, r"C:\Windows\System32\cmd.exe");
                assert_eq!(command_line, r#""C:\Windows\System32\cmd.exe" /d /s /c "dir & echo "x y"""#);
            }
            other => panic!("{other:?}"),
        }
        assert!(parse_runas_user("h.exe runas-user --selftest").is_err());
        assert_eq!(parse_runas_user("h.exe job -- C:\\x.exe"), Err(CmdlineError::NotJob));
        assert!(matches!(parse_runas_user("h.exe runas-user -- cmd.exe"), Err(CmdlineError::NotAbsolute(_))));
    }

    #[test]
    fn absolute_paths() {
        assert!(is_absolute_windows(r"C:\Windows\cmd.exe"));
        assert!(is_absolute_windows(r"\\srv\share\a.exe"));
        assert!(!is_absolute_windows("cmd.exe"));
        assert!(!is_absolute_windows("C:cmd.exe"));
    }
}
