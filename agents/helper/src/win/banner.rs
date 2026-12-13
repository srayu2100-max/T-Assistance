//! The employee-visible banner (design D10): a small top-most window that says who is connected and what they can
//! do right now, with one-click buttons. It never takes the keyboard focus, is excluded from screen capture, and
//! any way of making it disappear other than `hide()` is reported as `Closed`, which stops capture (checklist 29).

use super::wide;
use crate::platform::*;
use std::cell::RefCell;
use std::ptr::{null, null_mut};
use std::sync::mpsc::{self, Receiver, Sender};
use windows_sys::Win32::Foundation::{HWND, LPARAM, LRESULT, WPARAM};
use windows_sys::Win32::Graphics::Gdi::{GetStockObject, COLOR_WINDOW, DEFAULT_GUI_FONT};
use windows_sys::Win32::System::LibraryLoader::GetModuleHandleW;
use windows_sys::Win32::UI::HiDpi::GetDpiForSystem;
use windows_sys::Win32::UI::WindowsAndMessaging::*;

enum Cmd {
    Update(u32, Vec<String>, Vec<ButtonSpec>),
    Hide,
}

pub struct WindowBanner {
    events: Sender<BannerEvent>,
    cmds: Option<Sender<Cmd>>,
}

impl WindowBanner {
    pub fn new(events: Sender<BannerEvent>) -> Self {
        WindowBanner { events, cmds: None }
    }
}

impl Banner for WindowBanner {
    fn show(&mut self, seq: u32, lines: &[String], buttons: &[ButtonSpec]) -> Result<(), String> {
        let cmd = Cmd::Update(seq, lines.to_vec(), buttons.to_vec());
        if let Some(tx) = &self.cmds {
            if tx.send(cmd).is_ok() {
                return Ok(());
            }
        }
        // First call, or the window thread has ended: start a new one.
        let (tx, rx) = mpsc::channel();
        tx.send(Cmd::Update(seq, lines.to_vec(), buttons.to_vec())).map_err(|_| "banner channel".to_string())?;
        let events = self.events.clone();
        std::thread::Builder::new().name("banner-window".into()).spawn(move || window_thread(rx, events)).map_err(|e| e.to_string())?;
        self.cmds = Some(tx);
        Ok(())
    }

    fn hide(&mut self) {
        if let Some(tx) = self.cmds.take() {
            let _ = tx.send(Cmd::Hide);
        }
    }
}

struct State {
    events: Sender<BannerEvent>,
    cmds: Receiver<Cmd>,
    children: Vec<HWND>,
    buttons: Vec<(isize, String)>,
    hide_requested: bool,
}

thread_local! {
    static STATE: RefCell<Option<State>> = const { RefCell::new(None) };
}

const CLASS: &str = "TAssistanceBanner";
const TIMER_ID: usize = 1;

fn scale() -> f32 {
    unsafe { GetDpiForSystem() as f32 / 96.0 }
}
fn px(v: i32) -> i32 {
    (v as f32 * scale()).round() as i32
}

unsafe extern "system" fn wnd_proc(hwnd: HWND, msg: u32, wparam: WPARAM, lparam: LPARAM) -> LRESULT {
    match msg {
        WM_COMMAND => {
            let id = (wparam & 0xffff) as isize;
            STATE.with(|s| {
                if let Some(st) = s.borrow().as_ref() {
                    if let Some((_, name)) = st.buttons.iter().find(|(i, _)| *i == id) {
                        let _ = st.events.send(BannerEvent::Button(name.clone()));
                    }
                }
            });
            0
        }
        WM_TIMER => {
            tick(hwnd);
            0
        }
        WM_DESTROY => {
            STATE.with(|s| {
                if let Some(st) = s.borrow().as_ref() {
                    if !st.hide_requested {
                        // Closed by anything but us (Alt+F4, a tool that kills windows): capture must stop.
                        let _ = st.events.send(BannerEvent::Closed);
                    }
                }
            });
            PostQuitMessage(0);
            0
        }
        _ => DefWindowProcW(hwnd, msg, wparam, lparam),
    }
}

fn tick(hwnd: HWND) {
    // Take the commands out first: building controls borrows the state again.
    let mut cmds = Vec::new();
    let mut gone = false;
    STATE.with(|s| {
        if let Some(st) = s.borrow().as_ref() {
            while let Ok(c) = st.cmds.try_recv() {
                cmds.push(c);
            }
            gone = false;
        }
    });
    for c in cmds {
        match c {
            Cmd::Hide => {
                STATE.with(|s| {
                    if let Some(st) = s.borrow_mut().as_mut() {
                        st.hide_requested = true;
                    }
                });
                unsafe { DestroyWindow(hwnd) };
                return;
            }
            Cmd::Update(seq, lines, buttons) => build(hwnd, seq, &lines, &buttons),
        }
    }
    unsafe {
        if IsWindowVisible(hwnd) == 0 || IsIconic(hwnd) != 0 {
            gone = true;
        }
        if gone {
            DestroyWindow(hwnd); // WM_DESTROY reports Closed
            return;
        }
        // Stay above everything that is also top-most.
        SetWindowPos(hwnd, HWND_TOPMOST, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE);
    }
}

fn build(hwnd: HWND, seq: u32, lines: &[String], buttons: &[ButtonSpec]) {
    unsafe {
        STATE.with(|s| {
            let mut guard = s.borrow_mut();
            let Some(st) = guard.as_mut() else { return };
            for c in st.children.drain(..) {
                DestroyWindow(c);
            }
            st.buttons.clear();
            let font = GetStockObject(DEFAULT_GUI_FONT);
            let hinst = GetModuleHandleW(null());
            let (margin, line_h, btn_h, btn_w, gap) = (px(12), px(22), px(30), px(150), px(8));
            let width = px(620);
            let mut y = margin;
            for l in lines {
                let h = CreateWindowExW(0, wide("STATIC").as_ptr(), wide(l).as_ptr(), WS_CHILD | WS_VISIBLE, margin, y, width - 2 * margin, line_h, hwnd, null_mut(), hinst, null());
                SendMessageW(h, WM_SETFONT, font as WPARAM, 1);
                st.children.push(h);
                y += line_h;
            }
            y += gap;
            let mut x = margin;
            for (i, b) in buttons.iter().enumerate() {
                let id = 1000 + i as isize;
                let h = CreateWindowExW(
                    0,
                    wide("BUTTON").as_ptr(),
                    wide(&b.label).as_ptr(),
                    WS_CHILD | WS_VISIBLE | BS_PUSHBUTTON as u32,
                    x,
                    y,
                    btn_w,
                    btn_h,
                    hwnd,
                    id as _,
                    hinst,
                    null(),
                );
                SendMessageW(h, WM_SETFONT, font as WPARAM, 1);
                st.children.push(h);
                st.buttons.push((id, b.name.clone()));
                x += btn_w + gap;
            }
            if !buttons.is_empty() {
                y += btn_h;
            }
            let height = y + margin + px(2);
            let left = (GetSystemMetrics(SM_CXSCREEN) - width) / 2;
            SetWindowPos(hwnd, HWND_TOPMOST, left.max(0), px(8), width, height, SWP_NOACTIVATE);
            ShowWindow(hwnd, SW_SHOWNOACTIVATE);
            if IsWindowVisible(hwnd) != 0 {
                let _ = st.events.send(BannerEvent::Shown(seq));
            }
        });
    }
}

fn window_thread(cmds: Receiver<Cmd>, events: Sender<BannerEvent>) {
    unsafe {
        let hinst = GetModuleHandleW(null());
        let class = wide(CLASS);
        let mut wc: WNDCLASSEXW = std::mem::zeroed();
        wc.cbSize = std::mem::size_of::<WNDCLASSEXW>() as u32;
        wc.lpfnWndProc = Some(wnd_proc);
        wc.hInstance = hinst;
        wc.lpszClassName = class.as_ptr();
        wc.hbrBackground = (COLOR_WINDOW + 1) as _;
        wc.hCursor = LoadCursorW(null_mut(), IDC_ARROW);
        RegisterClassExW(&wc); // fails harmlessly when the class exists from an earlier banner thread
        let hwnd = CreateWindowExW(
            WS_EX_TOPMOST | WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE,
            class.as_ptr(),
            wide("T-Assistance").as_ptr(),
            WS_POPUP | WS_BORDER,
            0,
            0,
            px(620),
            px(80),
            null_mut(),
            null_mut(),
            hinst,
            null(),
        );
        if hwnd.is_null() {
            let _ = events.send(BannerEvent::Closed);
            return;
        }
        // Keep the banner out of screen captures, so it does not cover what the technician needs to see.
        SetWindowDisplayAffinity(hwnd, WDA_EXCLUDEFROMCAPTURE);
        STATE.with(|s| *s.borrow_mut() = Some(State { events, cmds, children: Vec::new(), buttons: Vec::new(), hide_requested: false }));
        SetTimer(hwnd, TIMER_ID, 100, None);
        // The first Update is already queued: apply it now rather than after the first tick.
        tick(hwnd);
        let mut msg: MSG = std::mem::zeroed();
        while GetMessageW(&mut msg, null_mut(), 0, 0) > 0 {
            TranslateMessage(&msg);
            DispatchMessageW(&msg);
        }
        STATE.with(|s| *s.borrow_mut() = None);
    }
}
