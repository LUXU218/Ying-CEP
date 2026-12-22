use std::{fs, io, path::{Path, PathBuf}};

use sha2::{Digest, Sha256};
use thiserror::Error;

pub const HELPER_NAME: &str = "AeLocalizerStartup.exe";
const RUN_NAME: &str = "Software\\Microsoft\\Windows\\CurrentVersion\\Run";
const RUN_VALUE: &str = "AeLocalizer";
const TEXT_VALUE: u32 = 1;

#[derive(Debug, Error)]
pub enum StartupError {
    #[error("请从完整的 Windows 便携包开启登录待机。")]
    Unsupported,
    #[error("缺少登录待机程序，请完整解压 Windows 便携包。")]
    MissingHelper,
    #[error("登录启动命令超过 Windows 的长度限制，请将软件移至较短路径。")]
    CommandTooLong,
    #[error("当前用户的同名登录项不属于这份配置，已保留原设置。")]
    ForeignEntry,
    #[error("修改登录项失败：{0}")]
    Windows(#[from] io::Error),
}

pub fn scope_id(data_root: &Path) -> String {
    let normalized = canonical_with_missing_tail(data_root);
    let normalized = normalized.to_string_lossy();
    #[cfg(windows)]
    let normalized = ordinary_path(&normalized).replace('/', "\\").to_lowercase();
    hex::encode(&Sha256::digest(normalized.as_bytes())[..16])
}

#[path = "../../src/windows_path.rs"]
mod windows_path;
use windows_path::ordinary_path;

fn canonical_with_missing_tail(path: &Path) -> PathBuf {
    let absolute = std::path::absolute(path).unwrap_or_else(|_| path.to_path_buf());
    for ancestor in absolute.ancestors() {
        if let Ok(base) = fs::canonicalize(ancestor)
            && let Ok(tail) = absolute.strip_prefix(ancestor) {
            let mut resolved = base;
            for component in tail.components() {
                match component {
                    std::path::Component::ParentDir => {
                        resolved.pop();
                    }
                    std::path::Component::Normal(name) => resolved.push(name),
                    _ => {}
                }
            }
            return resolved;
        }
    }
    absolute
}

fn helper_path(app_exe: &Path) -> Result<PathBuf, StartupError> {
    if !app_exe.is_absolute() || app_exe.file_name().is_none() {
        return Err(StartupError::Unsupported);
    }
    let helper = canonical_with_missing_tail(app_exe).with_file_name(HELPER_NAME);
    let Some(path) = helper.to_str() else { return Ok(helper) };
    Ok(PathBuf::from(ordinary_path(path).as_ref()))
}

fn command(helper: &Path, scope: &str) -> String {
    let executable = helper.to_string_lossy();
    if executable.contains([' ', '\t']) {
        format!("\"{executable}\" --wait-for-ae {scope}")
    } else {
        format!("{executable} --wait-for-ae {scope}")
    }
}

fn previous_install(entry: &str, scope: &str) -> bool {
    let suffix = format!(" --wait-for-ae {scope}");
    let Some(executable) = entry.strip_suffix(&suffix) else {
        return false;
    };
    let executable = executable.strip_prefix('"').and_then(|value| value.strip_suffix('"'))
        .unwrap_or(executable);
    let path = Path::new(executable);
    path.is_absolute()
        && path.file_name().is_some_and(|name| name.to_string_lossy().eq_ignore_ascii_case(HELPER_NAME))
        && command(path, scope) == entry
}

#[derive(Debug, PartialEq, Eq)]
enum Change {
    Leave,
    Set,
    Remove,
}

fn decide(
    enabled: bool,
    desired: &str,
    scope: &str,
    existing: Option<(u32, String)>,
) -> Result<Change, StartupError> {
    let Some((kind, value)) = existing else {
        return Ok(if enabled { Change::Set } else { Change::Leave });
    };
    if kind == TEXT_VALUE && value == desired {
        return Ok(if enabled { Change::Leave } else { Change::Remove });
    }
    if enabled && kind == TEXT_VALUE && previous_install(&value, scope) {
        return Ok(Change::Set);
    }
    Err(StartupError::ForeignEntry)
}

#[cfg(windows)]
mod windows {
    use std::ptr;
    use crate::files::wide;

    use windows_sys::Win32::{
        Foundation::{
            CloseHandle, ERROR_ALREADY_EXISTS, ERROR_FILE_NOT_FOUND, ERROR_PATH_NOT_FOUND, ERROR_MORE_DATA,
            ERROR_SUCCESS, GetLastError, HANDLE, HWND, LPARAM, SetLastError,
        },
        System::{
            Registry::{
                HKEY, HKEY_CURRENT_USER, KEY_QUERY_VALUE, KEY_SET_VALUE, REG_OPTION_NON_VOLATILE,
                REG_SZ, RegCloseKey, RegCreateKeyExW, RegDeleteValueW, RegOpenKeyExW,
                RegQueryValueExW, RegSetValueExW,
            },
            Threading::{CreateMutexW, EVENT_MODIFY_STATE, OpenEventW, SetEvent},
        },
        UI::WindowsAndMessaging::{
            EnumWindows, GetPropW, IsIconic, IsWindowVisible, PostMessageW, RegisterWindowMessageW,
            RemovePropW, SW_RESTORE, SetForegroundWindow, SetPropW, ShowWindowAsync,
        },
    };

    use super::*;

    struct RegistryKey(HKEY);

    impl RegistryKey {
        fn open(write: bool, create: bool) -> io::Result<Option<Self>> {
            let path = wide(RUN_NAME);
            let access = KEY_QUERY_VALUE | if write { KEY_SET_VALUE } else { 0 };
            let mut key = ptr::null_mut();
            // The registry API returns a handle owned by RegistryKey on success.
            let status = unsafe {
                if create {
                    RegCreateKeyExW(
                        HKEY_CURRENT_USER, path.as_ptr(), 0, ptr::null(), REG_OPTION_NON_VOLATILE,
                        access, ptr::null(), &mut key, ptr::null_mut(),
                    )
                } else {
                    RegOpenKeyExW(HKEY_CURRENT_USER, path.as_ptr(), 0, access, &mut key)
                }
            };
            match status {
                ERROR_SUCCESS => Ok(Some(Self(key))),
                ERROR_FILE_NOT_FOUND | ERROR_PATH_NOT_FOUND if !create => Ok(None),
                code => Err(io::Error::from_raw_os_error(code as i32)),
            }
        }

        fn get(&self, name: &str) -> io::Result<Option<(u32, String)>> {
            let name = wide(name);
            let mut kind = 0;
            // 单次读取避免取长度和取内容之间登录项被替换。超限和非字符串都按外部登录项处理。
            let mut raw = vec![0_u16; 16_384];
            let mut bytes = (raw.len() * 2) as u32;
            let status = unsafe {
                RegQueryValueExW(self.0, name.as_ptr(), ptr::null(), &mut kind, raw.as_mut_ptr().cast(), &mut bytes)
            };
            if status == ERROR_FILE_NOT_FOUND {
                return Ok(None);
            }
            if status == ERROR_MORE_DATA {
                return Ok(Some((kind, String::new())));
            }
            win_result(status)?;
            if kind != REG_SZ || bytes % 2 != 0 {
                return Ok(Some((kind, String::new())));
            }
            raw.truncate(bytes as usize / 2);
            while raw.last() == Some(&0) {
                raw.pop();
            }
            Ok(Some((kind, String::from_utf16_lossy(&raw))))
        }

        fn set(&self, name: &str, command: &str) -> io::Result<()> {
            let name = wide(name);
            let command = wide(command);
            // REG_SZ counts the terminator and takes the size in bytes.
            let status = unsafe {
                RegSetValueExW(self.0, name.as_ptr(), 0, REG_SZ, command.as_ptr().cast(), (command.len() * 2) as u32)
            };
            win_result(status)
        }

        fn remove(&self, name: &str) -> io::Result<()> {
            let name = wide(name);
            // Only the app-owned value is removed after the ownership check.
            let status = unsafe { RegDeleteValueW(self.0, name.as_ptr()) };
            if status == ERROR_FILE_NOT_FOUND {
                Ok(())
            } else {
                win_result(status)
            }
        }
    }

    impl Drop for RegistryKey {
        fn drop(&mut self) {
            // The key handle was returned by RegOpenKeyExW or RegCreateKeyExW.
            unsafe { RegCloseKey(self.0) };
        }
    }

    fn win_result(status: u32) -> io::Result<()> {
        if status == ERROR_SUCCESS {
            Ok(())
        } else {
            Err(io::Error::from_raw_os_error(status as i32))
        }
    }

    pub(super) fn read_enabled(name: &str, desired: &str) -> io::Result<bool> {
        let Some(key) = RegistryKey::open(false, false)? else {
            return Ok(false);
        };
        Ok(key.get(name)?.is_some_and(|(kind, value)| kind == REG_SZ && value == desired))
    }

    pub(super) fn change_enabled(
        name: &str,
        desired: &str,
        scope: &str,
        enabled: bool,
    ) -> Result<(), StartupError> {
        if let Some(key) = RegistryKey::open(true, enabled)? {
            match decide(enabled, desired, scope, key.get(name)?)? {
                Change::Leave => {}
                Change::Set => key.set(name, desired)?,
                Change::Remove => key.remove(name)?,
            }
        }
        if !enabled {
            cancel(scope);
        }
        Ok(())
    }

    pub(super) fn cancel(scope: &str) {
        let name = wide(format!("Local\\AeLocalizer.Standby.{scope}"));
        // A missing standby event means there is no helper to cancel.
        unsafe {
            let event = OpenEventW(EVENT_MODIFY_STATE, 0, name.as_ptr());
            if !event.is_null() {
                SetEvent(event);
                CloseHandle(event);
            }
        }
    }

    pub struct UiLease {
        mutex: HANDLE,
        marker: Vec<u16>,
        hwnd: HWND,
    }

    impl UiLease {
        pub fn publish_window(&mut self, hwnd: isize) -> bool {
            if self.mutex.is_null() || hwnd == 0 {
                return false;
            }
            let hwnd = hwnd as HWND;
            // HWND is the main window handle supplied by the caller.
            unsafe {
                if SetPropW(hwnd, self.marker.as_ptr(), 1 as HANDLE) == 0 {
                    return false;
                }
                if !self.hwnd.is_null() && self.hwnd != hwnd {
                    RemovePropW(self.hwnd, self.marker.as_ptr());
                }
            }
            self.hwnd = hwnd;
            true
        }
    }

    impl Drop for UiLease {
        fn drop(&mut self) {
            // Keep the named mutex open for the window lifetime.
            unsafe {
                if !self.hwnd.is_null() {
                    RemovePropW(self.hwnd, self.marker.as_ptr());
                }
                if !self.mutex.is_null() {
                    CloseHandle(self.mutex);
                }
            }
        }
    }

    pub(super) fn acquire(scope: &str, automatic: bool) -> Option<UiLease> {
        let marker = wide(format!("AeLocalizer.UI.{scope}"));
        let mutex_name = wide(format!("Local\\AeLocalizer.UI.{scope}"));
        // The handle represents ownership even without acquiring the mutex.
        let (mutex, creation) = unsafe {
            SetLastError(0);
            let mutex = CreateMutexW(ptr::null(), 0, mutex_name.as_ptr());
            (mutex, GetLastError())
        };
        if mutex.is_null() && automatic {
            return None;
        }
        if !mutex.is_null() && creation == ERROR_ALREADY_EXISTS {
            unsafe { CloseHandle(mutex) };
            return None;
        }
        Some(UiLease { mutex, marker, hwnd: ptr::null_mut() })
    }

    struct WindowSearch<'a> {
        marker: &'a [u16],
        found: HWND,
    }

    unsafe extern "system" fn find_window(hwnd: HWND, parameter: LPARAM) -> i32 {
        // EnumWindows passes the original parameter back synchronously.
        let search = unsafe { &mut *(parameter as *mut WindowSearch<'_>) };
        if unsafe { GetPropW(hwnd, search.marker.as_ptr()) }.is_null() {
            return 1;
        }
        search.found = hwnd;
        0
    }

    pub(super) fn activate(scope: &str) -> bool {
        let marker = wide(format!("AeLocalizer.UI.{scope}"));
        let mut search = WindowSearch { marker: &marker, found: ptr::null_mut() };
        // The callback only borrows search during this EnumWindows call.
        unsafe {
            EnumWindows(Some(find_window), (&mut search as *mut WindowSearch<'_>) as LPARAM);
            if search.found.is_null() {
                return false;
            }
            if IsWindowVisible(search.found) == 0 {
                let message = restore_message();
                return message != 0 && PostMessageW(search.found, message, 0, 0) != 0;
            }
            if IsIconic(search.found) != 0 {
                ShowWindowAsync(search.found, SW_RESTORE);
            }
            SetForegroundWindow(search.found) != 0
        }
    }

    pub fn restore_message() -> u32 {
        let name = wide("AeLocalizer.RestoreWindow");
        unsafe { RegisterWindowMessageW(name.as_ptr()) }
    }
}

#[cfg(windows)]
pub use windows::{UiLease, restore_message};

#[cfg(not(windows))]
pub struct UiLease;

#[cfg(not(windows))]
impl UiLease {
    pub fn publish_window(&mut self, _hwnd: isize) -> bool {
        true
    }
}

#[cfg(windows)]
fn run_value(app_exe: &Path) -> &'static str {
    if crate::settings::is_rust_portable(app_exe) {
        "AeLocalizer-Rust"
    } else {
        RUN_VALUE
    }
}

#[cfg(windows)]
pub fn is_enabled(data_root: &Path, app_exe: &Path) -> bool {
    helper_path(app_exe).is_ok_and(|helper| {
        let desired = command(&helper, &scope_id(data_root));
        windows::read_enabled(run_value(app_exe), &desired).unwrap_or_else(|error| {
            eprintln!("读取登录项失败：{error}");
            false
        })
    })
}

#[cfg(windows)]
pub fn set_enabled(data_root: &Path, app_exe: &Path, enabled: bool) -> Result<(), StartupError> {
    let helper = helper_path(app_exe)?;
    let scope = scope_id(data_root);
    let desired = command(&helper, &scope);
    if enabled && !helper.is_file() {
        return Err(StartupError::MissingHelper);
    }
    if enabled && desired.encode_utf16().count() > 260 {
        return Err(StartupError::CommandTooLong);
    }
    windows::change_enabled(run_value(app_exe), &desired, &scope, enabled)
}

#[cfg(windows)]
pub fn acquire_ui(data_root: &Path, automatic: bool) -> Option<UiLease> {
    windows::acquire(&scope_id(data_root), automatic)
}
#[cfg(windows)]
pub fn activate_ui(data_root: &Path) -> bool {
    windows::activate(&scope_id(data_root))
}
#[cfg(windows)]
pub fn cancel_standby(data_root: &Path) {
    windows::cancel(&scope_id(data_root));
}

#[cfg(not(windows))]
pub fn is_enabled(_: &Path, _: &Path) -> bool { false }
#[cfg(not(windows))]
pub fn set_enabled(_: &Path, _: &Path, _: bool) -> Result<(), StartupError> {
    Err(StartupError::Unsupported)
}
#[cfg(not(windows))]
pub fn acquire_ui(_: &Path, _: bool) -> Option<UiLease> { Some(UiLease) }
#[cfg(not(windows))]
pub fn activate_ui(_: &Path) -> bool { false }
#[cfg(not(windows))]
pub fn restore_message() -> u32 { 0 }
#[cfg(not(windows))]
pub fn cancel_standby(_: &Path) {}

#[cfg(all(test, windows))]
mod tests {
    use super::*;

    #[test]
    fn displaced_login_entries_can_be_reclaimed_by_same_profile() {
        let scope = "0123456789abcdef";
        let new = command(Path::new(r"C:\Program Files\AeLocalizerStartup.exe"), scope);
        let old = command(Path::new(r"D:\Old Folder\AeLocalizerStartup.exe"), scope);
        assert_eq!(decide(true, &new, scope, None).unwrap(), Change::Set);
        assert_eq!(
            decide(true, &new, scope, Some((TEXT_VALUE, new.clone()))).unwrap(),
            Change::Leave
        );
        assert_eq!(
            decide(false, &new, scope, Some((TEXT_VALUE, new.clone()))).unwrap(),
            Change::Remove
        );
        assert_eq!(
            decide(true, &new, scope, Some((TEXT_VALUE, old.clone()))).unwrap(),
            Change::Set
        );
        assert!(decide(false, &new, scope, Some((TEXT_VALUE, old.clone()))).is_err());
        for (value_type, value) in [
            (2, new.clone()),
            (TEXT_VALUE, old.replace(scope, "another-profile")),
            (TEXT_VALUE, format!("{old} --unexpected")),
            (TEXT_VALUE, old.replace(HELPER_NAME, "Other.exe")),
        ] {
            assert!(decide(true, &new, scope, Some((value_type, value.clone()))).is_err());
            assert!(decide(false, &new, scope, Some((value_type, value))).is_err());
        }
    }

    #[test]
    fn windows_ui_lease_is_scoped_to_the_profile() {
        let temp = tempfile::tempdir().unwrap();
        let lease = acquire_ui(temp.path(), false).unwrap();
        assert!(acquire_ui(temp.path(), true).is_none());
        assert!(acquire_ui(&temp.path().join("different"), true).is_some());
        drop(lease);
        assert!(acquire_ui(temp.path(), true).is_some());
    }
}
