//! T-Assistance Console for Windows and macOS (design v2-complete.md D14, M10).
//!
//! A small shell around Talio's IT Support console: the main window loads `https://<talio>/?app=tassist`, where Talio
//! shows only the Console (queue, computers, session key) after the person signs in with their Talio account and
//! two-step. Each live session opens in a window of its own. The page gets no Tauri IPC at all (capabilities/ grants
//! nothing, and `withGlobalTauri` is off), so it is exactly as powerful as in a browser. The app adds no server surface.

pub mod policy;
pub mod update;

use policy::{classify, is_session_window, marker_script, start_url, Nav, SUPABASE_ORIGIN, TALIO_ORIGIN};
use std::sync::atomic::{AtomicU32, Ordering};
use tauri::webview::{NewWindowResponse, WebviewWindowBuilder};
use tauri::{AppHandle, WebviewUrl, Wry};
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};
use tauri_plugin_opener::OpenerExt;
use url::Url;

pub const VERSION: &str = env!("CARGO_PKG_VERSION");
static NEXT_WINDOW: AtomicU32 = AtomicU32::new(1);

fn os_name() -> &'static str {
    if cfg!(target_os = "windows") { "windows" } else if cfg!(target_os = "macos") { "macos" } else { "linux" }
}

/// Hand an ordinary web link to the person's browser (only http, https and mailto get this far).
fn open_outside(app: &AppHandle, u: &Url) {
    let _ = app.opener().open_url(u.as_str(), None::<&str>);
}

/// A Console window: the same lock, the same marker and the same handling of links in every window.
fn console_window(app: &AppHandle, label: &str, url: Url, title: &str, size: (f64, f64)) -> tauri::Result<tauri::WebviewWindow<Wry>> {
    let nav_app = app.clone();
    let new_app = app.clone();
    WebviewWindowBuilder::new(app, label, WebviewUrl::External(url))
        .title(title)
        .inner_size(size.0, size.1)
        .min_inner_size(960.0, 600.0)
        .initialization_script(marker_script(TALIO_ORIGIN, VERSION, os_name()))
        .on_navigation(move |u| match classify(u, TALIO_ORIGIN, SUPABASE_ORIGIN) {
            Nav::Allow => true,
            Nav::External => { open_outside(&nav_app, u); false }
            Nav::Block => false,
        })
        .on_new_window(move |u, _features| {
            if is_session_window(&u, TALIO_ORIGIN) {
                // Opened from the window's own handler: build it a moment later, off this callback.
                let app = new_app.clone();
                tauri::async_runtime::spawn(async move {
                    let n = NEXT_WINDOW.fetch_add(1, Ordering::Relaxed);
                    let _ = console_window(&app, &format!("session-{n}"), u, "T-Assistance session", (1360.0, 880.0));
                });
            } else if classify(&u, TALIO_ORIGIN, SUPABASE_ORIGIN) == Nav::External {
                open_outside(&new_app, &u);
            }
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
            console_window(&handle, "main", start_url(TALIO_ORIGIN), "T-Assistance Console", (1440.0, 900.0))?;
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
}
