use std::{
    cell::Cell,
    io,
    mem::size_of,
    path::PathBuf,
    ptr::{null, null_mut},
};

use raw_window_handle::{HasWindowHandle, RawWindowHandle};
use windows_sys::Win32::{
    Foundation::{HWND, LPARAM, LRESULT, POINT, WPARAM},
    Graphics::Gdi::{GetMonitorInfoW, MONITOR_DEFAULTTONEAREST, MONITORINFO, MonitorFromPoint},
    System::LibraryLoader::GetModuleHandleW,
    UI::{
        Accessibility::{HWINEVENTHOOK, SetWinEventHook, UnhookWinEvent},
        Controls::Dialogs::*,
        Input::KeyboardAndMouse::*,
        Shell::*,
        WindowsAndMessaging::*,
    },
};

const TRAY_MESSAGE: u32 = WM_APP + 1;
const FOREGROUND_MESSAGE: u32 = WM_APP + 2;
const HOTKEY_ID: i32 = 0x4145;
const RESTORE_SUBCLASS: usize = 0x41454c4f;
const TRAY_TITLE: &str = "AeLocalizer · 映";

thread_local! {
    static FOREGROUND_TARGET: Cell<HWND> = const { Cell::new(null_mut()) };
}

#[derive(Clone, Copy)]
pub(crate) enum Event {
    Open,
    Exit,
    Picker,
    Foreground,
    TaskbarCreated,
}

struct Handler {
    send: Box<dyn Fn(Event)>,
    restore: u32,
    taskbar_created: u32,
}

pub(crate) struct Desktop {
    hwnd: HWND,
    hook: HWINEVENTHOOK,
    tray: bool,
    tray_tip: &'static str,
    registered: Option<(u32, u32)>,
    main_window: HWND,
    handler: Box<Handler>,
}

impl Desktop {
    pub(crate) fn new(send: impl Fn(Event) + 'static) -> io::Result<Self> {
        let class = wide("AeLocalizer.NativeEvents");
        let title = wide("AeLocalizer Native Events");
        let mut handler = Box::new(Handler {
            send: Box::new(send),
            restore: aelocalizer_platform::startup::restore_message(),
            taskbar_created: unsafe { RegisterWindowMessageW(wide("TaskbarCreated").as_ptr()) },
        });
        // The private top-level window receives tray and session messages without showing the UI.
        let hwnd = unsafe {
            let instance = GetModuleHandleW(null());
            RegisterClassW(&WNDCLASSW {
                lpfnWndProc: Some(window_proc),
                hInstance: instance,
                lpszClassName: class.as_ptr(),
                ..Default::default()
            });
            CreateWindowExW(
                WS_EX_TOOLWINDOW,
                class.as_ptr(),
                title.as_ptr(),
                WS_POPUP,
                0,
                0,
                0,
                0,
                null_mut(),
                null_mut(),
                instance,
                (&mut *handler as *mut Handler).cast(),
            )
        };
        if hwnd.is_null() {
            return Err(io::Error::last_os_error());
        }
        FOREGROUND_TARGET.with(|target| target.set(hwnd));
        let hook = unsafe {
            SetWinEventHook(
                EVENT_SYSTEM_FOREGROUND,
                EVENT_SYSTEM_FOREGROUND,
                null_mut(),
                Some(foreground_changed),
                0,
                0,
                WINEVENT_OUTOFCONTEXT,
            )
        };
        Ok(Self {
            hwnd,
            hook,
            tray: false,
            tray_tip: TRAY_TITLE,
            registered: None,
            main_window: null_mut(),
            handler,
        })
    }

    pub(crate) fn hwnd(&self) -> isize {
        self.hwnd as isize
    }

    pub(crate) fn attach_workbench(&mut self, window: &slint::Window) -> Option<isize> {
        let native = native_window(window);
        if native.is_null() {
            return None;
        }
        if native != self.main_window {
            unsafe {
                if SetWindowSubclass(
                    native,
                    Some(restore_subclass),
                    RESTORE_SUBCLASS,
                    self.hwnd as usize,
                ) == 0
                {
                    return None;
                }
                if !self.main_window.is_null() {
                    RemoveWindowSubclass(
                        self.main_window,
                        Some(restore_subclass),
                        RESTORE_SUBCLASS,
                    );
                }
            }
            self.main_window = native;
        }
        Some(native as isize)
    }

    pub(crate) fn show_tray(&mut self) -> bool {
        if !self.tray {
            self.tray =
                unsafe { Shell_NotifyIconW(NIM_ADD, &tray_data(self.hwnd, self.tray_tip)) != 0 };
        }
        self.tray
    }

    pub(crate) fn hide_tray(&mut self) {
        if self.tray {
            unsafe {
                Shell_NotifyIconW(NIM_DELETE, &tray_data(self.hwnd, self.tray_tip));
            }
            self.tray = false;
        }
    }

    pub(crate) fn restore_tray(&mut self) {
        if self.tray {
            self.tray = false;
            self.show_tray();
        }
    }

    pub(crate) fn set_tray_tip(&mut self, tip: &'static str) {
        if tip == self.tray_tip {
            return;
        }
        self.tray_tip = tip;
        if self.tray {
            unsafe { Shell_NotifyIconW(NIM_MODIFY, &tray_data(self.hwnd, tip)) };
        }
    }

    pub(crate) fn reset_tray_tip(&mut self) {
        self.set_tray_tip(TRAY_TITLE);
    }

    pub(crate) fn sync_hotkey(&mut self, setting: &str) -> bool {
        let in_ae =
            aelocalizer_platform::hosts::foreground().is_some_and(|host| host.editor_visible);
        let wanted = if in_ae { parse_hotkey(setting) } else { None };
        if wanted == self.registered {
            return true;
        }
        if self.registered.take().is_some() {
            unsafe {
                UnregisterHotKey(self.hwnd, HOTKEY_ID);
            }
        }
        if let Some((modifiers, key)) = wanted {
            if unsafe { RegisterHotKey(self.hwnd, HOTKEY_ID, modifiers | MOD_NOREPEAT, key) } == 0 {
                return false;
            }
            self.registered = wanted;
        }
        true
    }
}

impl Drop for Desktop {
    fn drop(&mut self) {
        self.hide_tray();
        FOREGROUND_TARGET.with(|target| target.set(null_mut()));
        // Destroy the HWND before releasing the window procedure's handler.
        unsafe {
            if self.registered.is_some() {
                UnregisterHotKey(self.hwnd, HOTKEY_ID);
            }
            if !self.hook.is_null() {
                UnhookWinEvent(self.hook);
            }
            if !self.main_window.is_null() {
                RemoveWindowSubclass(self.main_window, Some(restore_subclass), RESTORE_SUBCLASS);
            }
            DestroyWindow(self.hwnd);
        }
        let _ = &self.handler;
    }
}

unsafe extern "system" fn restore_subclass(
    hwnd: HWND,
    message: u32,
    wparam: WPARAM,
    lparam: LPARAM,
    _id: usize,
    proxy: usize,
) -> LRESULT {
    let restore = aelocalizer_platform::startup::restore_message();
    if message == restore && restore != 0 {
        unsafe {
            PostMessageW(proxy as HWND, restore, 0, 0);
        }
        return 0;
    }
    unsafe { DefSubclassProc(hwnd, message, wparam, lparam) }
}

pub(crate) fn focus_window(window: &slint::Window) {
    let native = native_window(window);
    if !native.is_null() {
        unsafe {
            SetForegroundWindow(native);
        }
    }
}

pub(crate) fn position_near_cursor(window: &slint::Window, width: i32, height: i32) {
    let mut cursor = POINT::default();
    if unsafe { GetCursorPos(&mut cursor) } == 0 {
        return;
    }
    let monitor = unsafe { MonitorFromPoint(cursor, MONITOR_DEFAULTTONEAREST) };
    let mut info = MONITORINFO {
        cbSize: size_of::<MONITORINFO>() as u32,
        ..Default::default()
    };
    if unsafe { GetMonitorInfoW(monitor, &mut info) } == 0 {
        return;
    }
    let work = info.rcWork;
    let scale = window.scale_factor();
    let dx = (width as f32 * scale).round() as i32;
    let dy = (height as f32 * scale).round() as i32;
    let x = cursor.x.clamp(work.left, (work.right - dx).max(work.left));
    let y = (cursor.y + 14).clamp(work.top, (work.bottom - dy).max(work.top));
    window.set_position(slint::PhysicalPosition::new(x, y));
}

pub(crate) fn choose_file(
    window: &slint::Window,
    save: bool,
    title: &str,
    filter: &str,
) -> Option<PathBuf> {
    let mut output = vec![0; 32768];
    let title = wide(title);
    let extension = filter
        .split('|')
        .nth(1)
        .and_then(|pattern| pattern.strip_prefix("*."))
        .filter(|suffix| {
            !suffix.is_empty() && suffix.bytes().all(|byte| byte.is_ascii_alphanumeric())
        })
        .map(wide);
    let filter = wide(if filter.is_empty() {
        "所有文件\0*.*\0".to_owned()
    } else {
        filter.replace('|', "\0") + "\0"
    });
    let mut dialog = OPENFILENAMEW {
        lStructSize: size_of::<OPENFILENAMEW>() as u32,
        hwndOwner: native_window(window),
        lpstrFilter: filter.as_ptr(),
        lpstrFile: output.as_mut_ptr(),
        nMaxFile: output.len() as u32,
        lpstrTitle: title.as_ptr(),
        lpstrDefExt: extension.as_ref().map_or(null(), |value| value.as_ptr()),
        Flags: OFN_EXPLORER
            | OFN_PATHMUSTEXIST
            | OFN_NOCHANGEDIR
            | if save {
                OFN_OVERWRITEPROMPT
            } else {
                OFN_FILEMUSTEXIST
            },
        ..Default::default()
    };
    // The common dialog owns the modal loop and borrows the buffers until it returns.
    let chosen = unsafe {
        if save {
            GetSaveFileNameW(&mut dialog)
        } else {
            GetOpenFileNameW(&mut dialog)
        }
    };
    (chosen != 0).then(|| {
        use std::os::windows::ffi::OsStringExt;
        let length = output
            .iter()
            .position(|&ch| ch == 0)
            .unwrap_or(output.len());
        PathBuf::from(std::ffi::OsString::from_wide(&output[..length]))
    })
}

pub(crate) fn choose_directory(window: &slint::Window, title: &str) -> Option<PathBuf> {
    use std::{ffi::OsString, os::windows::ffi::OsStringExt};
    use windows::{
        Win32::{
            Foundation::HWND,
            System::Com::{
                CLSCTX_INPROC_SERVER, COINIT_APARTMENTTHREADED, CoCreateInstance, CoInitializeEx,
                CoTaskMemFree, CoUninitialize,
            },
            UI::Shell::{
                FOS_FORCEFILESYSTEM, FOS_PICKFOLDERS, FileOpenDialog, IFileDialog,
                SIGDN_FILESYSPATH,
            },
        },
        core::PCWSTR,
    };

    let parent = HWND(native_window(window));
    let title = wide(title);
    // The dialog runs on the UI thread and must release its shell item before COM is uninitialized.
    unsafe {
        CoInitializeEx(None, COINIT_APARTMENTTHREADED).ok().ok()?;
        let selected = (|| {
            let dialog: IFileDialog =
                CoCreateInstance(&FileOpenDialog, None, CLSCTX_INPROC_SERVER).ok()?;
            let options = dialog.GetOptions().ok()? | FOS_PICKFOLDERS | FOS_FORCEFILESYSTEM;
            dialog.SetOptions(options).ok()?;
            dialog.SetTitle(PCWSTR(title.as_ptr())).ok()?;
            dialog.Show(Some(parent)).ok()?;
            let path = dialog
                .GetResult()
                .ok()?
                .GetDisplayName(SIGDN_FILESYSPATH)
                .ok()?;
            let result = PathBuf::from(OsString::from_wide(path.as_wide()));
            CoTaskMemFree(Some(path.0.cast()));
            Some(result)
        })();
        CoUninitialize();
        selected
    }
}

fn native_window(window: &slint::Window) -> HWND {
    let handle = window.window_handle();
    let Ok(handle) = handle.window_handle() else {
        return null_mut();
    };
    match handle.as_raw() {
        RawWindowHandle::Win32(handle) => handle.hwnd.get() as HWND,
        _ => null_mut(),
    }
}

pub(crate) fn parse_hotkey(setting: &str) -> Option<(u32, u32)> {
    let mut parts = setting.rsplit('+');
    let key = parts.next()?.trim().to_ascii_uppercase();
    let mut flags = 0;
    for modifier in parts {
        let modifier = match modifier.trim().to_ascii_lowercase().as_str() {
            "ctrl" => MOD_CONTROL,
            "alt" => MOD_ALT,
            "shift" => MOD_SHIFT,
            "win" | "meta" => MOD_WIN,
            _ => return None,
        };
        if flags & modifier != 0 {
            return None;
        }
        flags |= modifier;
    }
    let vk = match key.as_str() {
        "SPACE" => VK_SPACE,
        "TAB" => VK_TAB,
        "ENTER" | "RETURN" => VK_RETURN,
        "BACKSPACE" => VK_BACK,
        "INS" | "INSERT" => VK_INSERT,
        "DEL" | "DELETE" => VK_DELETE,
        "HOME" => VK_HOME,
        "END" => VK_END,
        "PGUP" | "PAGEUP" => VK_PRIOR,
        "PGDOWN" | "PAGEDOWN" => VK_NEXT,
        "LEFT" => VK_LEFT,
        "UP" => VK_UP,
        "RIGHT" => VK_RIGHT,
        "DOWN" => VK_DOWN,
        letter if letter.len() == 1 && letter.as_bytes()[0].is_ascii_alphanumeric() => {
            u16::from(letter.as_bytes()[0])
        }
        function => {
            let number = function.strip_prefix('F')?.parse::<u16>().ok()?;
            if !(1..=24).contains(&number) {
                return None;
            }
            VK_F1 + number - 1
        }
    };
    Some((flags, u32::from(vk)))
}

#[cfg(test)]
#[test]
fn reads_qml_and_qt_portable_hotkeys() {
    assert_eq!(
        parse_hotkey("Ctrl+Alt+Space"),
        Some((MOD_CONTROL | MOD_ALT, u32::from(VK_SPACE)))
    );
    assert_eq!(
        parse_hotkey("Meta+Shift+PgDown"),
        Some((MOD_WIN | MOD_SHIFT, u32::from(VK_NEXT)))
    );
    assert_eq!(parse_hotkey("Win+F12"), Some((MOD_WIN, u32::from(VK_F12))));
    assert_eq!(parse_hotkey("F24"), Some((0, u32::from(VK_F24))));
    assert_eq!(parse_hotkey("Ctrl+Ctrl+Space"), None);
    assert_eq!(parse_hotkey("Ctrl+"), None);
}

fn wide(text: impl AsRef<str>) -> Vec<u16> {
    text.as_ref().encode_utf16().chain(Some(0)).collect()
}

fn tray_data(hwnd: HWND, tooltip: &str) -> NOTIFYICONDATAW {
    let mut data = NOTIFYICONDATAW {
        cbSize: size_of::<NOTIFYICONDATAW>() as u32,
        hWnd: hwnd,
        uID: 1,
        uFlags: NIF_ICON | NIF_MESSAGE | NIF_TIP,
        uCallbackMessage: TRAY_MESSAGE,
        hIcon: unsafe { LoadIconW(null_mut(), IDI_APPLICATION) },
        ..Default::default()
    };
    let tip = wide(tooltip);
    data.szTip[..tip.len()].copy_from_slice(&tip);
    data
}

unsafe extern "system" fn foreground_changed(
    _hook: HWINEVENTHOOK,
    _event: u32,
    _hwnd: HWND,
    _object: i32,
    _child: i32,
    _thread: u32,
    _at: u32,
) {
    FOREGROUND_TARGET.with(|target| {
        let hwnd = target.get();
        if !hwnd.is_null() {
            unsafe {
                PostMessageW(hwnd, FOREGROUND_MESSAGE, 0, 0);
            }
        }
    });
}

unsafe extern "system" fn window_proc(
    hwnd: HWND,
    message: u32,
    wparam: WPARAM,
    lparam: LPARAM,
) -> LRESULT {
    if message == WM_NCCREATE {
        let creation = unsafe { &*(lparam as *const CREATESTRUCTW) };
        unsafe {
            SetWindowLongPtrW(hwnd, GWLP_USERDATA, creation.lpCreateParams as isize);
        }
    }
    let handler = unsafe { GetWindowLongPtrW(hwnd, GWLP_USERDATA) as *const Handler };
    if let Some(handler) = unsafe { handler.as_ref() } {
        let event = match message {
            message if message == handler.restore && message != 0 => Some(Event::Open),
            message if message == handler.taskbar_created && message != 0 => {
                Some(Event::TaskbarCreated)
            }
            WM_HOTKEY if wparam == HOTKEY_ID as WPARAM => Some(Event::Picker),
            FOREGROUND_MESSAGE => Some(Event::Foreground),
            TRAY_MESSAGE if lparam as u32 == WM_LBUTTONUP || lparam as u32 == WM_LBUTTONDBLCLK => {
                Some(Event::Open)
            }
            TRAY_MESSAGE if lparam as u32 == WM_RBUTTONUP => context_menu(hwnd),
            _ => None,
        };
        if let Some(event) = event {
            (handler.send)(event);
            return 0;
        }
    }
    unsafe { DefWindowProcW(hwnd, message, wparam, lparam) }
}

fn context_menu(hwnd: HWND) -> Option<Event> {
    unsafe {
        let menu = CreatePopupMenu();
        if menu.is_null() {
            return None;
        }
        AppendMenuW(menu, MF_STRING, 1, wide("打开 AeLocalizer").as_ptr());
        AppendMenuW(menu, MF_STRING, 2, wide("退出 AeLocalizer").as_ptr());
        let mut point = POINT::default();
        GetCursorPos(&mut point);
        SetForegroundWindow(hwnd);
        let choice = TrackPopupMenu(
            menu,
            TPM_RETURNCMD | TPM_RIGHTBUTTON,
            point.x,
            point.y,
            0,
            hwnd,
            null(),
        );
        DestroyMenu(menu);
        PostMessageW(hwnd, WM_NULL, 0, 0);
        match choice {
            1 => Some(Event::Open),
            2 => Some(Event::Exit),
            _ => None,
        }
    }
}
