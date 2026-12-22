//! The scanner owns process identification and reads. Only this module requests write access.

use std::{
    io, os::windows::io::{AsHandle, AsRawHandle, FromRawHandle, OwnedHandle}, path::Path,
};
use windows_sys::Win32::{
    Globalization::GetACP,
    System::{
        Diagnostics::Debug::WriteProcessMemory,
        Threading::{OpenProcess, PROCESS_QUERY_INFORMATION, PROCESS_VM_OPERATION, PROCESS_VM_READ, PROCESS_VM_WRITE},
    },
};
use aelocalizer_popup_scan::Process as Reader;
pub use aelocalizer_popup_scan::{Module, Region, MAX_USER_ADDRESS, MEM_COMMIT, MEM_PRIVATE, PAGE_READWRITE, PAGE_GUARD};

const MAX_WRITE: usize = 1 << 20;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum WriteResult {
    Complete,
    Failed,
    Partial,
    Unknown,
}

impl WriteResult {
    pub fn label(self) -> &'static str {
        match self {
            Self::Complete => "complete",
            Self::Failed => "failed",
            Self::Partial => "partial",
            Self::Unknown => "unknown",
        }
    }
}

#[derive(Clone, Debug)]
pub struct WriteAttempt {
    pub result: WriteResult,
    pub written: usize,
    pub detail: String,
}

impl WriteAttempt {
    pub fn complete(written: usize) -> Self {
        Self { result: WriteResult::Complete, written, detail: String::new() }
    }

    pub fn failed(detail: impl Into<String>) -> Self {
        Self { result: WriteResult::Failed, written: 0, detail: detail.into() }
    }

    pub fn partial(written: usize, detail: impl Into<String>) -> Self {
        Self { result: WriteResult::Partial, written, detail: detail.into() }
    }

    pub fn unknown(written: usize, detail: impl Into<String>) -> Self {
        Self { result: WriteResult::Unknown, written, detail: detail.into() }
    }

    pub fn describe(&self) -> String {
        format!(
            "result={} written={} detail={}",
            self.result.label(),
            self.written,
            self.detail
        )
    }
}

pub struct Process(Reader);

impl Process {
    pub fn attach_ae_read(pid: u32) -> io::Result<Self> {
        Reader::attach_ae(pid).map(Self)
    }

    pub fn attach_ae_write(pid: u32) -> io::Result<Self> {
        let rights = PROCESS_QUERY_INFORMATION | PROCESS_VM_READ | PROCESS_VM_WRITE | PROCESS_VM_OPERATION;
        let raw = unsafe { OpenProcess(rights, 0, pid) };
        if raw.is_null() { return Err(io::Error::last_os_error()) }
        Reader::from_handle(unsafe { OwnedHandle::from_raw_handle(raw) }).map(Self)
    }

    pub fn pid(&self) -> u32 { self.0.pid() }
    pub fn image(&self) -> &Path { self.0.image() }
    pub fn creation_time(&self) -> u64 { self.0.creation_time() }
    pub fn modules(&self) -> io::Result<Vec<Module>> { self.0.modules() }
    pub fn region_at(&self, address: u64) -> Option<Region> { self.0.region_at(address) }
    pub fn read(&self, address: u64, size: usize) -> io::Result<Vec<u8>> { self.0.read(address, size) }
    pub fn read_into(&self, address: u64, bytes: &mut [u8]) -> io::Result<()> { self.0.read_into(address, bytes) }

    /// In-place write only inside one committed private PAGE_READWRITE region.
    pub fn write_exact(&self, address: u64, data: &[u8]) -> io::Result<()> {
        let attempt = self.write_attempt(address, data);
        if attempt.result == WriteResult::Complete {
            Ok(())
        } else {
            Err(io::Error::other(attempt.describe()))
        }
    }

    /// Write and report the actual Win32 outcome, including partial/unknown.
    pub fn write_attempt(&self, address: u64, data: &[u8]) -> WriteAttempt {
        if data.is_empty() || data.len() > MAX_WRITE {
            return WriteAttempt::failed("空写入或长度超出上限");
        }
        let Some(region) = self.region_at(address) else {
            return WriteAttempt::failed("目标地址未映射");
        };
        if let Err(error) = crate::check_region(&region, address, data.len()) {
            return WriteAttempt::failed(error.to_string());
        }
        let mut got = 0usize;
        let ok = unsafe {
            WriteProcessMemory(
                self.0.as_handle().as_raw_handle(),
                address as *const _,
                data.as_ptr().cast(),
                data.len(),
                &mut got,
            )
        };
        if ok == 0 || got != data.len() {
            let error = io::Error::last_os_error();
            let detail = format!("WriteProcessMemory: {error}");
            return if got == 0 { WriteAttempt::failed(detail) } else { WriteAttempt::partial(got, detail) };
        }
        match self.read(address, data.len()) {
            Ok(readback) if readback == data => WriteAttempt::complete(got),
            Ok(readback) => WriteAttempt::unknown(got, format!(
                "写入后回读不一致: expected={} actual={}", hex::encode(data), hex::encode(readback)
            )),
            Err(error) => WriteAttempt::unknown(got, format!("写入后回读失败: {error}")),
        }
    }
}

pub fn system_acp() -> u32 {
    unsafe { GetACP() }
}
