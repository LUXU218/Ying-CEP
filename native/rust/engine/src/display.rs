//! MSVC `std::wstring` display-name caches inside AE parameter streams.
//!
//! The engine rewrites only the display cache and synchronises `_Mysize`;
//! it never renames registry entries or patches code.

use crate::{Error, Result, text, win::Process};

pub const HEAD_SIZE: usize = 0x20;
pub const SIZE_OFFSET: u64 = 0x10;
pub const CAPACITY_OFFSET: u64 = 0x18;
pub const INLINE_CAPACITY: u64 = 7;
pub const MAX_NAME_UNITS: u64 = 512;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct DisplayHead {
    pub buffer: u64,
    pub size: u64,
    pub capacity: u64,
}

impl DisplayHead {
    pub fn inline(&self) -> bool { self.capacity <= INLINE_CAPACITY }

    pub(crate) fn slot_capacity(&self) -> u64 {
        if self.inline() { self.capacity } else { (self.capacity - 1).min(MAX_NAME_UNITS) }
    }
}

fn head_address(stream: u64, offset: u64) -> Result<u64> {
    stream.checked_add(offset).ok_or(Error::InvalidAddress(stream))
}

pub fn read_head(process: &Process, stream: u64, offset: u64) -> Result<DisplayHead> {
    let mut raw = [0; HEAD_SIZE];
    process.read_into(head_address(stream, offset)?, &mut raw)?;
    let field = |index| u64::from_le_bytes(raw[index..index + 8].try_into().expect("u64 field"));
    Ok(DisplayHead {
        buffer: field(0),
        size: field(SIZE_OFFSET as usize),
        capacity: field(CAPACITY_OFFSET as usize),
    })
}

pub fn read_display(process: &Process, stream: u64, offset: u64) -> Result<String> {
    let head = read_head(process, stream, offset)?;
    read_text(process, head_address(stream, offset)?, head)
}

pub(crate) fn read_text(process: &Process, address: u64, head: DisplayHead) -> Result<String> {
    if head.size == 0 || head.size > MAX_NAME_UNITS { return Ok(String::new()); }
    if head.capacity > 4096 || head.size > head.capacity {
        return Err(Error::Message("显示名缓存参数异常，已停止".into()));
    }
    let target = if head.inline() { address } else { head.buffer };
    let mut buffer = [0; MAX_NAME_UNITS as usize * 2];
    let bytes = &mut buffer[..head.size as usize * 2];
    process.read_into(target, bytes)?;
    Ok(text::decode_utf16le(bytes))
}

pub fn write_display(process: &Process, stream: u64, offset: u64, value: &str) -> Result<()> {
    write_cache(process, stream, offset, value, None)
}

/// Recheck capacity immediately before writing. AE may have replaced a scanned buffer.
pub(crate) fn write_cache(process: &Process, stream: u64, offset: u64, value: &str,
    slot: Option<&crate::Slot>) -> Result<()>
{
    let head = read_head(process, stream, offset)?;
    if value.is_empty() { return Err(Error::WriteRejected("译名不能为空")); }
    let mut payload = Vec::with_capacity(value.len() * 2 + 2);
    payload.extend(value.encode_utf16().flat_map(u16::to_le_bytes));
    let size = (payload.len() / 2) as u64;
    let available = slot.map_or(head.capacity, |s| s.capacity.min(head.slot_capacity()));
    if size > available {
        return Err(Error::WriteRejected("译名超出显示容量"));
    }
    if slot.is_some_and(|s| s.inline != head.inline()) {
        return Err(Error::WriteRejected("显示名缓存布局已变化"));
    }
    payload.extend_from_slice(&[0, 0]);
    let address = head_address(stream, offset)?;
    let target = if head.inline() { address } else { head.buffer };
    let write = if slot.is_some() { Process::write_committed } else { Process::write_exact };
    write(process, target, &payload)?;
    write(process, address + SIZE_OFFSET, &size.to_le_bytes())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::win::{Process, own_pid};

    fn put_u64(block: &mut [u8], offset: usize, value: u64) {
        block[offset..offset + 8].copy_from_slice(&value.to_le_bytes());
    }

    #[test]
    fn reads_and_writes_inline_display_names() {
        let mut head = vec![0u8; HEAD_SIZE];
        for (index, unit) in "Blur".encode_utf16().enumerate() {
            head[index * 2..index * 2 + 2].copy_from_slice(&unit.to_le_bytes());
        }
        put_u64(&mut head, 0x10, 4);
        put_u64(&mut head, 0x18, 7);
        let process = Process::open(own_pid(), true).unwrap();
        let address = head.as_ptr() as u64;
        assert_eq!(read_display(&process, address, 0).unwrap(), "Blur");
        write_display(&process, address, 0, "模糊").unwrap();
        assert_eq!(read_display(&process, address, 0).unwrap(), "模糊");
        assert_eq!(u64::from_le_bytes(head[0x10..0x18].try_into().unwrap()), 2);
    }

    #[test]
    fn reads_and_writes_heap_display_names() {
        let mut buffer: Vec<u16> = "Glow\0".encode_utf16().collect();
        buffer.resize(16, 0);
        let mut head = vec![0u8; HEAD_SIZE];
        put_u64(&mut head, 0, buffer.as_ptr() as u64);
        put_u64(&mut head, 0x10, 4);
        put_u64(&mut head, 0x18, 8);
        let process = Process::open(own_pid(), true).unwrap();
        let address = head.as_ptr() as u64;
        assert_eq!(read_display(&process, address, 0).unwrap(), "Glow");
        write_display(&process, address, 0, "辉光").unwrap();
        assert_eq!(read_display(&process, address, 0).unwrap(), "辉光");
    }

    #[test]
    fn rejects_names_longer_than_the_cache() {
        let mut head = vec![0u8; HEAD_SIZE];
        put_u64(&mut head, 0x18, 2);
        let process = Process::open(own_pid(), true).unwrap();
        let address = head.as_ptr() as u64;
        let error = write_display(&process, address, 0, "超出容量").unwrap_err();
        assert!(error.to_string().contains("显示容量"));
    }
}
