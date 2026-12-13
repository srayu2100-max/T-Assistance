//! T-Assistance Console for Windows and macOS (design v2-complete.md D14, M10).
//!
//! A program of its own (owner, 13 Dec 2026: "the Console need to be like this, not login to the Talio web app"). The
//! window shows the Console's screens built into the app (dist/index.html: Talio's own build, vendored by
//! scripts/vendor-console.mjs, with its SOURCE.json): its own sign-in window (Talio user name, password and two-step),
//! then Home with the queues and the computers, and live sessions in tabs. It never loads the Talio website; the page
//! talks to Talio's servers (Supabase and its functions) with fetch, exactly as Talio's pages do. The page gets no Tauri
//! IPC at all (capabilities/ grants nothing, and `withGlobalTauri` is off). The app adds no server surface.

pub mod policy;
pub mod update;

use policy::{classify, marker_script, Nav, TALIO_ORIGIN};
use tauri::webview::{NewWindowResponse, WebviewWindowBuilder};
use tauri::{AppHandle, WebviewUrl, Wry};
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};
use tauri_plugin_opener::OpenerExt;
use url::Url;

pub const VERSION: &str = env!("CARGO_PKG_VERSION");

fn os_name() -> &'static str {
    if cfg!(target_os = "windows") { "windows" } else if cfg!(target_os = "macos") { "macos" } else { "linux" }
}

/// Hand an ordinary web link to the person's browser (only http, https and mailto get this far).
fn open_outside(app: &AppHandle, u: &Url) {
    let _ = app.opener().open_url(u.as_str(), None::<&str>);
}

/// The Console window: its own page only, the marker, and links handed to the browser.
fn console_window(app: &AppHandle) -> tauri::Result<tauri::WebviewWindow<Wry>> {
    let nav_app = app.clone();
    let new_app = app.clone();
    WebviewWindowBuilder::new(app, "main", WebviewUrl::App("index.html".into()))
        .title("T-Assistance Console")
        .inner_size(1440.0, 900.0)
        .min_inner_size(960.0, 600.0)
        .initialization_script(marker_script(VERSION, os_name()))
        .on_navigation(move |u| match classify(u) {
            Nav::Allow => true,
            Nav::External => { open_outside(&nav_app, u); false }
            Nav::Block => false,
        })
        // window.open: never a second web window; a web link goes to the browser.
        .on_new_window(move |u, _features| {
            if classify(&u) == Nav::External { open_outside(&new_app, &u); }
            NewWindowResponse::Deny
        })
        .build()
}

fn check_for_update(app: AppHandle) {
    let Some(json) = update::fetch(update::MANIFEST_URL) else { return };
    let Some(o) = update::offer(&json, VERSION, TALIO_ORIGIN) else { return };
    let msg = if o.notes.is_empty() {
        format!("T-Assistance Console {} is available. You have {}.\n\nOpen the download page?", o.version, VERSION)
    } else {
        format!("T-Assistance Console {} is available. You have {}.\n\n{}\n\nOpen the download page?", o.version, VERSION, o.notes)
    };
    let page = o.page.clone();
    let app2 = app.clone();
    app.dialog()
        .message(msg)
        .title(format!("Update to {}?", o.version))
        .kind(MessageDialogKind::Info)
        .buttons(MessageDialogButtons::OkCancelCustom("Open download page".into(), "Not now".into()))
        .show(move |yes| { if yes { open_outside(&app2, &page); } });
}

pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .setup(|app| {
            let handle = app.handle().clone();
            console_window(&handle)?;
            // Update check: now, then every 24 hours.
            std::thread::spawn(move || loop {
                check_for_update(handle.clone());
                std::thread::sleep(std::time::Duration::from_secs(24 * 60 * 60));
            });
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("T-Assistance Console could not start");
}

#[cfg(test)]
mod tests {
    /// Design D14: the remote Talio page gets no Tauri permissions. Every capability file must grant nothing, and none
    /// may name remote URLs.
    #[test]
    fn capabilities_grant_nothing_to_remote_pages() {
        let dir = concat!(env!("CARGO_MANIFEST_DIR"), "/capabilities");
        let mut seen = 0;
        for e in std::fs::read_dir(dir).unwrap() {
            let p = e.unwrap().path();
            if p.extension().and_then(|x| x.to_str()) != Some("json") { continue; }
            seen += 1;
            let v: serde_json::Value = serde_json::from_str(&std::fs::read_to_string(&p).unwrap()).unwrap();
            assert!(v.get("remote").is_none(), "{} names remote URLs", p.display());
            let perms = v.get("permissions").and_then(|x| x.as_array()).cloned().unwrap_or_default();
            assert!(perms.is_empty(), "{} grants {:?}", p.display(), perms);
        }
        assert!(seen >= 1);
        let conf: serde_json::Value = serde_json::from_str(include_str!("../tauri.conf.json")).unwrap();
        assert_eq!(conf["app"]["withGlobalTauri"], serde_json::Value::Bool(false));
        assert_eq!(conf["bundle"]["macOS"]["minimumSystemVersion"], "13.3");
        assert_eq!(conf["version"], env!("CARGO_PKG_VERSION"));
    }

    /// The Console's screens in dist/ are the Talio build that SOURCE.json names (scripts/vendor-console.mjs), unchanged.
    #[test]
    fn the_console_screens_are_the_recorded_talio_build() {
        use sha2::{Digest, Sha256};
        let dir = concat!(env!("CARGO_MANIFEST_DIR"), "/dist");
        let html = std::fs::read(format!("{dir}/index.html")).unwrap();
        let src: serde_json::Value = serde_json::from_str(&std::fs::read_to_string(format!("{dir}/SOURCE.json")).unwrap()).unwrap();
        let sum: String = Sha256::digest(&html).iter().map(|b| format!("{b:02x}")).collect();
        assert_eq!(src["sha256"].as_str().unwrap(), sum, "dist/index.html was changed by hand: run scripts/vendor-console.mjs");
        assert_eq!(src["bytes"].as_u64().unwrap() as usize, html.len());
        assert_eq!(src["from"], "srayu2100-max/Talio-Enterprise-Suite");
        let text = String::from_utf8_lossy(&html);
        assert!(text.contains("tassist-console"), "the copied build has no Console");
    }
}
