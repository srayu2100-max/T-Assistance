//! The helper's own windows on macOS (design 5.4, D6): the consent dialog and the security code entry are standard
//! dialogs shown with `osascript` (`display dialog ... giving up after N`, which gives the timeout for free), run in the
//! person's session because the desk helper is started with `launchctl asuser`. The text goes in as arguments, never into
//! the script. The "Get help" tray is an `NSStatusItem` with one menu entry; its text box is the same kind of dialog.

use super::banner::on_main;
use crate::dialogtext;
use crate::platform::*;
use objc2::rc::Retained;
use objc2::{define_class, msg_send, sel, DefinedClass, MainThreadMarker, MainThreadOnly};
use objc2_app_kit::{NSMenu, NSMenuItem, NSStatusBar, NSStatusItem};
use objc2_foundation::{NSObject, NSObjectProtocol, NSString};
use std::cell::RefCell;
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;

/// The AppleScript every dialog uses. Arguments: title, text, buttons (comma separated), default answer ("-" = none), seconds.
const SCRIPT: &str = r#"on run argv
  set theTitle to item 1 of argv
  set theText to item 2 of argv
  set theButtons to my splitList(item 3 of argv)
  set theAnswer to item 4 of argv
  set theSeconds to (item 5 of argv) as integer
  if theAnswer is "-" then
    set r to display dialog theText with title theTitle buttons theButtons default button (last item of theButtons) cancel button (first item of theButtons) with icon caution giving up after theSeconds
    return "button=" & (button returned of r) & "|gaveup=" & (gave up of r)
  else
    set r to display dialog theText with title theTitle default answer "" buttons theButtons default button (last item of theButtons) cancel button (first item of theButtons) giving up after theSeconds
    return "button=" & (button returned of r) & "|gaveup=" & (gave up of r) & "|text=" & (text returned of r)
  end if
end run
on splitList(s)
  set AppleScript's text item delimiters to ","
  set l to text items of s
  set AppleScript's text item delimiters to ""
  return l
end splitList"#;

#[derive(Debug, PartialEq, Eq)]
pub enum Reply {
    Button { label: String, text: Option<String> },
    GaveUp,
    Cancelled,
}

/// Parses `button=Allow|gaveup=false|text=123456`. A cancel button makes osascript fail (exit 1), which is `Cancelled`.
pub fn parse_reply(out: &str) -> Reply {
    let line = out.trim();
    let mut button = None;
    let mut gave_up = false;
    let mut text = None;
    // `text=` is last and may contain `|`: split it off first.
    let (head, t) = match line.find("|text=") {
        Some(i) => (&line[..i], Some(line[i + 6..].to_string())),
        None => (line, None),
    };
    for part in head.split('|') {
        if let Some(b) = part.strip_prefix("button=") {
            button = Some(b.to_string());
        } else if part == "gaveup=true" {
            gave_up = true;
        }
    }
    if let Some(t) = t {
        text = Some(t);
    }
    if gave_up {
        return Reply::GaveUp;
    }
    match button {
        Some(label) => Reply::Button { label, text },
        None => Reply::Cancelled,
    }
}

fn dialog(title: &str, text: &str, buttons: &[&str], answer: bool, timeout: Duration) -> Reply {
    let child = Command::new("/usr/bin/osascript")
        .arg("-e")
        .arg(SCRIPT)
        .arg("--")
        .arg(title)
        .arg(text)
        .arg(buttons.join(","))
        .arg(if answer { "" } else { "-" })
        .arg(timeout.as_secs().max(1).to_string())
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .stdout(Stdio::piped())
        .spawn();
    let Ok(child) = child else { return Reply::Cancelled };
    // `giving up after` closes the dialog; the extra seconds only cover a hung osascript.
    match child.wait_with_output() {
        Ok(o) if o.status.success() => parse_reply(&String::from_utf8_lossy(&o.stdout)),
        _ => Reply::Cancelled,
    }
}

// ------------------------------------------------------------------------------------------------ the tray

struct Ivars {
    on_help: Arc<dyn Fn(String) + Send + Sync>,
    open: Arc<AtomicBool>,
}

define_class!(
    #[unsafe(super(NSObject))]
    #[thread_kind = MainThreadOnly]
    #[name = "TAssistTrayTarget"]
    #[ivars = Ivars]
    struct TrayTarget;

    unsafe impl NSObjectProtocol for TrayTarget {}

    impl TrayTarget {
        #[unsafe(method(help:))]
        fn help(&self, _sender: Option<&NSObject>) {
            let (cb, open) = (self.ivars().on_help.clone(), self.ivars().open.clone());
            if open.swap(true, Ordering::SeqCst) {
                return;
            }
            // The dialog blocks, so it runs off the main thread.
            std::thread::spawn(move || {
                let r = dialog(dialogtext::help_title(), &dialogtext::help_lines().join("\n"), &["Cancel", "Send"], true, Duration::from_secs(600));
                open.store(false, Ordering::SeqCst);
                if let Reply::Button { label, text: Some(t) } = r {
                    if label == "Send" && !t.trim().is_empty() {
                        cb(t);
                    }
                }
            });
        }
    }
);

struct Live {
    _item: Retained<NSStatusItem>,
    _menu: Retained<NSMenu>,
    _target: Retained<TrayTarget>,
}

thread_local! {
    static LIVE: RefCell<Option<Live>> = const { RefCell::new(None) };
}

fn build_tray(mtm: MainThreadMarker, on_help: Arc<dyn Fn(String) + Send + Sync>) {
    let this = mtm.alloc::<TrayTarget>().set_ivars(Ivars { on_help, open: Arc::new(AtomicBool::new(false)) });
    let target: Retained<TrayTarget> = unsafe { msg_send![super(this), init] };
    let bar = NSStatusBar::systemStatusBar();
    let item = bar.statusItemWithLength(-1.0);
    if let Some(button) = item.button(mtm) {
        button.setTitle(&NSString::from_str("Help"));
    }
    let menu = NSMenu::new(mtm);
    let entry = unsafe { NSMenuItem::initWithTitle_action_keyEquivalent(mtm.alloc::<NSMenuItem>(), &NSString::from_str("Get help from IT support..."), Some(sel!(help:)), &NSString::from_str("")) };
    unsafe { entry.setTarget(Some(&target)) };
    menu.addItem(&entry);
    item.setMenu(Some(&menu));
    LIVE.with(|l| *l.borrow_mut() = Some(Live { _item: item, _menu: menu, _target: target }));
}

// ---------------------------------------------------------------------------------------------------- Ui

#[derive(Default)]
pub struct MacUi;

impl Ui for MacUi {
    fn consent(&mut self, r: ConsentRequest, done: Box<dyn FnOnce(ConsentAnswer) + Send>) {
        let _ = std::thread::Builder::new().name("consent-dialog".into()).spawn(move || {
            let reply = dialog(dialogtext::consent_title(), &dialogtext::consent_lines(&r).join("\n"), &["Don't allow", "Allow"], false, r.timeout);
            done(match reply {
                Reply::Button { label, .. } if label == "Allow" => ConsentAnswer::Allowed,
                Reply::GaveUp => ConsentAnswer::TimedOut,
                _ => ConsentAnswer::Denied,
            });
        });
    }

    fn file(&mut self, r: FileRequest, done: Box<dyn FnOnce(ConsentAnswer) + Send>) {
        let _ = std::thread::Builder::new().name("file-dialog".into()).spawn(move || {
            let reply = dialog(dialogtext::file_title(), &dialogtext::file_lines(&r).join("\n"), &["Don't send", "Send"], false, r.timeout);
            done(match reply {
                Reply::Button { label, .. } if label == "Send" => ConsentAnswer::Allowed,
                Reply::GaveUp => ConsentAnswer::TimedOut,
                _ => ConsentAnswer::Denied,
            });
        });
    }

    fn sas(&mut self, r: SasRequest, done: Box<dyn FnOnce(SasAnswer) + Send>) {
        let _ = std::thread::Builder::new().name("sas-dialog".into()).spawn(move || {
            let reply = dialog(dialogtext::sas_title(), &dialogtext::sas_lines(&r).join("\n"), &["Cancel", "OK"], true, r.timeout);
            done(match reply {
                Reply::Button { label, text: Some(t) } if label == "OK" => SasAnswer::Typed(t.trim().to_string()),
                _ => SasAnswer::Cancelled,
            });
        });
    }

    fn tray(&mut self, on_help: Box<dyn Fn(String) + Send + Sync>) -> Result<(), String> {
        let cb: Arc<dyn Fn(String) + Send + Sync> = Arc::from(on_help);
        on_main(move |mtm| build_tray(mtm, cb));
        Ok(())
    }

    fn presence(&mut self) -> crate::presence::PresenceInfo {
        crate::mac::presence::read()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn replies_are_parsed() {
        assert_eq!(parse_reply("button=Allow|gaveup=false\n"), Reply::Button { label: "Allow".into(), text: None });
        assert_eq!(parse_reply("button=OK|gaveup=false|text=123456\n"), Reply::Button { label: "OK".into(), text: Some("123456".into()) });
        assert_eq!(parse_reply("button=Send|gaveup=false|text=a|b|text=c"), Reply::Button { label: "Send".into(), text: Some("a|b|text=c".into()) });
        assert_eq!(parse_reply("button=|gaveup=true"), Reply::GaveUp);
        assert_eq!(parse_reply("garbage"), Reply::Cancelled);
    }
}
