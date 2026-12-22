//! Read-only identity and window status for running After Effects hosts.

use std::{io, path::PathBuf};

pub mod rescue;
#[cfg(windows)]
mod windows_editor;

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct AeHost {
    pub pid: u32,
    pub image: PathBuf,
    /// Windows process creation FILETIME. Use with the PID to identify one run.
    pub creation_time: u64,
    pub version: Option<String>,
    pub editor_visible: bool,
    pub foreground: bool,
}

#[cfg(windows)]
pub use windows::{cep_ancestry, discover, file_version, foreground};
#[cfg(windows)]
pub use windows_editor::has_visible_editor;

#[cfg(not(windows))]
pub fn file_version(_: &std::path::Path) -> Option<String> { None }
#[cfg(not(windows))]
pub fn discover() -> io::Result<Vec<AeHost>> { Ok(Vec::new()) }
#[cfg(not(windows))]
pub fn cep_ancestry() -> io::Result<Vec<u32>> { Ok(Vec::new()) }
#[cfg(not(windows))]
pub fn foreground() -> Option<AeHost> { None }
#[cfg(not(windows))]
pub fn has_visible_editor() -> bool { false }

#[cfg(windows)]
pub(crate) fn verified_editor_window(expected: &AeHost, foreground_only: bool) -> Option<isize> {
    use windows_editor::{editor_windows, is_live, open_process, window_pid};
    use windows_sys::Win32::UI::WindowsAndMessaging::GetForegroundWindow;

    let foreground = unsafe { GetForegroundWindow() };
    if foreground_only && window_pid(foreground) != Some(expected.pid) {
        return None;
    }
    let (handle, image) = open_process(expected.pid)?;
    if image != expected.image || windows::creation_time(&handle).ok()? != expected.creation_time {
        return None;
    }
    let (window, _) = editor_windows().into_iter().find(|&(_, pid)| pid == expected.pid)?;
    if foreground_only && (unsafe { GetForegroundWindow() } != foreground
        || window_pid(foreground) != Some(expected.pid)) {
        return None;
    }
    (is_live(&handle) && window_pid(window) == Some(expected.pid)).then_some(window as isize)
}

#[cfg(windows)]
mod windows {
    use std::{
        collections::HashMap,
        mem::size_of,
        os::windows::{io::{AsRawHandle, FromRawHandle, OwnedHandle}},
        path::Path,
        ptr,
    };

    use windows_sys::Win32::{
        Foundation::{ERROR_NO_MORE_FILES, FILETIME, INVALID_HANDLE_VALUE},
        Storage::FileSystem::{
            GetFileVersionInfoSizeW, GetFileVersionInfoW, VS_FIXEDFILEINFO, VerQueryValueW,
        },
        System::{
            Diagnostics::ToolHelp::{
                CreateToolhelp32Snapshot, PROCESSENTRY32W, Process32FirstW, Process32NextW,
                TH32CS_SNAPPROCESS,
            },
            Threading::GetProcessTimes,
        },
        UI::WindowsAndMessaging::GetForegroundWindow,
    };

    use super::{
        AeHost, io,
        windows_editor::{IMAGE_NAME, editor_windows, is_live, open_process, window_pid},
    };

    pub(super) fn creation_time(handle: &OwnedHandle) -> io::Result<u64> {
        let [mut created, mut exited, mut kernel, mut user] = [FILETIME::default(); 4];
        let ok = unsafe {
            GetProcessTimes(handle.as_raw_handle(), &mut created, &mut exited, &mut kernel, &mut user)
        };
        if ok == 0 {
            return Err(io::Error::last_os_error());
        }
        Ok((u64::from(created.dwHighDateTime) << 32) | u64::from(created.dwLowDateTime))
    }

    fn describe_process(pid: u32, editor_visible: bool, foreground: bool) -> Option<AeHost> {
        let (handle, image) = open_process(pid)?;
        let creation_time = creation_time(&handle).ok()?;
        let version = file_version(&image);
        is_live(&handle).then_some(AeHost { pid, image, creation_time, version, editor_visible, foreground })
    }

    /// Read the four-field file version of an executable or DLL.
    pub fn file_version(image: &Path) -> Option<String> {
        let image = crate::files::wide(image);
        let length = unsafe { GetFileVersionInfoSizeW(image.as_ptr(), ptr::null_mut()) };
        if length == 0 {
            return None;
        }
        let mut buffer = vec![0_u8; length as usize];
        if unsafe { GetFileVersionInfoW(image.as_ptr(), 0, length, buffer.as_mut_ptr().cast()) }
            == 0 {
            return None;
        }

        let root = [u16::from(b'\\'), 0];
        let mut value = ptr::null_mut();
        let mut length = 0;
        let size = size_of::<VS_FIXEDFILEINFO>();
        let ok = unsafe {
            VerQueryValueW(buffer.as_ptr().cast(), root.as_ptr(), &mut value, &mut length)
        };
        if ok == 0 || (length as usize) < size {
            return None;
        }
        let offset = value.addr().checked_sub(buffer.as_ptr().addr())?;
        if offset.checked_add(size)? > buffer.len() {
            return None;
        }
        // The version data resides in the live buffer and may be unaligned.
        let info = unsafe { value.cast::<VS_FIXEDFILEINFO>().read_unaligned() };
        if info.dwSignature != 0xFEEF04BD {
            return None;
        }
        Some(format!(
            "{}.{}.{}.{}",
            info.dwFileVersionMS >> 16,
            info.dwFileVersionMS & 0xffff,
            info.dwFileVersionLS >> 16,
            info.dwFileVersionLS & 0xffff,
        ))
    }

    fn process_snapshot(mut visit: impl FnMut(&PROCESSENTRY32W, bool, bool)) -> io::Result<()> {
        let snapshot = unsafe { CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0) };
        if snapshot == INVALID_HANDLE_VALUE {
            return Err(io::Error::last_os_error());
        }
        let snapshot = unsafe { OwnedHandle::from_raw_handle(snapshot) };
        let mut entry = PROCESSENTRY32W {
            dwSize: size_of::<PROCESSENTRY32W>() as u32,
            ..Default::default()
        };
        let mut found = unsafe { Process32FirstW(snapshot.as_raw_handle(), &mut entry) };
        while found != 0 {
            let name = entry.szExeFile.split(|&c| c == 0).next().unwrap_or_default();
            let matches = |exe: &str| name.len() == exe.len() && name.iter().zip(exe.bytes())
                .all(|(&a, b)| a < 128 && (a as u8).eq_ignore_ascii_case(&b));
            visit(&entry, matches(IMAGE_NAME), matches("CEPHtmlEngine.exe"));
            found = unsafe { Process32NextW(snapshot.as_raw_handle(), &mut entry) };
        }
        let error = io::Error::last_os_error();
        if error.raw_os_error() == Some(ERROR_NO_MORE_FILES as i32) {
            Ok(())
        } else {
            Err(error)
        }
    }

    /// Snapshot the CEP service's lineage. The caller must recheck process identities before use.
    pub fn cep_ancestry() -> io::Result<Vec<u32>> {
        let mut entries = HashMap::new();
        let mut pid = std::process::id();
        process_snapshot(|entry, ae, cep| {
            if entry.th32ProcessID == pid || ae || cep {
                entries.insert(entry.th32ProcessID, (entry.th32ParentProcessID, ae, cep));
            }
        })?;
        let mut chain = vec![pid];
        while let Some(&(parent, _, _)) = entries.get(&pid) {
            let Some(&(_, ae, cep)) = entries.get(&parent) else { break };
            if ae && chain.len() > 1 {
                chain.push(parent);
                return Ok(chain);
            }
            if !cep || chain.contains(&parent) {
                break;
            }
            pid = parent;
            chain.push(pid);
        }
        Ok(Vec::new())
    }

    /// Running After Effects instances in PID order, including editors still starting.
    pub fn discover() -> io::Result<Vec<AeHost>> {
        let mut pids = Vec::new();
        process_snapshot(|entry, ae, _| {
            if ae {
                pids.push(entry.th32ProcessID);
            }
        })?;
        pids.sort_unstable();
        let editors = editor_windows();
        let foreground = window_pid(unsafe { GetForegroundWindow() });
        Ok(pids.into_iter()
            .filter_map(|pid| {
                let editor_visible = editors.iter().any(|&(_, owner)| owner == pid);
                describe_process(pid, editor_visible, foreground == Some(pid))
            })
            .collect())
    }

    /// Return the After Effects process that owns the current foreground window.
    pub fn foreground() -> Option<AeHost> {
        let window = unsafe { GetForegroundWindow() };
        let pid = window_pid(window)?;
        let editor_visible = editor_windows().iter().any(|&(_, owner)| owner == pid);
        let host = describe_process(pid, editor_visible, true)?;
        (unsafe { GetForegroundWindow() } == window && window_pid(window) == Some(pid)).then_some(host)
    }

    #[cfg(test)]
    mod tests {
        use std::path::PathBuf;

        use super::*;

        #[test]
        fn reads_all_four_version_fields_from_a_windows_executable() {
            let windows = PathBuf::from(std::env::var_os("SystemRoot").unwrap());
            let version = file_version(&windows.join("System32").join("cmd.exe")).unwrap();
            let fields: Vec<_> = version.split('.').collect();
            assert_eq!(fields.len(), 4);
            assert!(fields.iter().all(|field| field.parse::<u16>().is_ok()));
        }
    }
}
