//! Where the Console window may go. Since 13 Dec 2026 (owner: "the Console need to be like this, not login to the Talio web
//! app") the Console's screens are built into the app (dist/index.html, Talio's own build, vendored by
//! scripts/vendor-console.mjs): the window shows only that local page. It never loads the Talio website or any other site;
//! an https or mailto link opens in the person's own browser. The page reaches Talio's servers with fetch (Supabase and
//! its functions), which is not navigation and is not affected here.
//! Pure functions, tested without a window.

use url::Url;

/// The Supabase project the Console signs in with and works through (Talio src/lib/sbhost.ts SB_URL). Not loaded in the
/// window: named here only for the record of what the app talks to.
pub const SUPABASE_ORIGIN: &str = "https://fanxtlynaooxywfgtird.supabase.co";
/// Talio's web address: a link to it opens in the browser.
pub const TALIO_ORIGIN: &str = "https://talioenterprisesuite.cloud";

#[derive(Debug, PartialEq, Eq)]
pub enum Nav {
    /// Load it in this window (the app's own page only).
    Allow,
    /// An ordinary web link: open it in the person's own browser, not here.
    External,
    /// Anything else (file:, javascript:, data:, custom schemes, other local addresses): refused.
    Block,
}

/// The app's own page: "tauri://localhost" (macOS, Linux) or "http(s)://tauri.localhost" (Windows).
pub fn is_local(u: &Url) -> bool {
    match u.scheme() {
        "tauri" => u.host_str() == Some("localhost") && u.port().is_none(),
        "http" | "https" => u.host_str() == Some("tauri.localhost") && u.port().is_none(),
        _ => false,
    }
}

/// Decide a navigation of the Console window.
pub fn classify(u: &Url) -> Nav {
    if is_local(u) { return Nav::Allow; }
    match u.scheme() {
        // A blob made by the app's own page (a downloaded file, a screenshot): blob:tauri://localhost/<uuid>.
        "blob" => match Url::parse(u.path()) { Ok(inner) if is_local(&inner) => Nav::Allow, _ => Nav::Block },
        "about" if u.as_str() == "about:blank" => Nav::Allow,
        "https" | "http" | "mailto" => Nav::External,
        _ => Nav::Block,
    }
}

/// The marker the page reads to know it runs in the Console app (Talio src/lib/desktop.ts: tassistOnly). Data only: no
/// functions, no IPC. It is set only on the app's own page.
pub fn marker_script(version: &str, os: &str) -> String {
    let data = serde_json::json!({ "app": "tassist-console", "version": version, "os": os });
    format!(
        "(function(){{try{{var o=location.origin;if((o==='tauri://localhost'||o==='http://tauri.localhost'||o==='https://tauri.localhost')&&!('talioDesktop' in window)){{Object.defineProperty(window,'talioDesktop',{{value:Object.freeze({data}),writable:false,configurable:false}});}}}}catch(e){{}}}})();"
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    fn c(s: &str) -> Nav { classify(&Url::parse(s).unwrap()) }

    #[test]
    fn only_the_apps_own_page_loads() {
        assert_eq!(c("tauri://localhost/index.html"), Nav::Allow);
        assert_eq!(c("http://tauri.localhost/index.html"), Nav::Allow);
        assert_eq!(c("https://tauri.localhost/"), Nav::Allow);
        assert_eq!(c("blob:tauri://localhost/1b2c"), Nav::Allow);
        assert_eq!(c("blob:http://tauri.localhost/1b2c"), Nav::Allow);
        assert_eq!(c("about:blank"), Nav::Allow);
    }
    #[test]
    fn the_talio_website_and_every_other_site_open_in_the_browser() {
        assert_eq!(c("https://talioenterprisesuite.cloud/"), Nav::External);
        assert_eq!(c("https://talioenterprisesuite.cloud/?app=tassist"), Nav::External);
        assert_eq!(c("https://fanxtlynaooxywfgtird.supabase.co/"), Nav::External);
        assert_eq!(c("https://github.com/srayu2100-max/T-Assistance/releases"), Nav::External);
        assert_eq!(c("http://example.com/"), Nav::External);
        assert_eq!(c("mailto:it@example.com"), Nav::External);
    }
    #[test]
    fn look_alikes_of_the_local_page_are_not_it() {
        assert_eq!(c("http://tauri.localhost.evil.example/"), Nav::External);
        assert_eq!(c("http://tauri.localhost:8080/"), Nav::External);   // another port is not the app: a web link
        assert_eq!(c("tauri://evil/"), Nav::Block);
        assert_eq!(c("tauri://localhost:1234/"), Nav::Block);
        assert_eq!(c("blob:https://evil.example/1b2c"), Nav::Block);
    }
    #[test]
    fn dangerous_schemes_are_blocked() {
        for s in ["file:///etc/passwd", "javascript:alert(1)", "data:text/html,hi", "ms-settings:", "smb://host/share"] {
            assert_eq!(c(s), Nav::Block, "{s}");
        }
    }
    #[test]
    fn marker_only_on_the_local_page() {
        let m = marker_script("1.0.0", "windows");
        assert!(m.contains("\"app\":\"tassist-console\""));
        assert!(m.contains("o==='tauri://localhost'") && m.contains("o==='http://tauri.localhost'"));
        assert!(!m.contains("talioenterprisesuite") && !m.contains("__TAURI"));
    }
}
