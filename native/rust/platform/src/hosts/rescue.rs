//! Rescue actions scoped to one previously verified After Effects process.
use std::io;

use super::AeHost;

#[derive(Default)]
pub struct Dismissed {
    pub processed: usize,
    pub manual: usize,
}

#[cfg(windows)]
pub use windows::{dismiss, end};

#[cfg(not(windows))]
pub fn dismiss(_: &AeHost) -> io::Result<Dismissed> {
    Err(io::Error::new(io::ErrorKind::Unsupported, "Windows required"))
}

#[cfg(not(windows))]
pub fn end(_: &AeHost) -> io::Result<()> {
    Err(io::Error::new(io::ErrorKind::Unsupported, "Windows required"))
}

#[cfg(windows)]
mod windows {
    use std::{os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle}, time::{Duration, Instant}};
    use windows_sys::Win32::UI::Input::KeyboardAndMouse::IsWindowEnabled;
    use windows_sys::Win32::{
        Foundation::{HWND, LPARAM, WAIT_OBJECT_0, WAIT_TIMEOUT},
        System::RemoteDesktop::ProcessIdToSessionId,
        System::Threading::{
            OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION, PROCESS_SYNCHRONIZE,
            PROCESS_TERMINATE, TerminateProcess, WaitForSingleObject,
        },
        UI::WindowsAndMessaging::{
            EnumChildWindows, EnumWindows, GW_OWNER, GetClassNameW, GetDlgCtrlID, GetWindow,
            GetWindowTextW, IsWindowVisible, PostMessageW, WM_COMMAND,
        },
    };

    use super::{AeHost, Dismissed, io};
    use crate::hosts::windows_editor::{editor_windows, open_process, window_pid};

    fn matches_creation(handle: &OwnedHandle, target: &AeHost) -> io::Result<()> {
        if crate::hosts::windows::creation_time(handle)? != target.creation_time {
            return Err(io::Error::new(io::ErrorKind::NotFound, "AE 实例已更换"));
        }
        Ok(())
    }

    fn verified(target: &AeHost) -> io::Result<OwnedHandle> {
        let (mut current_session, mut target_session) = (0, 0);
        if unsafe {
            ProcessIdToSessionId(std::process::id(), &mut current_session) == 0
                || ProcessIdToSessionId(target.pid, &mut target_session) == 0
        } {
            return Err(io::Error::last_os_error());
        }
        if current_session != target_session {
            return Err(io::Error::new(io::ErrorKind::PermissionDenied, "AE 位于另一 Windows 会话"));
        }
        let (handle, image) = open_process(target.pid)
            .ok_or_else(|| io::Error::new(io::ErrorKind::NotFound, "AE 实例已退出"))?;
        matches_creation(&handle, target)?;
        if image != target.image {
            return Err(io::Error::new(io::ErrorKind::NotFound, "AE 程序路径已变更"));
        }
        Ok(handle)
    }

    pub fn end(target: &AeHost) -> io::Result<()> {
        let _verified = verified(target)?;
        let raw = unsafe {
            OpenProcess(
                PROCESS_TERMINATE | PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_SYNCHRONIZE,
                0,
                target.pid,
            )
        };
        if raw.is_null() {
            return Err(io::Error::last_os_error());
        }
        let handle = unsafe { OwnedHandle::from_raw_handle(raw) };
        matches_creation(&handle, target)?;
        if unsafe { WaitForSingleObject(handle.as_raw_handle(), 0) } == WAIT_OBJECT_0 {
            return Ok(());
        }
        if unsafe { TerminateProcess(handle.as_raw_handle(), 1) } == 0 {
            return Err(io::Error::last_os_error());
        }
        match unsafe { WaitForSingleObject(handle.as_raw_handle(), 5000) } {
            WAIT_OBJECT_0 => Ok(()),
            WAIT_TIMEOUT => Err(io::Error::new(io::ErrorKind::TimedOut, "未确认 AE 退出")),
            _ => Err(io::Error::last_os_error()),
        }
    }

    fn text(window: HWND, class: bool) -> String {
        let mut buffer = [0u16; 512];
        let length = unsafe {
            if class {
                GetClassNameW(window, buffer.as_mut_ptr(), buffer.len() as i32)
            } else {
                GetWindowTextW(window, buffer.as_mut_ptr(), buffer.len() as i32)
            }
        };
        String::from_utf16_lossy(&buffer[..length.max(0) as usize])
    }

    fn label(value: &str) -> String {
        let value = value.split('\t').next().unwrap_or_default().trim();
        if let Some((label, suffix)) = value.rsplit_once('(')
            && let Some(key) = suffix.strip_suffix(')')
            && matches!(key.trim_start_matches('&').as_bytes(), [key] if key.is_ascii_alphabetic()) {
            return label.replace('&', "").trim().to_lowercase();
        }
        value.replace('&', "").trim().to_lowercase()
    }

    fn cancelable_picker(title: &str, labels: &[impl AsRef<str>]) -> bool {
        matches!(title, "open" | "open project" | "run script file"
            | "打开" | "打开项目" | "打开工程" | "运行脚本文件" | "開啟" | "開啟專案")
            && labels.iter().any(|s| matches!(s.as_ref(), "open" | "打开" | "開啟"))
            && labels.iter().filter(|s| matches!(s.as_ref(), "cancel" | "取消")).count() == 1
    }

    fn can_continue_crash_recovery(title: &str, labels: &[impl AsRef<str>]) -> bool {
        matches!(title, "crash repair options" | "崩溃修复选项" | "當機修復選項")
            && labels.iter().any(|s| matches!(s.as_ref(), "start in safe mode" | "以安全模式启动" | "以安全模式啟動"))
            && labels.iter().filter(|s| matches!(s.as_ref(), "continue" | "继续" | "繼續")).count() == 1
    }

    unsafe extern "system" fn collect(window: HWND, parameter: LPARAM) -> i32 {
        // EnumWindows and EnumChildWindows invoke this callback synchronously.
        unsafe { &mut *(parameter as *mut Vec<HWND>) }.push(window);
        1
    }

    fn windows(parent: Option<HWND>) -> Vec<HWND> {
        let mut windows = Vec::new();
        let parameter = (&mut windows as *mut Vec<HWND>) as LPARAM;
        unsafe {
            if let Some(parent) = parent {
                EnumChildWindows(parent, Some(collect), parameter);
            } else {
                EnumWindows(Some(collect), parameter);
            }
        }
        windows
    }

    pub fn dismiss(target: &AeHost) -> io::Result<Dismissed> {
        let _verified = verified(target)?;
        let editors = editor_windows();
        let mut result = Dismissed::default();
        for window in windows(None) {
            if window_pid(window) != Some(target.pid)
                || unsafe { IsWindowVisible(window) } == 0
                || editors.iter().any(|(editor, _)| *editor == window) {
                continue;
            }
            let owner = unsafe { GetWindow(window, GW_OWNER) };
            let owned_editor = editors.iter()
                .any(|&(editor, pid)| editor == owner && pid == target.pid);
            let class = text(window, true);
            if !owned_editor && class != "#32770" {
                continue;
            }
            let title = label(&text(window, false));
            let buttons: Vec<_> = windows(Some(window)).into_iter()
                .filter(|&button| {
                    window_pid(button) == Some(target.pid)
                        && text(button, true) == "Button"
                        && unsafe { IsWindowEnabled(button) } != 0
                        && unsafe { IsWindowVisible(button) } != 0
                })
                .map(|button| (button, label(&text(button, false)))).collect();
            let labels: Vec<_> = buttons.iter().map(|(_, label)| label.as_str()).collect();
            let action = if labels.iter().any(|s| matches!(*s, "close the program" | "关闭程序" | "關閉程式")) {
                buttons.iter().find(|(_, value)| matches!(value.as_str(),
                    "wait for the program to respond" | "等待程序响应" | "等待程式回應"))
            } else if class == "#32770" && can_continue_crash_recovery(&title, &labels) {
                buttons.iter().find(|(_, value)| matches!(value.as_str(), "continue" | "继续" | "繼續"))
            } else if owned_editor && class == "#32770" && cancelable_picker(&title, &labels) {
                buttons.iter().find(|(_, value)| matches!(value.as_str(), "cancel" | "取消"))
            } else {
                None
            };
            let Some(&(button, _)) = action else {
                result.manual += 1;
                continue;
            };
            let id = unsafe { GetDlgCtrlID(button) };
            if id <= 0
                || window_pid(window) != Some(target.pid)
                || window_pid(button) != Some(target.pid)
                || unsafe { PostMessageW(window, WM_COMMAND, id as usize, button as LPARAM) } == 0 {
                result.manual += 1;
                continue;
            }
            let deadline = Instant::now() + Duration::from_millis(500);
            while unsafe { IsWindowVisible(window) } != 0 && Instant::now() < deadline {
                std::thread::sleep(Duration::from_millis(15));
            }
            if unsafe { IsWindowVisible(window) } == 0 {
                result.processed += 1;
            } else {
                result.manual += 1;
            }
        }
        Ok(result)
    }

    #[cfg(test)]
    mod tests {
        use super::*;

        #[test]
        fn only_confirmed_file_pickers_are_cancelable() {
            let buttons = |labels: &[&str]| {
                labels
                    .iter()
                    .map(|label| label.to_string())
                    .collect::<Vec<_>>()
            };
            assert!(cancelable_picker("打开", &buttons(&["打开", "取消"])));
            assert!(cancelable_picker(
                "run script file",
                &buttons(&["open", "cancel"])
            ));
            assert!(!cancelable_picker(
                "save changes",
                &buttons(&["save", "don't save", "cancel"])
            ));
            assert!(!cancelable_picker("open", &buttons(&["accept", "cancel"])));
            assert!(!cancelable_picker(
                "open",
                &buttons(&["open", "cancel", "cancel"])
            ));
            assert!(can_continue_crash_recovery(
                "崩溃修复选项",
                &buttons(&["以安全模式启动", "重置首选项", "继续"])
            ));
            assert!(!can_continue_crash_recovery(
                "许可",
                &buttons(&["继续", "取消"])
            ));
            assert_eq!(label("打开(&O)"), "打开");
        }
    }
}
