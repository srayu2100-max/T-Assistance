//! The helper's own windows on Windows (design 5.4, D6, D10): the consent dialog, the security code entry and the
//! "Get help" tray. Each window runs on its own thread with its own message loop, so the desk loop is never blocked.
//! All words come from `dialogtext`. The helper is started inside the signed-in person's session (`runas-user`), so these
//! windows appear on their desktop, top-most, and are not captured by the banner rules (they are not the banner).

use super::wide;
use crate::dialogtext;
use crate::platform::*;
use std::cell::RefCell;
use std::ptr::{null, null_mut};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use windows_sys::Win32::Foundation::{HWND, LPARAM, LRESULT, POINT, WPARAM};
use windows_sys::Win32::Graphics::Gdi::{GetStockObject, COLOR_WINDOW, DEFAULT_GUI_FONT};
use windows_sys::Win32::System::LibraryLoader::GetModuleHandleW;
use windows_sys::Win32::UI::HiDpi::GetDpiForSystem;
use windows_sys::Win32::UI::Input::KeyboardAndMouse::SetFocus;
use windows_sys::Win32::UI::Shell::{Shell_NotifyIconW, NIF_ICON, NIF_MESSAGE, NIF_TIP, NIM_ADD, NIM_DELETE, NOTIFYICONDATAW};
use windows_sys::Win32::UI::WindowsAndMessaging::*;

/// What a form returns.
#[derive(Debug, Clone, PartialEq, Eq)]
enum Outcome {
    /// The button with this id.
    Button(isize),
    /// The edit box text, when the first button was pressed.
    Timeout,
    Closed,
}

struct FormSpec {
    title: String,
    lines: Vec<String>,
    /// (max chars, multiline, digits only)
    edit: Option<(usize, bool, bool)>,
    buttons: Vec<(isize, String)>,
    timeout: std::time::Duration,
}

struct FormState {
    outcome: Option<Outcome>,
    text: String,
    edit: HWND,
}

thread_local! {
    static FORM: RefCell<Option<FormState>> = const { RefCell::new(None) };
}

const FORM_CLASS: &str = "TAssistanceForm";
const TIMER: usize = 7;
const ID_EDIT: isize = 900;
/// `EM_SETLIMITTEXT` (winuser.h), which windows-sys keeps with the common controls.
const EM_SETLIMITTEXT_MSG: u32 = 0x00C5;

fn scale() -> f32 {
    unsafe { GetDpiForSystem() as f32 / 96.0 }
}
fn px(v: i32) -> i32 {
    (v as f32 * scale()).round() as i32
}

unsafe extern "system" fn form_proc(hwnd: HWND, msg: u32, wparam: WPARAM, lparam: LPARAM) -> LRESULT {
    match msg {
        WM_COMMAND => {
            let id = (wparam & 0xffff) as isize;
            if id != ID_EDIT {
                finish(hwnd, Outcome::Button(id));
            }
            0
        }
        WM_TIMER => {
            finish(hwnd, Outcome::Timeout);
            0
        }
        WM_CLOSE => {
            finish(hwnd, Outcome::Closed);
            0
        }
        WM_DESTROY => {
            PostQuitMessage(0);
            0
        }
        _ => DefWindowProcW(hwnd, msg, wparam, lparam),
    }
}

fn finish(hwnd: HWND, o: Outcome) {
    FORM.with(|f| {
        if let Some(st) = f.borrow_mut().as_mut() {
            if st.outcome.is_some() {
                return;
            }
            if st.edit != null_mut() {
                let mut buf = vec![0u16; 1100];
                let n = unsafe { GetWindowTextW(st.edit, buf.as_mut_ptr(), buf.len() as i32) };
                st.text = String::from_utf16_lossy(&buf[..n.max(0) as usize]);
            }
            st.outcome = Some(o);
        }
    });
    unsafe { DestroyWindow(hwnd) };
}

/// Shows the form and blocks this thread until it is answered, times out or is closed.
fn run_form(spec: FormSpec) -> (Outcome, String) {
    unsafe {
        let hinst = GetModuleHandleW(null());
        let class = wide(FORM_CLASS);
        let wc = WNDCLASSW { style: 0, lpfnWndProc: Some(form_proc), cbClsExtra: 0, cbWndExtra: 0, hInstance: hinst, hIcon: null_mut(), hCursor: LoadCursorW(null_mut(), IDC_ARROW), hbrBackground: (COLOR_WINDOW + 1) as _, lpszMenuName: null(), lpszClassName: class.as_ptr() };
        RegisterClassW(&wc); // already registered on a second use: fine
        let width = px(560);
        let (margin, line_h, gap, btn_h, btn_w) = (px(14), px(20), px(8), px(30), px(150));
        let font = GetStockObject(DEFAULT_GUI_FONT);
        let hwnd = CreateWindowExW(WS_EX_TOPMOST | WS_EX_DLGMODALFRAME, class.as_ptr(), wide(&spec.title).as_ptr(), WS_CAPTION | WS_SYSMENU | WS_POPUP, 0, 0, width, px(300), null_mut(), null_mut(), hinst, null());
        if hwnd.is_null() {
            return (Outcome::Closed, String::new());
        }
        let mut y = margin;
        // Text lines wrap: give each as many rows as its length needs.
        for l in &spec.lines {
            let rows = (l.chars().count() as i32 / 70) + 1;
            let h = CreateWindowExW(0, wide("STATIC").as_ptr(), wide(l).as_ptr(), WS_CHILD | WS_VISIBLE, margin, y, width - 2 * margin - px(16), line_h * rows, hwnd, null_mut(), hinst, null());
            SendMessageW(h, WM_SETFONT, font as WPARAM, 1);
            y += line_h * rows + px(2);
        }
        y += gap;
        let mut edit: HWND = null_mut();
        if let Some((limit, multi, digits)) = spec.edit {
            let mut style = WS_CHILD | WS_VISIBLE | WS_TABSTOP | WS_BORDER | ES_AUTOHSCROLL as u32;
            let mut h = px(26);
            if multi {
                style = WS_CHILD | WS_VISIBLE | WS_TABSTOP | WS_BORDER | WS_VSCROLL | ES_MULTILINE as u32 | ES_AUTOVSCROLL as u32 | ES_WANTRETURN as u32;
                h = px(120);
            }
            if digits {
                style |= ES_NUMBER as u32;
            }
            edit = CreateWindowExW(0, wide("EDIT").as_ptr(), wide("").as_ptr(), style, margin, y, width - 2 * margin - px(16), h, hwnd, ID_EDIT as _, hinst, null());
            SendMessageW(edit, WM_SETFONT, font as WPARAM, 1);
            SendMessageW(edit, EM_SETLIMITTEXT_MSG, limit, 0);
            y += h + gap;
        }
        let mut x = margin;
        for (id, label) in &spec.buttons {
            let b = CreateWindowExW(0, wide("BUTTON").as_ptr(), wide(label).as_ptr(), WS_CHILD | WS_VISIBLE | WS_TABSTOP | BS_PUSHBUTTON as u32, x, y, btn_w, btn_h, hwnd, *id as _, hinst, null());
            SendMessageW(b, WM_SETFONT, font as WPARAM, 1);
            x += btn_w + gap;
        }
        y += btn_h + margin;
        let mut r = windows_sys::Win32::Foundation::RECT { left: 0, top: 0, right: width, bottom: y };
        AdjustWindowRectEx(&mut r, WS_CAPTION | WS_SYSMENU | WS_POPUP, 0, WS_EX_TOPMOST | WS_EX_DLGMODALFRAME);
        let (w, h) = (r.right - r.left, r.bottom - r.top);
        let left = ((GetSystemMetrics(SM_CXSCREEN) - w) / 2).max(0);
        let top = ((GetSystemMetrics(SM_CYSCREEN) - h) / 3).max(0);
        SetWindowPos(hwnd, HWND_TOPMOST, left, top, w, h, SWP_SHOWWINDOW);
        FORM.with(|f| *f.borrow_mut() = Some(FormState { outcome: None, text: String::new(), edit }));
        SetTimer(hwnd, TIMER, spec.timeout.as_millis().min(u32::MAX as u128) as u32, None);
        SetForegroundWindow(hwnd);
        if !edit.is_null() {
            SetFocus(edit);
        }
        let mut msg: MSG = std::mem::zeroed();
        while GetMessageW(&mut msg, null_mut(), 0, 0) > 0 {
            if IsDialogMessageW(hwnd, &msg) == 0 {
                TranslateMessage(&msg);
                DispatchMessageW(&msg);
            }
        }
        KillTimer(hwnd, TIMER);
        let (o, t) = FORM.with(|f| f.borrow_mut().take().map(|s| (s.outcome.unwrap_or(Outcome::Closed), s.text)).unwrap_or((Outcome::Closed, String::new())));
        (o, t)
    }
}

const ID_OK: isize = 1;
const ID_NO: isize = 2;

// ------------------------------------------------------------------------------------------------ the tray

struct Tray {
    on_help: Arc<dyn Fn(String) + Send + Sync>,
    help_open: Arc<AtomicBool>,
}

thread_local! {
    static TRAY: RefCell<Option<Tray>> = const { RefCell::new(None) };
}

const WM_TRAY: u32 = WM_APP + 1;
const ID_HELP: usize = 5001;

fn open_help(on_help: Arc<dyn Fn(String) + Send + Sync>, open: Arc<AtomicBool>) {
    if open.swap(true, Ordering::SeqCst) {
        return;
    }
    std::thread::spawn(move || {
        let (o, text) = run_form(FormSpec {
            title: dialogtext::help_title().into(),
            lines: dialogtext::help_lines(),
            edit: Some((crate::desk::MAX_HELP_CHARS, true, false)),
            buttons: vec![(ID_OK, "Send".into()), (ID_NO, "Cancel".into())],
            timeout: std::time::Duration::from_secs(600),
        });
        open.store(false, Ordering::SeqCst);
        if o == Outcome::Button(ID_OK) && !text.trim().is_empty() {
            on_help(text);
        }
    });
}

unsafe extern "system" fn tray_proc(hwnd: HWND, msg: u32, wparam: WPARAM, lparam: LPARAM) -> LRESULT {
    match msg {
        WM_TRAY => {
            let ev = (lparam & 0xffff) as u32;
            if ev == WM_LBUTTONUP || ev == WM_RBUTTONUP {
                let menu = CreatePopupMenu();
                AppendMenuW(menu, MF_STRING, ID_HELP, wide("Get help from IT support...").as_ptr());
                let mut p = POINT { x: 0, y: 0 };
                GetCursorPos(&mut p);
                SetForegroundWindow(hwnd);
                let cmd = TrackPopupMenu(menu, TPM_RETURNCMD | TPM_RIGHTBUTTON, p.x, p.y, 0, hwnd, null());
                DestroyMenu(menu);
                if cmd as usize == ID_HELP {
                    TRAY.with(|t| {
                        if let Some(t) = t.borrow().as_ref() {
                            open_help(t.on_help.clone(), t.help_open.clone());
                        }
                    });
                }
            }
            0
        }
        WM_DESTROY => {
            PostQuitMessage(0);
            0
        }
        _ => DefWindowProcW(hwnd, msg, wparam, lparam),
    }
}

fn icon_data(hwnd: HWND) -> NOTIFYICONDATAW {
    let mut nid: NOTIFYICONDATAW = unsafe { std::mem::zeroed() };
    nid.cbSize = std::mem::size_of::<NOTIFYICONDATAW>() as u32;
    nid.hWnd = hwnd;
    nid.uID = 1;
    nid.uFlags = NIF_ICON | NIF_MESSAGE | NIF_TIP;
    nid.uCallbackMessage = WM_TRAY;
    nid.hIcon = unsafe { LoadIconW(null_mut(), IDI_INFORMATION) };
    for (i, c) in "T-Assistance: Get help".encode_utf16().enumerate().take(127) {
        nid.szTip[i] = c;
    }
    nid
}

fn tray_thread(on_help: Arc<dyn Fn(String) + Send + Sync>, ready: std::sync::mpsc::Sender<Result<(), String>>) {
    unsafe {
        let hinst = GetModuleHandleW(null());
        let class = wide("TAssistanceTray");
        let wc = WNDCLASSW { style: 0, lpfnWndProc: Some(tray_proc), cbClsExtra: 0, cbWndExtra: 0, hInstance: hinst, hIcon: null_mut(), hCursor: null_mut(), hbrBackground: null_mut(), lpszMenuName: null(), lpszClassName: class.as_ptr() };
        RegisterClassW(&wc);
        let hwnd = CreateWindowExW(0, class.as_ptr(), wide("T-Assistance tray").as_ptr(), 0, 0, 0, 0, 0, null_mut(), null_mut(), hinst, null());
        if hwnd.is_null() {
            let _ = ready.send(Err("the tray window could not be created".into()));
            return;
        }
        TRAY.with(|t| *t.borrow_mut() = Some(Tray { on_help, help_open: Arc::new(AtomicBool::new(false)) }));
        let nid = icon_data(hwnd);
        if Shell_NotifyIconW(NIM_ADD, &nid) == 0 {
            let _ = ready.send(Err("the tray icon could not be added".into()));
            return;
        }
        // Explorer restarted (it forgets its icons): add ours again.
        let created = RegisterWindowMessageW(wide("TaskbarCreated").as_ptr());
        let _ = ready.send(Ok(()));
        let mut msg: MSG = std::mem::zeroed();
        while GetMessageW(&mut msg, null_mut(), 0, 0) > 0 {
            if created != 0 && msg.message == created {
                Shell_NotifyIconW(NIM_ADD, &icon_data(hwnd));
            }
            TranslateMessage(&msg);
            DispatchMessageW(&msg);
        }
        Shell_NotifyIconW(NIM_DELETE, &nid);
    }
}

// ---------------------------------------------------------------------------------------------------- Ui

#[derive(Default)]
pub struct WinUi;

impl Ui for WinUi {
    fn consent(&mut self, r: ConsentRequest, done: Box<dyn FnOnce(ConsentAnswer) + Send>) {
        let spawned = std::thread::Builder::new().name("consent-dialog".into()).spawn(move || {
            let (o, _) = run_form(FormSpec {
                title: dialogtext::consent_title().into(),
                lines: dialogtext::consent_lines(&r),
                edit: None,
                buttons: vec![(ID_NO, "Don't allow".into()), (ID_OK, "Allow".into())],
                timeout: r.timeout,
            });
            done(match o {
                Outcome::Button(ID_OK) => ConsentAnswer::Allowed,
                Outcome::Timeout => ConsentAnswer::TimedOut,
                _ => ConsentAnswer::Denied,
            });
        });
        // If even the thread cannot start, the dialog cannot be shown, and the answer stays "no" (the closure is gone with the failed spawn).
        let _ = spawned;
    }

    fn file(&mut self, r: FileRequest, done: Box<dyn FnOnce(ConsentAnswer) + Send>) {
        let _ = std::thread::Builder::new().name("file-dialog".into()).spawn(move || {
            let (o, _) = run_form(FormSpec {
                title: dialogtext::file_title().into(),
                lines: dialogtext::file_lines(&r),
                edit: None,
                buttons: vec![(ID_NO, "Don't send".into()), (ID_OK, "Send".into())],
                timeout: r.timeout,
            });
            done(match o {
                Outcome::Button(ID_OK) => ConsentAnswer::Allowed,
                Outcome::Timeout => ConsentAnswer::TimedOut,
                _ => ConsentAnswer::Denied,
            });
        });
    }

    fn sas(&mut self, r: SasRequest, done: Box<dyn FnOnce(SasAnswer) + Send>) {
        let _ = std::thread::Builder::new().name("sas-dialog".into()).spawn(move || {
            let (o, text) = run_form(FormSpec {
                title: dialogtext::sas_title().into(),
                lines: dialogtext::sas_lines(&r),
                edit: Some((r.digits, false, true)),
                buttons: vec![(ID_OK, "OK".into()), (ID_NO, "Cancel".into())],
                timeout: r.timeout,
            });
            done(if o == Outcome::Button(ID_OK) { SasAnswer::Typed(text.trim().to_string()) } else { SasAnswer::Cancelled });
        });
    }

    fn tray(&mut self, on_help: Box<dyn Fn(String) + Send + Sync>) -> Result<(), String> {
        let (tx, rx) = std::sync::mpsc::channel();
        let cb: Arc<dyn Fn(String) + Send + Sync> = Arc::from(on_help);
        std::thread::Builder::new().name("tray".into()).spawn(move || tray_thread(cb, tx)).map_err(|e| e.to_string())?;
        rx.recv_timeout(std::time::Duration::from_secs(10)).map_err(|_| "the tray did not start".to_string())?
    }

    fn presence(&mut self) -> crate::presence::PresenceInfo {
        crate::win::presence::read()
    }
}
