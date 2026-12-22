use std::{
    ffi::OsString,
    os::windows::{ffi::OsStringExt, io::{AsRawHandle, FromRawHandle, OwnedHandle}},
    path::PathBuf,
};

use windows_sys::Win32::{
    Foundation::{HWND, LPARAM, STILL_ACTIVE},
    System::Threading::{
        GetExitCodeProcess, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION,
        QueryFullProcessImageNameW,
    },
    UI::WindowsAndMessaging::{
        EnumWindows, GA_ROOT, GetAncestor, GetClassNameW, GetWindowThreadProcessId, IsWindowVisible,
    },
};

pub(super) const IMAGE_NAME: &str = "AfterFX.exe";
const EDITOR_CLASS_PREFIX: &str = "AE_CApplication_";

pub(super) fn open_process(pid: u32) -> Option<(OwnedHandle, PathBuf)> {
    // The handle is opened with only the rights needed for process identity.
    let handle = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid) };
    if handle.is_null() {
        return None;
    }
    let handle = unsafe { OwnedHandle::from_raw_handle(handle) };
    let mut path = vec![0; 32_768];
    let mut length = path.len() as u32;
    // The API writes the full Windows path and returns its length without the NUL.
    if unsafe {
        QueryFullProcessImageNameW(handle.as_raw_handle(), 0, path.as_mut_ptr(), &mut length)
    } == 0 {
        return None;
    }
    let image = PathBuf::from(OsString::from_wide(&path[..length as usize]));
    if !image.is_absolute() || !image.file_name()?.eq_ignore_ascii_case(IMAGE_NAME) {
        return None;
    }
    Some((handle, image))
}

pub(super) fn is_live(handle: &OwnedHandle) -> bool {
    let mut code = 0;
    // A process snapshot can include a process that exited while its handle remains open.
    let queried = unsafe { GetExitCodeProcess(handle.as_raw_handle(), &mut code) };
    queried != 0 && code == STILL_ACTIVE as u32
}

pub(super) fn window_pid(window: HWND) -> Option<u32> {
    let mut pid = 0;
    if window.is_null() {
        return None;
    }
    let thread = unsafe { GetWindowThreadProcessId(window, &mut pid) };
    (thread != 0 && pid != 0).then_some(pid)
}

fn editor_pid(window: HWND) -> Option<u32> {
    let mut class = [0_u16; 128];
    let length = unsafe {
        if IsWindowVisible(window) == 0 || GetAncestor(window, GA_ROOT) != window {
            return None;
        }
        GetClassNameW(window, class.as_mut_ptr(), class.len() as i32)
    };
    if length <= 0 || !class[..length as usize].iter().take(EDITOR_CLASS_PREFIX.len())
        .copied().eq(EDITOR_CLASS_PREFIX.encode_utf16()) {
        return None;
    }
    window_pid(window)
}

unsafe extern "system" fn collect_editors(window: HWND, parameter: LPARAM) -> i32 {
    if let Some(pid) = editor_pid(window) {
        // EnumWindows uses the caller's vector only during the synchronous scan.
        let editors = unsafe { &mut *(parameter as *mut Vec<(HWND, u32)>) };
        editors.push((window, pid));
    }
    1
}

pub(super) fn editor_windows() -> Vec<(HWND, u32)> {
    let mut editors = Vec::new();
    unsafe {
        EnumWindows(Some(collect_editors), (&mut editors as *mut Vec<_>) as LPARAM)
    };
    editors
}

/// Check for an After Effects editor without reading executable versions.
pub fn has_visible_editor() -> bool {
    editor_windows().into_iter().any(|(window, pid)| {
        open_process(pid).is_some_and(|(handle, _)| is_live(&handle) && editor_pid(window) == Some(pid))
    })
}
