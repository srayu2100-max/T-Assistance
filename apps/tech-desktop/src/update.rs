//! The update check (design D14). At start and every 24 hours the app reads a small JSON file that the release workflow
//! publishes, and when it names a newer version it asks "Update to x.y.z?". Yes opens the download page in the person's
//! browser; the app never downloads or runs anything itself, so a tampered file can at worst show a wrong version
//! number or a link, and the link must be on GitHub's release pages or Talio's own origin.

use semver::Version;
use serde::Deserialize;
use url::Url;

/// Published by .github/workflows/release-console.yml under the fixed release tag "console-latest".
pub const MANIFEST_URL: &str = "https://github.com/srayu2100-max/T-Assistance/releases/download/console-latest/console-latest.json";
pub const RELEASES_PREFIX: &str = "https://github.com/srayu2100-max/T-Assistance/releases/";

#[derive(Debug, Deserialize, PartialEq)]
pub struct Manifest {
    pub version: String,
    #[serde(default)]
    pub notes: String,
    pub page: String,
}

#[derive(Debug, PartialEq)]
pub struct Offer { pub version: String, pub notes: String, pub page: Url }

/// Read the manifest; Some(offer) only when it is well formed, strictly newer and its page is an allowed address.
pub fn offer(json: &str, current: &str, talio: &str) -> Option<Offer> {
    let m: Manifest = serde_json::from_str(json).ok()?;
    let new = Version::parse(m.version.trim()).ok()?;
    let cur = Version::parse(current).ok()?;
    if new <= cur || !new.pre.is_empty() { return None; }
    let page = Url::parse(&m.page).ok()?;
    let talio_ok = Url::parse(talio).ok().map(|t| t.origin() == page.origin()).unwrap_or(false);
    if page.scheme() != "https" || !(m.page.starts_with(RELEASES_PREFIX) || talio_ok) { return None; }
    let notes: String = m.notes.chars().filter(|c| !c.is_control() || *c == '\n').take(400).collect();
    Some(Offer { version: new.to_string(), notes, page })
}

/// Fetch the manifest (10 s limit, 64 KB at most). Any failure is silent: the next check tries again.
pub fn fetch(url: &str) -> Option<String> {
    let agent = ureq::AgentBuilder::new().timeout(std::time::Duration::from_secs(10)).build();
    let r = agent.get(url).set("Accept", "application/json").call().ok()?;
    let mut s = String::new();
    use std::io::Read;
    r.into_reader().take(64 * 1024).read_to_string(&mut s).ok()?;
    Some(s)
}

#[cfg(test)]
mod tests {
    use super::*;
    const T: &str = "https://talioenterprisesuite.cloud";
    fn j(v: &str, page: &str) -> String { serde_json::json!({ "version": v, "notes": "Fixes", "page": page }).to_string() }
    const PAGE: &str = "https://github.com/srayu2100-max/T-Assistance/releases/tag/v1.1.0-console";

    #[test]
    fn newer_version_is_offered() {
        let o = offer(&j("1.1.0", PAGE), "1.0.0", T).unwrap();
        assert_eq!(o.version, "1.1.0");
        assert_eq!(o.page.as_str(), PAGE);
    }
    #[test]
    fn same_older_or_prerelease_is_not() {
        assert!(offer(&j("1.0.0", PAGE), "1.0.0", T).is_none());
        assert!(offer(&j("0.9.9", PAGE), "1.0.0", T).is_none());
        assert!(offer(&j("1.1.0-beta.1", PAGE), "1.0.0", T).is_none());
    }
    #[test]
    fn page_must_be_github_releases_or_talio() {
        assert!(offer(&j("1.1.0", "https://talioenterprisesuite.cloud/?app=tassist"), "1.0.0", T).is_some());
        assert!(offer(&j("1.1.0", "https://evil.example/setup.exe"), "1.0.0", T).is_none());
        assert!(offer(&j("1.1.0", "https://github.com/someone-else/T-Assistance/releases/x"), "1.0.0", T).is_none());
        assert!(offer(&j("1.1.0", "http://github.com/srayu2100-max/T-Assistance/releases/"), "1.0.0", T).is_none());
        assert!(offer(&j("1.1.0", "file:///C:/x.exe"), "1.0.0", T).is_none());
    }
    #[test]
    fn broken_manifests_are_ignored() {
        assert!(offer("not json", "1.0.0", T).is_none());
        assert!(offer("{\"version\":\"one\",\"page\":\"x\"}", "1.0.0", T).is_none());
        assert!(offer("{}", "1.0.0", T).is_none());
    }
}
