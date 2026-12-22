//! Read-only memory surface and bounded readers shared by discovery and records.

use std::io;

use crate::{
    Result, ScanError,
    host::{MAX_USER_ADDRESS, Process, Region},
};

pub const MEM_COMMIT: u32 = 0x1000;
pub const MEM_PRIVATE: u32 = 0x20000;
pub const PAGE_READWRITE: u32 = 0x04;
pub const PAGE_GUARD: u32 = 0x100;
pub(crate) const MAX_STREAMS: usize = 8192;
pub(crate) const BLOCK: usize = 4 * 1024 * 1024;
const PARADE_HEADER_WORDS: usize = 5;
pub(crate) const PARADE_SCAN_OVERLAP: usize = PARADE_HEADER_WORDS * 8 - 1;

/// Minimal read-only surface required by the discovery layer.
///
/// Implementations must not expose write operations. Production uses
/// [`Process`] (opened with `PROCESS_VM_READ`); tests use an isolated map.
pub trait ReadOnlyMemory {
    fn read(&self, address: u64, size: usize) -> io::Result<Vec<u8>>;
    fn read_into(&self, address: u64, buffer: &mut [u8]) -> io::Result<()> {
        let bytes = self.read(address, buffer.len())?;
        if bytes.len() != buffer.len() {
            return Err(io::ErrorKind::UnexpectedEof.into());
        }
        buffer.copy_from_slice(&bytes);
        Ok(())
    }
    fn region_at(&self, address: u64) -> Option<Region>;
    fn regions(&self) -> Vec<Region>;
}

impl ReadOnlyMemory for Process {
    fn read(&self, address: u64, size: usize) -> io::Result<Vec<u8>> {
        Process::read(self, address, size)
    }

    fn read_into(&self, address: u64, buffer: &mut [u8]) -> io::Result<()> {
        Process::read_into(self, address, buffer)
    }

    fn region_at(&self, address: u64) -> Option<Region> {
        Process::region_at(self, address)
    }

    fn regions(&self) -> Vec<Region> {
        Process::regions(self)
    }
}

pub(crate) fn parade_parents(
    base: u64,
    data: &[u8],
    vtable: [u8; 8],
) -> impl Iterator<Item = u64> + '_ {
    let aligned_start = (8 - base % 8) as usize % 8;
    let (words, _) = data
        .get(aligned_start..)
        .unwrap_or_default()
        .as_chunks::<8>();
    // Only aligned vtable slots can begin an object. The fifth word is its
    // parent, so callers retain the rest of the header across chunk boundaries.
    words
        .windows(PARADE_HEADER_WORDS)
        .filter(move |header| header[0] == vtable)
        .map(|header| u64::from_le_bytes(header[4]))
}

pub(crate) fn read_bytes(
    memory: &dyn ReadOnlyMemory,
    address: u64,
    size: usize,
) -> Result<Vec<u8>> {
    if address == 0 || address > MAX_USER_ADDRESS {
        return Err(ScanError::Message(format!("非法读取地址 0x{address:X}")));
    }
    let data = memory.read(address, size)?;
    if data.len() != size { return Err(io::Error::from(io::ErrorKind::UnexpectedEof).into()) }
    Ok(data)
}

pub(crate) fn read_u64(memory: &dyn ReadOnlyMemory, address: u64) -> Result<u64> {
    Ok(u64::from_le_bytes(read_array(memory, address)?))
}

pub(crate) fn read_guid(memory: &dyn ReadOnlyMemory, address: u64) -> Result<[u8; 16]> {
    read_array(memory, address)
}

pub(crate) fn read_array<const N: usize>(memory: &dyn ReadOnlyMemory, address: u64) -> Result<[u8; N]> {
    if address == 0 || address > MAX_USER_ADDRESS {
        return Err(ScanError::Message(format!("非法读取地址 0x{address:X}")));
    }
    let mut bytes = [0; N];
    memory.read_into(address, &mut bytes)?;
    Ok(bytes)
}

pub(crate) fn bounded_ascii(memory: &dyn ReadOnlyMemory, address: u64) -> Result<String> {
    let mut buf = [0; 256];
    let mut used = 0;
    while used < buf.len() {
        let at = address.saturating_add(used as u64);
        let end = buf.len().min(used + 32.min(4096 - (at as usize & 4095)));
        memory.read_into(at, &mut buf[used..end])?;
        if let Some(n) = buf[used..end].iter().position(|&b| b == 0) {
            return std::str::from_utf8(&buf[..used + n]).map(str::to_owned)
                .map_err(|_| ScanError::Message("ASCII 标识不是 UTF-8".into()));
        }
        used = end;
    }
    Err(ScanError::Message("ASCII 标识未终止".into()))
}

// Read into reusable storage, never past the current page or memory region.
pub(crate) fn read_cstring(
    memory: &dyn ReadOnlyMemory, address: u64, max: usize, buf: &mut Vec<u8>,
) -> Result<bool> {
    buf.clear();
    while buf.len() < max {
        let start = buf.len();
        let at = address.saturating_add(start as u64);
        let Some(region) = memory.region_at(at).filter(|r| r.is_popup_storage()) else {
            return Ok(false);
        };
        let size = (max - start).min(4096 - (at as usize & 4095))
            .min(region.end().saturating_sub(at) as usize);
        if size == 0 { return Ok(false) }
        buf.resize(start + size, 0);
        memory.read_into(at, &mut buf[start..])?;
        if let Some(n) = buf[start..].iter().position(|&b| b == 0) {
            buf.truncate(start + n);
            return Ok(true);
        }
    }
    Ok(false)
}

pub(crate) fn decode_text(raw: &[u8], encoding: &str) -> String {
    if ["mbcs", "gbk", "gb18030"].iter().any(|name| encoding.eq_ignore_ascii_case(name)) {
        encoding_rs::GBK.decode(raw).0.into_owned()
    } else {
        String::from_utf8_lossy(raw).into_owned()
    }
}
