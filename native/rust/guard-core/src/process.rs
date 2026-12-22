//! The launcher and the guard must agree on PID reuse and inaccessible processes.

use std::{
    io,
    os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle},
    path::{Path, PathBuf},
};

use serde::{Deserialize, Serialize};
use windows_sys::Win32::{
    Foundation::{ERROR_INVALID_PARAMETER, FILETIME, WAIT_OBJECT_0, WAIT_TIMEOUT},
    System::Threading::{
        GetProcessTimes, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION, PROCESS_SYNCHRONIZE,
        QueryFullProcessImageNameW, WaitForSingleObject,
    },
};

pub const PROTOCOL: &str = "aeloc-managed-guard/1";

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct HostIdentity {
    pub pid: u32,
    pub ctime: u64,
    pub image: String,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, thiserror::Error)]
#[error("host process is gone")]
pub struct HostGone;

/// Only absence or a signalled process proves exit. Access errors remain unknown.
pub(crate) fn open_live(pid: u32) -> Result<Option<(OwnedHandle, u64)>, HostGone> {
    if pid == 0 {
        return Err(HostGone);
    }
    let access = PROCESS_SYNCHRONIZE | PROCESS_QUERY_LIMITED_INFORMATION;
    let handle = unsafe { OpenProcess(access, 0, pid) };
    if handle.is_null() {
        return match io::Error::last_os_error().raw_os_error() {
            Some(code) if code == ERROR_INVALID_PARAMETER as i32 => Err(HostGone),
            _ => Ok(None),
        };
    }
    let owner = unsafe { OwnedHandle::from_raw_handle(handle) };
    match unsafe { WaitForSingleObject(handle, 0) } {
        WAIT_OBJECT_0 => return Err(HostGone),
        WAIT_TIMEOUT => {}
        _ => return Ok(None),
    }

    let mut created = FILETIME::default();
    let [mut exit, mut kernel, mut user] = [FILETIME::default(); 3];
    if unsafe { GetProcessTimes(handle, &mut created, &mut exit, &mut kernel, &mut user) } == 0 {
        return Ok(None);
    }
    let ctime = (u64::from(created.dwHighDateTime) << 32) | u64::from(created.dwLowDateTime);
    Ok(Some((owner, ctime)))
}

pub fn process_identity(pid: u32) -> Result<Option<HostIdentity>, HostGone> {
    let Some((handle, ctime)) = open_live(pid)? else { return Ok(None) };
    // Windows fills exactly size UTF-16 units. Avoid clearing 64 KiB on each poll.
    let mut buffer = Vec::<u16>::with_capacity(32768);
    let mut size = buffer.capacity() as u32;
    if unsafe { QueryFullProcessImageNameW(handle.as_raw_handle(), 0, buffer.as_mut_ptr(), &mut size) } == 0 {
        return Ok(None);
    }
    unsafe { buffer.set_len(size as usize) };
    let image = normalize_image(&String::from_utf16_lossy(&buffer));
    Ok(Some(HostIdentity { pid, ctime, image }))
}

pub fn normalize_image(image: &str) -> String {
    let path = Path::new(image);
    let absolute = std::path::absolute(path).unwrap_or_else(|_| PathBuf::from(path));
    let mut text = absolute.to_string_lossy().replace('/', "\\");
    if text.len() > 3 && text.ends_with('\\') {
        text.pop();
    }
    text.to_lowercase()
}

pub fn same_identity(actual: &HostIdentity, expected: &HostIdentity) -> bool {
    actual.pid == expected.pid && actual.ctime == expected.ctime
        && actual.image.eq_ignore_ascii_case(&expected.image)
}
