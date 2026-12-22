//! Minimal read-only Win32 process access for the E3.7a scanner.
//!
//! This module intentionally has no write API. It opens AE with
//! `PROCESS_QUERY_INFORMATION | PROCESS_VM_READ` and only exposes reads,
//! module enumeration and VirtualQueryEx metadata.

use std::{
    collections::HashMap,
    ffi::{OsStr, OsString, c_void},
    io,
    mem::size_of,
    os::windows::{
        ffi::OsStringExt,
        io::{AsHandle, AsRawHandle, BorrowedHandle, FromRawHandle, OwnedHandle},
    },
    path::{Path, PathBuf},
    ptr,
};

use sha2::{Digest, Sha256};
use windows_sys::Win32::{
    Foundation::{ERROR_NO_MORE_FILES, FILETIME, HANDLE, INVALID_HANDLE_VALUE},
    System::{
        Diagnostics::Debug::ReadProcessMemory,
        Diagnostics::ToolHelp::{
            CreateToolhelp32Snapshot, MODULEENTRY32W, Module32FirstW, Module32NextW, TH32CS_SNAPMODULE,
        },
        Memory::{MEMORY_BASIC_INFORMATION, VirtualQueryEx},
        ProcessStatus::{K32EnumProcessModulesEx, K32GetModuleFileNameExW, LIST_MODULES_ALL},
        Threading::{
            GetProcessId, GetProcessTimes, OpenProcess, PROCESS_QUERY_INFORMATION, PROCESS_VM_READ,
            QueryFullProcessImageNameW,
        },
    },
};

pub const MAX_USER_ADDRESS: u64 = 0x7FFF_FFFF_FFFF;
const MAX_READ: usize = 64 << 20;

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
    pub fn is_popup_storage(&self) -> bool {
        self.state == crate::read::MEM_COMMIT && self.kind == crate::read::MEM_PRIVATE
            && self.protect == crate::read::PAGE_READWRITE
    }

    pub fn end(&self) -> u64 {
        self.base.saturating_add(self.size as u64)
    }
}

pub struct Process {
    pid: u32,
    image: PathBuf,
    creation_time: u64,
    handle: OwnedHandle,
}

impl AsHandle for Process {
    fn as_handle(&self) -> BorrowedHandle<'_> {
        self.handle.as_handle()
    }
}

impl Process {
    /// Opens an AfterFX.exe process with read-only access.
    pub fn attach_ae(pid: u32) -> io::Result<Self> {
        let handle = unsafe { OpenProcess(PROCESS_QUERY_INFORMATION | PROCESS_VM_READ, 0, pid) };
        if handle.is_null() {
            return Err(io::Error::last_os_error());
        }
        Self::from_handle(unsafe { OwnedHandle::from_raw_handle(handle) })
    }

    /// Derive the process identity from the very handle used for reads.
    pub fn from_handle(handle: OwnedHandle) -> io::Result<Self> {
        let pid = unsafe { GetProcessId(handle.as_raw_handle()) };
        if pid == 0 { return Err(io::Error::last_os_error()) }
        let mut name = vec![0u16; 32768];
        let mut size = name.len() as u32;
        if unsafe {
            QueryFullProcessImageNameW(handle.as_raw_handle(), 0, name.as_mut_ptr(), &mut size)
        } == 0
        {
            return Err(io::Error::last_os_error());
        }
        let image = PathBuf::from(OsString::from_wide(&name[..size as usize]));
        if !image
            .file_name()
            .and_then(OsStr::to_str)
            .is_some_and(|name| name.eq_ignore_ascii_case("AfterFX.exe"))
        {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "目标不是 AfterFX.exe",
            ));
        }
        let [mut created, mut exited, mut kernel, mut user] = [FILETIME::default(); 4];
        if unsafe { GetProcessTimes(handle.as_raw_handle(), &mut created, &mut exited, &mut kernel, &mut user) } == 0 {
            return Err(io::Error::last_os_error());
        }
        let creation_time =
            (u64::from(created.dwHighDateTime) << 32) | u64::from(created.dwLowDateTime);
        Ok(Self {
            pid,
            image,
            creation_time,
            handle,
        })
    }

    pub fn pid(&self) -> u32 {
        self.pid
    }

    pub fn image(&self) -> &Path {
        &self.image
    }

    pub fn creation_time(&self) -> u64 {
        self.creation_time
    }

    pub fn read(&self, address: u64, size: usize) -> io::Result<Vec<u8>> {
        Self::validate_read(address, size)?;
        let mut data = vec![0u8; size];
        self.read_validated(address, &mut data)?;
        Ok(data)
    }

    pub fn read_into(&self, address: u64, data: &mut [u8]) -> io::Result<()> {
        Self::validate_read(address, data.len())?;
        self.read_validated(address, data)
    }

    fn validate_read(address: u64, size: usize) -> io::Result<()> {
        if size == 0 {
            return Ok(());
        }
        if size > MAX_READ {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "读取长度超出上限",
            ));
        }
        if address == 0
            || address.saturating_add(size as u64) > MAX_USER_ADDRESS
        {
            return Err(io::Error::new(io::ErrorKind::InvalidInput, "非法读取地址"));
        }
        Ok(())
    }

    fn read_validated(&self, address: u64, data: &mut [u8]) -> io::Result<()> {
        if data.is_empty() {
            return Ok(());
        }
        let mut got = 0usize;
        let ok = unsafe {
            ReadProcessMemory(
                self.handle.as_raw_handle(),
                address as *const c_void,
                data.as_mut_ptr().cast(),
                data.len(),
                &mut got,
            )
        };
        if ok == 0 {
            return Err(io::Error::last_os_error());
        }
        if got != data.len() {
            return Err(io::ErrorKind::UnexpectedEof.into());
        }
        Ok(())
    }

    fn query_region(&self, address: u64) -> Option<(Region, u64)> {
        let mut info: MEMORY_BASIC_INFORMATION = unsafe { std::mem::zeroed() };
        let written = unsafe {
            VirtualQueryEx(
                self.handle.as_raw_handle(),
                address as *const c_void,
                &mut info,
                size_of::<MEMORY_BASIC_INFORMATION>(),
            )
        };
        (written != 0).then_some((Region {
            base: info.BaseAddress as u64,
            size: info.RegionSize,
            state: info.State,
            protect: info.Protect,
            kind: info.Type,
        }, info.AllocationBase as u64))
    }

    pub fn region_at(&self, address: u64) -> Option<Region> {
        self.query_region(address).map(|(region, _)| region)
    }

    pub fn regions(&self) -> Vec<Region> {
        self.allocated_regions().into_iter().map(|(region, _)| region).collect()
    }

    pub(crate) fn allocated_regions(&self) -> Vec<(Region, u64)> {
        let mut out = Vec::new();
        let mut address = 0u64;
        while address < MAX_USER_ADDRESS {
            let Some((region, allocation)) = self.query_region(address) else {
                break;
            };
            if region.size == 0 {
                break;
            }
            let next = region.end();
            out.push((region, allocation));
            if next <= address || out.len() >= 1_000_000 {
                break;
            }
            address = next;
        }
        out
    }

    pub fn modules(&self) -> io::Result<Vec<Module>> {
        let mut handles: Vec<HANDLE> = vec![ptr::null_mut(); 1024];
        let mut needed = 0u32;
        loop {
            let bytes = (handles.len() * size_of::<HANDLE>()) as u32;
            let ok = unsafe {
                K32EnumProcessModulesEx(
                    self.handle.as_raw_handle(),
                    handles.as_mut_ptr(),
                    bytes,
                    &mut needed,
                    LIST_MODULES_ALL,
                )
            };
            if ok == 0 {
                return Err(io::Error::last_os_error());
            }
            let count = needed as usize / size_of::<HANDLE>();
            if count <= handles.len() {
                handles.truncate(count);
                break;
            }
            if count > 100_000 {
                return Err(io::Error::new(io::ErrorKind::InvalidData, "模块数量异常"));
            }
            handles.resize(count, ptr::null_mut());
        }
        // Resolve ordinary plug-in paths in one pass. The original process
        // handle remains authoritative for the base list, AE binaries,
        // truncated paths and modules loaded while the snapshot was taken.
        let mut paths = match module_paths(self.pid) {
            Ok(paths) => paths,
            Err(error) => {
                eprintln!("Module snapshot unavailable, querying individual paths: {error}");
                HashMap::new()
            }
        };
        let mut modules = Vec::with_capacity(handles.len());
        let mut name = vec![0u16; 32768];
        for base in handles {
            if let Some(module) = paths.remove(&(base as u64)) {
                modules.push(module);
                continue;
            }
            let length = unsafe {
                K32GetModuleFileNameExW(
                    self.handle.as_raw_handle(),
                    base,
                    name.as_mut_ptr(),
                    name.len() as u32,
                )
            };
            if length == 0 {
                return Err(io::Error::last_os_error());
            }
            if length as usize == name.len() {
                return Err(io::Error::new(io::ErrorKind::InvalidData, "模块路径被截断"));
            }
            let path = PathBuf::from(OsString::from_wide(&name[..length as usize]));
            let module_name = path
                .file_name()
                .and_then(OsStr::to_str)
                .unwrap_or_default()
                .to_owned();
            modules.push(Module {
                base: base as usize as u64,
                name: module_name,
                path,
            });
        }
        Ok(modules)
    }
}

fn module_paths(pid: u32) -> io::Result<HashMap<u64, Module>> {
    let handle = unsafe { CreateToolhelp32Snapshot(TH32CS_SNAPMODULE, pid) };
    if handle == INVALID_HANDLE_VALUE { return Err(io::Error::last_os_error()) }
    let snapshot = unsafe { OwnedHandle::from_raw_handle(handle) };
    let mut entry = MODULEENTRY32W { dwSize: size_of::<MODULEENTRY32W>() as u32, ..Default::default() };
    if unsafe { Module32FirstW(snapshot.as_raw_handle(), &mut entry) } == 0 {
        return Err(io::Error::last_os_error());
    }
    let mut paths = HashMap::new();
    loop {
        let path = &entry.szExePath;
        if let Some(len) = path.iter().position(|&v| v == 0).filter(|&n| n > 0 && n + 1 < path.len()) {
            let path = PathBuf::from(OsString::from_wide(&path[..len]));
            if let Some(name) = path.file_name().and_then(OsStr::to_str)
                && !["flt.dll", "tdb.dll", "afterfxlib.dll", "mediafoundation.dll"].iter()
                    .any(|checked| name.eq_ignore_ascii_case(checked))
            {
                let base = entry.modBaseAddr as u64;
                paths.insert(base, Module { base, name: name.to_owned(), path });
            }
        }
        if unsafe { Module32NextW(snapshot.as_raw_handle(), &mut entry) } == 0 {
            let error = io::Error::last_os_error();
            if error.raw_os_error() == Some(ERROR_NO_MORE_FILES as i32) { break }
            return Err(error);
        }
    }
    Ok(paths)
}

pub fn digest_file(path: &Path) -> io::Result<String> {
    let mut file = std::fs::File::open(path)?;
    let mut hasher = Sha256::new();
    io::copy(&mut file, &mut hasher)?;
    Ok(hex::encode(hasher.finalize()))
}

// Keep one immutable copy of the build image per scanner session. A time
// stamp or a file length alone cannot prove equality. Read the whole file
// again, including EOF, before reusing the digest of identical bytes.
pub(crate) struct ModuleImage {
    data: Vec<u8>,
    pub digest: String,
}

impl std::fmt::Debug for ModuleImage {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ModuleImage").field("size", &self.data.len()).field("digest", &self.digest).finish()
    }
}

impl ModuleImage {
    fn matches(&self, source: &mut impl io::Read) -> io::Result<bool> {
        let mut buffer = vec![0; 256 * 1024];
        for chunk in self.data.chunks(buffer.len()) {
            let part = &mut buffer[..chunk.len()];
            source.read_exact(part)?;
            if part != chunk { return Ok(false) }
        }
        Ok(source.read(&mut buffer[..1])? == 0)
    }

    pub fn verified(
        path: &Path, previous: Option<&std::sync::Arc<Self>>,
    ) -> io::Result<(String, Option<std::sync::Arc<Self>>)> {
        use std::io::{Read, Seek};
        let mut file = std::fs::File::open(path)?;
        let len = file.metadata()?.len();
        if len > 64 * 1024 * 1024 {
            return digest_file(path).map(|sha| (sha, None));
        }
        if let Some(old) = previous.filter(|old| old.data.len() as u64 == len) {
            if old.matches(&mut file)? { return Ok((old.digest.clone(), Some(old.clone()))) }
            file.rewind()?;
        }
        let mut data = Vec::with_capacity(len as usize);
        file.read_to_end(&mut data)?;
        let digest = hex::encode(Sha256::digest(&data));
        Ok((digest.clone(), Some(std::sync::Arc::new(Self { data, digest }))))
    }
}

#[cfg(test)]
mod image_tests {
    use super::*;

    #[test]
    fn equal_size_is_not_an_image_verification() {
        let mut bytes = vec![0x7f; 2 * 256 * 1024 + 19];
        let image = ModuleImage { data: bytes.clone(), digest: hex::encode(Sha256::digest(&bytes)) };
        assert!(image.matches(&mut bytes.as_slice()).unwrap());
        for offset in [0, 256 * 1024, bytes.len() - 1] {
            bytes[offset] ^= 1;
            assert!(!image.matches(&mut bytes.as_slice()).unwrap());
            bytes[offset] ^= 1;
        }
        assert!(image.matches(&mut &bytes[..bytes.len() - 1]).is_err());
        bytes.push(0);
        assert!(!image.matches(&mut bytes.as_slice()).unwrap());
    }
}
