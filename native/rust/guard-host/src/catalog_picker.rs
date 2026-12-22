//! Execute the catalog script in a selected editor when the CLI cannot target its PID.

use std::{
    path::Path,
    sync::atomic::{AtomicBool, Ordering},
    thread,
    time::{Duration, Instant},
};

use aelocalizer_frida_language::LanguageTarget;
use windows_sys::Win32::{
    Foundation::{HWND, LPARAM},
    UI::{
        Input::KeyboardAndMouse::IsWindowEnabled,
        WindowsAndMessaging::{
            EnumChildWindows, EnumWindows, GW_OWNER, GetClassNameW, GetDlgCtrlID, GetDlgItem,
            GetMenu, GetMenuItemCount, GetMenuItemID, GetMenuState, GetMenuStringW, GetSubMenu,
            GetWindow, GetWindowTextW, GetWindowThreadProcessId, HMENU, IDCANCEL, IDOK, IsChild,
            IsWindowVisible, MF_BYPOSITION, MF_DISABLED, MF_GRAYED, PostMessageW, SMTO_ABORTIFHUNG,
            SMTO_ERRORONEXIT, SendMessageTimeoutW, WM_COMMAND, WM_GETTEXT, WM_INITMENUPOPUP,
            WM_NULL, WM_SETTEXT,
        },
    },
};

use crate::catalog_probe::{verify_target, wide};

pub(crate) fn selected_editor(target: &LanguageTarget) -> Result<HWND, String> {
    verify_target(target)?;
    aelocalizer_effect_owner::main_editor_window(target.pid)
        .map(|hwnd| hwnd as HWND)
        .map_err(|error| format!("adapter-catalog-requires-one-window-for-selected-ae:{error}"))
}

pub(crate) fn run_script(
    target: &LanguageTarget,
    editor: HWND,
    script: &Path,
    cancelled: &AtomicBool,
) -> Result<(), String> {
    verify_target(target)?;
    if !belongs_to(editor, target.pid) || !enabled(editor) {
        return Err("adapter-catalog-editor-busy".into());
    }
    send(editor, WM_NULL, 0, 0)?;
    let menu = unsafe { GetMenu(editor) };
    let file_position = menu_item(menu, &["file", "文件"])?;
    let file = init_submenu(editor, menu, file_position)?;
    let scripts_position = menu_item(file, &["scripts", "脚本"])?;
    let scripts = init_submenu(editor, file, scripts_position)?;
    let run = menu_item(scripts, &["run script file", "运行脚本文件"])?;
    let state = unsafe { GetMenuState(scripts, run as u32, MF_BYPOSITION) };
    let command = unsafe { GetMenuItemID(scripts, run) };
    if command == 0 || command == u32::MAX || state & (MF_DISABLED | MF_GRAYED) != 0 {
        return Err("adapter-catalog-run-script-menu-disabled".into());
    }
    let before = windows(target.pid, None)?;
    verify_target(target)?;
    if cancelled.load(Ordering::Acquire) {
        return Err("adapter-catalog-cancelled".into());
    }
    if !belongs_to(editor, target.pid) || !enabled(editor) {
        return Err("adapter-catalog-editor-busy".into());
    }
    post_command(editor, command as usize, 0)?;

    let deadline = Instant::now() + Duration::from_secs(8);
    let mut picker = None;
    let (picker, edit, open) = loop {
        verify_target(target)?;
        if picker.is_none() {
            let matching = windows(target.pid, None)?.into_iter().filter(|&hwnd| {
                !before.contains(&hwnd)
                    && unsafe { GetWindow(hwnd, GW_OWNER) } == editor
                    && enabled(hwnd)
                    && class(hwnd) == "#32770"
                    && label(&caption(hwnd)).is_some_and(|label| {
                        ["open", "打开", "run script file", "运行脚本文件"]
                            .contains(&label.as_str())
                    })
            });
            if let Some(hwnd) = unique(matching)
                && let Some(cancel) = picker_button(hwnd, target.pid, IDCANCEL, &["cancel", "取消"])
            {
                picker = Some(Picker {
                    hwnd,
                    editor,
                    pid: target.pid,
                    cancel,
                    submitted: false,
                });
            }
        }
        if let Some(owned) = &picker {
            if cancelled.load(Ordering::Acquire) {
                return Err("adapter-catalog-cancelled".into());
            }
            if let Some((edit, open)) = picker_controls(owned)? {
                break (picker.take().expect("owned picker"), edit, open);
            }
        }
        if Instant::now() >= deadline {
            return Err("adapter-catalog-native-picker-unavailable".into());
        }
        thread::sleep(Duration::from_millis(100));
    };

    submit_script(target, picker, edit, open, script, cancelled)
}

fn submit_script(
    target: &LanguageTarget,
    mut picker: Picker,
    edit: HWND,
    open: HWND,
    script: &Path,
    cancelled: &AtomicBool,
) -> Result<(), String> {
    if cancelled.load(Ordering::Acquire) {
        return Err("adapter-catalog-cancelled".into());
    }
    verify_target(target)?;
    if !picker.owns_control(edit) {
        return Err("adapter-catalog-picker-owner-changed".into());
    }
    let path = wide(script.as_os_str());
    if send(edit, WM_SETTEXT, 0, path.as_ptr() as LPARAM)? == 0 {
        return Err("adapter-catalog-native-filename-rejected".into());
    }
    let mut received = vec![0u16; path.len() + 1];
    let length = send(
        edit,
        WM_GETTEXT,
        received.len(),
        received.as_mut_ptr() as LPARAM,
    )?;
    if length + 1 != path.len() || received[..path.len()] != path {
        return Err("adapter-catalog-native-filename-mismatch".into());
    }
    if cancelled.load(Ordering::Acquire) {
        return Err("adapter-catalog-cancelled".into());
    }
    verify_target(target)?;
    if picker.owns_control(open) {
        post_command(picker.hwnd, IDOK as usize, open as LPARAM)?;
        picker.submitted = true;
        Ok(())
    } else {
        Err("adapter-catalog-picker-owner-changed".into())
    }
}

struct Picker {
    hwnd: HWND,
    editor: HWND,
    pid: u32,
    cancel: HWND,
    submitted: bool,
}

impl Picker {
    fn owns_control(&self, control: HWND) -> bool {
        belongs_to(self.hwnd, self.pid)
            && unsafe { GetWindow(self.hwnd, GW_OWNER) } == self.editor
            && belongs_to(control, self.pid)
            && unsafe { IsChild(self.hwnd, control) } != 0
    }
}

impl Drop for Picker {
    fn drop(&mut self) {
        if !self.submitted && self.owns_control(self.cancel) {
            let _ = post_command(self.hwnd, IDCANCEL as usize, self.cancel as LPARAM);
        }
    }
}

fn picker_controls(picker: &Picker) -> Result<Option<(HWND, HWND)>, String> {
    let edit = unique(
        windows(picker.pid, Some(picker.hwnd))?
            .into_iter()
            .filter(|&hwnd| {
                enabled(hwnd) && class(hwnd) == "Edit" && unsafe { GetDlgCtrlID(hwnd) } == 1148
            }),
    );
    Ok(edit.zip(picker_button(
        picker.hwnd,
        picker.pid,
        IDOK,
        &["open", "打开"],
    )))
}

fn picker_button(picker: HWND, pid: u32, id: i32, names: &[&str]) -> Option<HWND> {
    let hwnd = unsafe { GetDlgItem(picker, id) };
    (belongs_to(hwnd, pid)
        && enabled(hwnd)
        && class(hwnd) == "Button"
        && label(&caption(hwnd)).is_some_and(|label| names.contains(&label.as_str())))
    .then_some(hwnd)
}

fn menu_item(menu: HMENU, names: &[&str]) -> Result<i32, String> {
    let count = unsafe { GetMenuItemCount(menu) };
    if !(1..=1024).contains(&count) {
        return Err("adapter-catalog-native-menu-unavailable".into());
    }
    unique((0..count).filter(|&position| {
        let mut text = [0u16; 256];
        let length = unsafe {
            GetMenuStringW(
                menu,
                position as u32,
                text.as_mut_ptr(),
                text.len() as i32,
                MF_BYPOSITION,
            )
        } as usize;
        label(&String::from_utf16_lossy(&text[..length]))
            .is_some_and(|label| names.contains(&label.as_str()))
    }))
    .ok_or_else(|| format!("adapter-catalog-native-menu-item-unavailable:{}", names[0]))
}

fn label(s: &str) -> Option<String> {
    let mut s = s
        .split('\t')
        .next()?
        .trim()
        .trim_end_matches(['.', '…'])
        .trim();
    if let Some((name, key)) = s.rsplit_once('(')
        && matches!(key.trim_end_matches(')').trim_start_matches('&').as_bytes(), [key] if key.is_ascii_alphabetic())
        && s.ends_with(')')
    {
        s = name.trim_end();
    }
    Some(s.replace('&', "").to_ascii_lowercase())
}

fn init_submenu(editor: HWND, menu: HMENU, position: i32) -> Result<HMENU, String> {
    let state = unsafe { GetMenuState(menu, position as u32, MF_BYPOSITION) };
    let submenu = unsafe { GetSubMenu(menu, position) };
    if submenu.is_null() || state & (MF_DISABLED | MF_GRAYED) != 0 {
        return Err("adapter-catalog-native-submenu-unavailable".into());
    }
    send(
        editor,
        WM_INITMENUPOPUP,
        submenu as usize,
        position as LPARAM,
    )?;
    Ok(submenu)
}

fn windows(pid: u32, parent: Option<HWND>) -> Result<Vec<HWND>, String> {
    struct Collected {
        pid: u32,
        windows: Vec<HWND>,
    }
    unsafe extern "system" fn collect(hwnd: HWND, data: LPARAM) -> i32 {
        // Both enumeration APIs call back synchronously with this context.
        let found = unsafe { &mut *(data as *mut Collected) };
        if belongs_to(hwnd, found.pid) && unsafe { IsWindowVisible(hwnd) } != 0 {
            found.windows.push(hwnd);
        }
        1
    }
    let mut found = Collected {
        pid,
        windows: Vec::new(),
    };
    let data = (&mut found as *mut Collected) as LPARAM;
    let ok = unsafe {
        match parent {
            Some(parent) => EnumChildWindows(parent, Some(collect), data),
            None => EnumWindows(Some(collect), data),
        }
    };
    if parent.is_none() && ok == 0 {
        return Err("adapter-catalog-window-enumeration-failed".into());
    }
    Ok(found.windows)
}

fn unique<T>(mut values: impl Iterator<Item = T>) -> Option<T> {
    let first = values.next()?;
    values.next().is_none().then_some(first)
}

fn belongs_to(hwnd: HWND, expected: u32) -> bool {
    let mut pid = 0;
    unsafe { GetWindowThreadProcessId(hwnd, &mut pid) };
    pid == expected
}

fn enabled(hwnd: HWND) -> bool {
    unsafe { IsWindowEnabled(hwnd) != 0 }
}

fn class(hwnd: HWND) -> String {
    window_text(hwnd, GetClassNameW)
}

fn caption(hwnd: HWND) -> String {
    window_text(hwnd, GetWindowTextW)
}

fn window_text(
    hwnd: HWND,
    getter: unsafe extern "system" fn(HWND, *mut u16, i32) -> i32,
) -> String {
    let mut text = [0u16; 256];
    let length = unsafe { getter(hwnd, text.as_mut_ptr(), text.len() as i32) };
    String::from_utf16_lossy(&text[..length.max(0) as usize])
}

fn send(hwnd: HWND, message: u32, wparam: usize, lparam: LPARAM) -> Result<usize, String> {
    let mut response = 0;
    let sent = unsafe {
        SendMessageTimeoutW(
            hwnd,
            message,
            wparam,
            lparam,
            SMTO_ABORTIFHUNG | SMTO_ERRORONEXIT,
            750,
            &mut response,
        )
    };
    if sent == 0 {
        return Err(format!(
            "adapter-catalog-native-message:{message}:{}",
            std::io::Error::last_os_error()
        ));
    }
    Ok(response)
}

fn post_command(hwnd: HWND, command: usize, control: LPARAM) -> Result<(), String> {
    if unsafe { PostMessageW(hwnd, WM_COMMAND, command, control) } == 0 {
        return Err(format!(
            "adapter-catalog-native-command:{}",
            std::io::Error::last_os_error()
        ));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::label;

    #[test]
    fn native_labels_ignore_accelerators_and_ellipsis() {
        assert_eq!(
            label("Run Script &File…\tCtrl+L").as_deref(),
            Some("run script file")
        );
        assert_eq!(label("打开(&O)").as_deref(), Some("打开"));
        assert_eq!(label("运行脚本文件...").as_deref(), Some("运行脚本文件"));
    }
}
