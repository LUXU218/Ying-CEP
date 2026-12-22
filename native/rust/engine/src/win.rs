//! Win32 process access, memory reads/writes and module enumeration.
//!
//! Writes must stay within one committed, writable region and pass readback.

use std::{
    ffi::{OsStr, OsString, c_void},
    fs::File,
    io,
    mem::size_of,
    os::windows::ffi::OsStringExt,
    path::{Path, PathBuf},
    ptr,
};

use sha2::{Digest, Sha256};
use windows_sys::Win32::{
    Foundation::{CloseHandle, FILETIME, HANDLE, STILL_ACTIVE},
    Globalization::GetACP,
    Security::{GetTokenInformation, TOKEN_ELEVATION, TOKEN_QUERY, TokenElevation},
    System::{
        Diagnostics::Debug::{ReadProcessMemory, WriteProcessMemory},
        Memory::{
            MEM_COMMIT, MEM_PRIVATE, MEMORY_BASIC_INFORMATION, PAGE_EXECUTE_READWRITE,
            PAGE_EXECUTE_WRITECOPY, PAGE_GUARD, PAGE_READWRITE, PAGE_WRITECOPY, VirtualQueryEx,
        },
        ProcessStatus::{K32EnumProcessModulesEx, K32GetModuleFileNameExW, LIST_MODULES_ALL},
        Threading::{
            GetExitCodeProcess, GetProcessTimes, OpenProcess,
            OpenProcessToken, PROCESS_QUERY_INFORMATION, PROCESS_QUERY_LIMITED_INFORMATION,
            PROCESS_VM_OPERATION, PROCESS_VM_READ, PROCESS_VM_WRITE, QueryFullProcessImageNameW,
        },
    },
};

use crate::{Error, Result};

pub const MAX_USER_ADDRESS: u64 = 0x7FFF_FFFF_FFFF;
const MAX_READ: usize = 64 << 20;
const WRITABLE: u32 = PAGE_READWRITE | PAGE_WRITECOPY | PAGE_EXECUTE_READWRITE | PAGE_EXECUTE_WRITECOPY;

struct OwnedHandle(HANDLE);

impl Drop for OwnedHandle {
    fn drop(&mut self) {
        unsafe { CloseHandle(self.0) };
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Module {
    pub base: u64,
    pub name: String,
    pub path: PathBuf,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Region {
    pub base: u64,
    pub size: usize,
    pub state: u32,
    pub protect: u32,
    pub kind: u32,
}

impl Region {
    pub fn end(&self) -> u64 { self.base.saturating_add(self.size as u64) }

    pub fn committed_private(&self) -> bool {
        self.state == MEM_COMMIT && self.kind == MEM_PRIVATE
    }

    pub fn writable(&self) -> bool {
        self.protect & PAGE_GUARD == 0 && self.protect & WRITABLE != 0
    }
}

pub struct Process {
    pid: u32,
    image: PathBuf,
    creation_time: u64,
    writable: bool,
    handle: OwnedHandle,
}

impl std::fmt::Debug for Process {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Process").field("pid", &self.pid).field("image", &self.image)
            .field("creation_time", &self.creation_time).field("writable", &self.writable)
            .finish_non_exhaustive()
    }
}

impl Process {
    pub fn open(pid: u32, write: bool) -> Result<Self> {
        let mut access = PROCESS_QUERY_INFORMATION | PROCESS_VM_READ;
        if write {
            access |= PROCESS_VM_OPERATION | PROCESS_VM_WRITE;
        }
        let handle = unsafe { OpenProcess(access, 0, pid) };
        if handle.is_null() {
            let source = io::Error::last_os_error();
            return Err(match source.raw_os_error() {
                Some(5) => Error::OpenDenied { pid },
                _ => Error::Open { pid, source },
            });
        }
        let handle = OwnedHandle(handle);
        let mut name = vec![0u16; 32768];
        let mut size = name.len() as u32;
        if unsafe { QueryFullProcessImageNameW(handle.0, 0, name.as_mut_ptr(), &mut size) } == 0 {
            return Err(Error::Open { pid, source: io::Error::last_os_error() });
        }
        let image = PathBuf::from(OsString::from_wide(&name[..size as usize]));
        let [mut created, mut exited, mut kernel, mut user] = [FILETIME::default(); 4];
        if unsafe { GetProcessTimes(handle.0, &mut created, &mut exited, &mut kernel, &mut user) } == 0 {
            return Err(Error::Open { pid, source: io::Error::last_os_error() });
        }
        let creation_time = (u64::from(created.dwHighDateTime) << 32) | u64::from(created.dwLowDateTime);
        Ok(Self { pid, image, creation_time, writable: write, handle })
    }

    pub fn attach_ae(pid: u32, write: bool) -> Result<Self> {
        let process = Self::open(pid, write)?;
        if !image_matches(&process.image, "AfterFX.exe") { return Err(Error::NotAe); }
        Ok(process)
    }

    pub fn pid(&self) -> u32 { self.pid }

    pub fn image(&self) -> &Path { &self.image }

    pub fn creation_time(&self) -> u64 { self.creation_time }

    pub fn writable(&self) -> bool { self.writable }

    pub fn ensure_alive(&self) -> Result<()> {
        let mut code = 0u32;
        if unsafe { GetExitCodeProcess(self.handle.0, &mut code) } == 0 || code != STILL_ACTIVE as u32 {
            return Err(Error::NotAlive);
        }
        Ok(())
    }

    pub fn read(&self, address: u64, size: usize) -> Result<Vec<u8>> {
        if size > MAX_READ { return Err(Error::ReadRejected("读取长度超出上限")); }
        let mut data = vec![0; size];
        self.read_into(address, &mut data)?;
        Ok(data)
    }

    pub(crate) fn read_into(&self, address: u64, data: &mut [u8]) -> Result<()> {
        let size = data.len();
        if size == 0 { return Ok(()); }
        check_range(address, size)?;
        let mut got = 0;
        let ok = unsafe {
            ReadProcessMemory(self.handle.0, address as *const c_void, data.as_mut_ptr().cast(), size, &mut got)
        };
        if ok == 0 || got != size {
            return Err(Error::Read { address, size });
        }
        Ok(())
    }

    pub fn read_u64(&self, address: u64) -> Result<u64> {
        let mut raw = [0; 8];
        self.read_into(address, &mut raw)?;
        Ok(u64::from_le_bytes(raw))
    }

    pub(crate) fn read_vector(&self, address: u64) -> Result<(u64, u64)> {
        let mut raw = [0; 16];
        self.read_into(address, &mut raw)?;
        let [begin, end] = raw.as_chunks::<8>().0 else { unreachable!() };
        Ok((u64::from_le_bytes(*begin), u64::from_le_bytes(*end)))
    }

    pub fn region_at(&self, address: u64) -> Option<Region> {
        let mut info = MEMORY_BASIC_INFORMATION::default();
        let written = unsafe {
            VirtualQueryEx(self.handle.0, address as *const c_void, &mut info, size_of::<MEMORY_BASIC_INFORMATION>())
        };
        (written != 0).then_some(Region {
            base: info.BaseAddress as u64,
            size: info.RegionSize,
            state: info.State,
            protect: info.Protect,
            kind: info.Type,
        })
    }

    pub fn regions(&self) -> Vec<Region> {
        let mut out = Vec::new();
        let mut address = 0u64;
        while address < MAX_USER_ADDRESS {
            let Some(region) = self.region_at(address) else { break; };
            if region.size == 0 { break; }
            let next = region.end();
            out.push(region);
            if next <= address || out.len() >= 1_000_000 { break; }
            address = next;
        }
        out
    }

    pub fn write_exact(&self, address: u64, data: &[u8]) -> Result<()> {
        self.write_checked(address, data, true)
    }

    /// Some TDB display caches live in mapped pages. Their slots are validated by LiveSession.
    pub fn write_committed(&self, address: u64, data: &[u8]) -> Result<()> {
        self.write_checked(address, data, false)
    }

    fn write_checked(&self, address: u64, data: &[u8], private_only: bool) -> Result<()> {
        if !self.writable { return Err(Error::WriteRejected("进程未以可写方式打开")); }
        if data.is_empty() || data.len() > (1 << 20) {
            return Err(Error::WriteRejected("写入长度不在允许范围"));
        }
        check_range(address, data.len())?;
        let Some(region) = self.region_at(address) else {
            return Err(Error::WriteRejected("目标地址不可查询"));
        };
        if region.state != MEM_COMMIT {
            return Err(Error::WriteRejected("目标不是 committed 页"));
        }
        if private_only && region.kind != MEM_PRIVATE {
            return Err(Error::WriteRejected("目标不是 MEM_PRIVATE committed 页"));
        }
        if !region.writable() {
            return Err(Error::WriteRejected("目标页不可写或是 PAGE_GUARD"));
        }
        if address.saturating_add(data.len() as u64) > region.end() {
            return Err(Error::WriteRejected("写入跨页；拒绝分配或越界"));
        }
        let mut written = 0usize;
        let ok = unsafe {
            WriteProcessMemory(self.handle.0, address as *const c_void, data.as_ptr().cast(), data.len(), &mut written)
        };
        if ok == 0 || written != data.len() {
            return Err(Error::Write {
                address, size: data.len(), reason: io::Error::last_os_error().to_string(),
            });
        }
        if self.read(address, data.len())? != data {
            return Err(Error::ReadbackMismatch(address));
        }
        Ok(())
    }

    /// Name-field write from the legacy engine: at most 48 bytes, read back.
    pub fn write_name(&self, address: u64, data: &[u8]) -> Result<()> {
        if !(1..=48).contains(&data.len()) {
            return Err(Error::WriteRejected("拒绝超出名称字段范围的写入"));
        }
        self.write_exact(address, data)
    }

    pub fn modules(&self) -> Result<Vec<Module>> {
        let mut handles: Vec<HANDLE> = vec![ptr::null_mut(); 1024];
        let mut needed = 0u32;
        loop {
            let bytes = (handles.len() * size_of::<HANDLE>()) as u32;
            let ok = unsafe {
                K32EnumProcessModulesEx(self.handle.0, handles.as_mut_ptr(), bytes, &mut needed, LIST_MODULES_ALL)
            };
            if ok == 0 { return Err(Error::Modules(io::Error::last_os_error())); }
            let count = needed as usize / size_of::<HANDLE>();
            if count <= handles.len() {
                handles.truncate(count);
                break;
            }
            if count > 100_000 {
                return Err(Error::Modules(io::Error::new(io::ErrorKind::InvalidData, "模块数量异常")));
            }
            handles.resize(count, ptr::null_mut());
        }
        let mut modules = Vec::with_capacity(handles.len());
        let mut name = vec![0u16; 32768];
        for base in handles {
            let length = unsafe {
                K32GetModuleFileNameExW(self.handle.0, base, name.as_mut_ptr(), name.len() as u32)
            };
            if length == 0 { continue; }
            let path = PathBuf::from(OsString::from_wide(&name[..length as usize]));
            let name = path.file_name().unwrap_or_default().to_string_lossy().into_owned();
            modules.push(Module { base: base as u64, name, path });
        }
        Ok(modules)
    }

    pub fn module(&self, name: &str) -> Result<Option<Module>> {
        Ok(self.modules()?.into_iter().find(|module| module.name.eq_ignore_ascii_case(name)))
    }
}

fn check_range(address: u64, size: usize) -> Result<()> {
    if address == 0 || address.saturating_add(size as u64) > MAX_USER_ADDRESS {
        return Err(Error::InvalidAddress(address));
    }
    Ok(())
}

pub use std::process::id as own_pid;
pub use aelocalizer_platform::hosts::file_version;

pub fn elevated(pid: u32) -> Option<bool> {
    let handle = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid) };
    if handle.is_null() { return None; }
    let handle = OwnedHandle(handle);
    let mut token: HANDLE = ptr::null_mut();
    if unsafe { OpenProcessToken(handle.0, TOKEN_QUERY, &mut token) } == 0 {
        return None;
    }
    let token = OwnedHandle(token);
    let mut elevation = TOKEN_ELEVATION { TokenIsElevated: 0 };
    let mut returned = 0u32;
    let ok = unsafe {
        GetTokenInformation(
            token.0,
            TokenElevation,
            (&mut elevation as *mut TOKEN_ELEVATION).cast(),
            size_of::<TOKEN_ELEVATION>() as u32,
            &mut returned,
        )
    };
    (ok != 0).then_some(elevation.TokenIsElevated != 0)
}

pub fn elevation_mismatch(pid: u32) -> Option<String> {
    let host = elevated(pid)?;
    let own = elevated(own_pid())?;
    if host == own { return None; }
    let side = |value| if value { "以管理员身份运行" } else { "普通权限" };
    Some(format!(
        "AE 与本程序的管理员权限不同（AE：{}，本程序：{}），Windows 可能拦截操作。请让两者用相同权限运行（建议都不要「以管理员身份运行」）后重试",
        side(host),
        side(own)
    ))
}

pub fn digest_file(path: &Path) -> io::Result<String> {
    hash_reader(File::open(path)?)
}

fn hash_reader(mut file: File) -> io::Result<String> {
    let mut hasher = Sha256::new();
    io::copy(&mut file, &mut hasher)?;
    Ok(hex::encode(hasher.finalize()))
}

/// Keep the verified file open without sharing write or delete access.
/// The launch path must still resolve to that file on the same volume.
pub struct PinnedDigest {
    file: File,
    digest: String,
}

impl PinnedDigest {
    pub fn read(path: &Path) -> io::Result<Self> {
        use std::os::windows::fs::OpenOptionsExt;
        use windows_sys::Win32::Storage::FileSystem::FILE_SHARE_READ;
        let file = File::options().read(true).share_mode(FILE_SHARE_READ).open(path)?;
        let digest = hash_reader(file.try_clone()?)?;
        Ok(Self { file, digest })
    }

    pub fn for_path(&self, path: &Path) -> io::Result<&str> {
        if file_identity(&self.file)? != file_identity(&File::open(path)?)? {
            return Err(io::Error::other("引擎路径指向的文件已变化"));
        }
        Ok(&self.digest)
    }
}

fn file_identity(file: &File) -> io::Result<(u64, [u8; 16])> {
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::Storage::FileSystem::{FILE_ID_INFO, FileIdInfo, GetFileInformationByHandleEx};
    let mut id = FILE_ID_INFO::default();
    // The handle is owned by file and the buffer has the exact size of FILE_ID_INFO.
    if unsafe { GetFileInformationByHandleEx(file.as_raw_handle(), FileIdInfo,
        (&mut id as *mut FILE_ID_INFO).cast(), size_of::<FILE_ID_INFO>() as u32) } == 0 {
        return Err(io::Error::last_os_error());
    }
    if id.FileId.Identifier == [0; 16] {
        return Err(io::Error::other("无法确认文件标识"));
    }
    Ok((id.VolumeSerialNumber, id.FileId.Identifier))
}

/// Metadata for a cached plug-in name. This is not a file digest.
#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct PluginStamp {
    identity: (u64, [u8; 16]),
    size: u64,
    written: i64,
    changed: i64,
}

impl PluginStamp {
    pub fn read(file: &File) -> io::Result<Self> {
        use std::os::windows::io::AsRawHandle;
        use windows_sys::Win32::Storage::FileSystem::{FILE_BASIC_INFO, FileBasicInfo, GetFileInformationByHandleEx};
        let mut data = FILE_BASIC_INFO::default();
        // ChangeTime also tracks an in-place edit followed by resetting LastWriteTime.
        if unsafe { GetFileInformationByHandleEx(file.as_raw_handle(), FileBasicInfo,
            (&mut data as *mut FILE_BASIC_INFO).cast(), size_of::<FILE_BASIC_INFO>() as u32) } == 0 {
            return Err(io::Error::last_os_error());
        }
        if data.ChangeTime == 0 { return Err(io::Error::other("插件文件未提供变更时间")) }
        Ok(Self { identity: file_identity(file)?, size: file.metadata()?.len(),
            written: data.LastWriteTime, changed: data.ChangeTime })
    }
}

#[cfg(test)]
mod pinned_tests {
    use super::*;

    #[test]
    fn file_replacement_and_writes_cannot_reuse_the_pinned_digest() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("a");
        let peer = root.path().join("b");
        std::fs::write(&path, b"first").unwrap();
        std::fs::write(&peer, b"other").unwrap();
        let digest = PinnedDigest::read(&path).unwrap();
        assert_eq!(digest.for_path(&path).unwrap(), digest_file(&path).unwrap());
        assert!(digest.for_path(&peer).is_err());
        assert!(std::fs::write(&path, b"other").is_err());
        assert!(std::fs::rename(&peer, &path).is_err());
        drop(digest);
        std::fs::write(&path, b"other").unwrap();
        assert_eq!(digest_file(&path).unwrap(), digest_file(&peer).unwrap());
    }
}

pub fn ansi_code_page() -> u32 {
    unsafe { GetACP() }
}

fn image_matches(path: &Path, expected: &str) -> bool {
    path.file_name().and_then(OsStr::to_str).is_some_and(|name| name.eq_ignore_ascii_case(expected))
}
