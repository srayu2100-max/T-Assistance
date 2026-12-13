//! Where the Console window may go (design D14, "navigation is locked to the Talio origin and the Supabase project").
//! Pure functions, tested without a window.

use url::Url;

/// Talio's web address. Fixed at build time; `TASSIST_TALIO_ORIGIN` changes it for a test build.
pub const TALIO_ORIGIN: &str = match option_env!("TASSIST_TALIO_ORIGIN") {
    Some(v) => v,
    None => "https://talioenterprisesuite.cloud",
};
/// The Supabase project Talio signs in with (Talio src/lib/sbhost.ts SB_URL).
pub const SUPABASE_ORIGIN: &str = match option_env!("TASSIST_SUPABASE_ORIGIN") {
    Some(v) => v,
    None => "https://fanxtlynaooxywfgtird.supabase.co",
};

#[derive(Debug, PartialEq, Eq)]
pub enum Nav {
    /// Load it in this window.
    Allow,
    /// An ordinary web link: open it in the person's own browser, not here.
    External,
    /// Anything else (file:, javascript:, data:, custom schemes): refused.
    Block,
}

/// The origin of a URL as "scheme://host[:port]", lower case, or None for opaque URLs.
pub fn origin_of(u: &Url) -> Option<String> {
    match u.origin() {
        url::Origin::Tuple(..) => Some(u.origin().ascii_serialization()),
        url::Origin::Opaque(_) => None,
    }
}

fn same_origin(u: &Url, origin: &str) -> bool {
    match (origin_of(u), Url::parse(origin).ok().and_then(|o| origin_of(&o))) {
        (Some(a), Some(b)) => a == b,
        _ => false,
    }
}

/// Decide a navigation of the Console window.
pub fn classify(u: &Url, talio: &str, supabase: &str) -> Nav {
    match u.scheme() {
        "blob" => {
            // blob:https://talio.../uuid — allowed only when it belongs to Talio's own origin.
            match Url::parse(u.path()) {
                Ok(inner) if same_origin(&inner, talio) => Nav::Allow,
                _ => Nav::Block,
            }
        }
        "about" if u.as_str() == "about:blank" => Nav::Allow,
        // The local fallback page shipped in the app ("tauri://localhost" on macOS, "http(s)://tauri.localhost" on Windows).
        "tauri" if u.host_str() == Some("localhost") => Nav::Allow,
        "http" | "https" if u.host_str() == Some("tauri.localhost") => Nav::Allow,
        "https" => {
            if same_origin(u, talio) || same_origin(u, supabase) { Nav::Allow } else { Nav::External }
        }
        // Plain http is never loaded inside the app; a link to it goes to the browser.
        "http" => Nav::External,
        "mailto" => Nav::External,
        _ => Nav::Block,
    }
}

/// A window.open from Talio: a live session (same origin, `app=tassist`) becomes a Console window of its own.
pub fn is_session_window(u: &Url, talio: &str) -> bool {
    same_origin(u, talio) && u.query_pairs().any(|(k, v)| k == "app" && v == "tassist")
}

/// The address the main window opens.
pub fn start_url(talio: &str) -> Url {
    let mut u = Url::parse(talio).expect("TALIO_ORIGIN is a valid URL");
    u.set_path("/");
    u.set_query(Some("app=tassist"));
    u
}

/// The marker the page reads to know it runs in the Console app (Talio src/lib/desktop.ts). Data only: no functions, no IPC.
/// It is set only on Talio's own origin.
pub fn marker_script(talio: &str, version: &str, os: &str) -> String {
    let data = serde_json::json!({ "app": "tassist-console", "version": version, "os": os });
    let origin = serde_json::to_string(talio.trim_end_matches('/')).unwrap();
    format!(
        "(function(){{try{{if(location.origin==={origin}&&!('talioDesktop' in window)){{Object.defineProperty(window,'talioDesktop',{{value:Object.freeze({data}),writable:false,configurable:false}});}}}}catch(e){{}}}})();"
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    const T: &str = "https://talioenterprisesuite.cloud";
    const S: &str = "https://fanxtlynaooxywfgtird.supabase.co";
    fn c(s: &str) -> Nav { classify(&Url::parse(s).unwrap(), T, S) }

    #[test]
    fn allows_only_talio_supabase_and_blob() {
        assert_eq!(c("https://talioenterprisesuite.cloud/?app=tassist"), Nav::Allow);
        assert_eq!(c("https://TALIOENTERPRISESUITE.cloud:443/x"), Nav::Allow);
        assert_eq!(c("https://fanxtlynaooxywfgtird.supabase.co/auth/v1/verify"), Nav::Allow);
        assert_eq!(c("blob:https://talioenterprisesuite.cloud/1b2c"), Nav::Allow);
        assert_eq!(c("about:blank"), Nav::Allow);
    }
    #[test]
    fn look_alikes_are_not_talio() {
        assert_eq!(c("https://talioenterprisesuite.cloud.evil.example/"), Nav::External);
        assert_eq!(c("https://app.talioenterprisesuite.cloud/"), Nav::External);
        assert_eq!(c("https://talioenterprisesuite.cloud:8443/"), Nav::External);
        assert_eq!(c("http://talioenterprisesuite.cloud/"), Nav::External);
        assert_eq!(c("blob:https://evil.example/1b2c"), Nav::Block);
    }
    #[test]
    fn external_https_goes_to_the_browser() {
        assert_eq!(c("https://github.com/srayu2100-max/T-Assistance/releases"), Nav::External);
        assert_eq!(c("mailto:it@example.com"), Nav::External);
    }
    #[test]
    fn dangerous_schemes_are_blocked() {
        for s in ["file:///etc/passwd", "javascript:alert(1)", "data:text/html,hi", "ms-settings:", "smb://host/share", "tauri://evil"] {
            assert_eq!(c(s), Nav::Block, "{s}");
        }
    }
    #[test]
    fn session_windows() {
        assert!(is_session_window(&Url::parse("https://talioenterprisesuite.cloud/?app=tassist&live=abc").unwrap(), T));
        assert!(!is_session_window(&Url::parse("https://talioenterprisesuite.cloud/?live=abc").unwrap(), T));
        assert!(!is_session_window(&Url::parse("https://evil.example/?app=tassist").unwrap(), T));
    }
    #[test]
    fn start_and_marker() {
        assert_eq!(start_url(T).as_str(), "https://talioenterprisesuite.cloud/?app=tassist");
        let m = marker_script(T, "1.0.0", "windows");
        assert!(m.contains("\"app\":\"tassist-console\""));
        assert!(m.contains("location.origin===\"https://talioenterprisesuite.cloud\""));
        assert!(!m.contains("__TAURI"));
    }
}
