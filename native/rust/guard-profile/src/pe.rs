use std::{
    fs, io,
    path::{Path, PathBuf},
};

use thiserror::Error;

#[derive(Debug, Error)]
pub enum ProfileError {
    #[error("cannot read {path}: {source}")]
    Io {
        path: String,
        #[source]
        source: io::Error,
    },
    #[error(
        "unverified AE build ({module} sha256={prefix}); refusing to hook",
        prefix = .sha256.get(..16).unwrap_or(.sha256)
    )]
    Unverified { module: String, sha256: String },
    #[error("{0}")]
    Mismatch(String),
}

pub type Result<T> = std::result::Result<T, ProfileError>;

pub fn mismatch(message: impl Into<String>) -> ProfileError {
    ProfileError::Mismatch(message.into())
}

#[derive(Clone, Debug)]
pub struct Section {
    pub name: Vec<u8>,
    pub vaddr: u32,
    pub vsize: u32,
    pub rawptr: u32,
    pub rawsz: u32,
    pub(crate) characteristics: u32,
}

#[derive(Clone, Debug)]
pub struct PeImage {
    pub path: PathBuf,
    pub raw: Vec<u8>,
    pub(crate) machine: u16,
    pub image_base: u64,
    pub size_of_image: u32,
    pub export_dir: (u32, u32),
    pub import_dir: (u32, u32),
    pub exception_dir: (u32, u32),
    pub sections: Vec<Section>,
}

impl PeImage {
    pub fn open(path: impl AsRef<Path>) -> Result<Self> {
        let path = path.as_ref().to_path_buf();
        let raw = fs::read(&path).map_err(|source| ProfileError::Io {
            path: path.display().to_string(),
            source,
        })?;
        Self::parse(path, raw)
    }

    pub fn parse(path: PathBuf, raw: Vec<u8>) -> Result<Self> {
        if raw.len() < 0x40 || &raw[..2] != b"MZ" {
            return Err(mismatch(format!("not a PE image: {}", path.display())));
        }
        let e = u32_at(&raw, 0x3C)? as usize;
        if raw.get(e..e + 4) != Some(b"PE\0\0") {
            return Err(mismatch(format!("bad PE header: {}", path.display())));
        }
        let coff = e + 4;
        let machine = u16_at(&raw, coff)?;
        let nsect = u16_at(&raw, coff + 2)?;
        let optsz = u16_at(&raw, coff + 16)?;
        if optsz < 0x70 {
            return Err(mismatch(format!("bad optional header: {}", path.display())));
        }
        let opt = coff + 20;
        if u16_at(&raw, opt)? != 0x20B {
            return Err(mismatch(format!("not PE32+ (x64): {}", path.display())));
        }
        let image_base = u64_at(&raw, opt + 24)?;
        let size_of_image = u32_at(&raw, opt + 56)?;
        let count = u32_at(&raw, opt + 108)? as usize;
        let directory = |index: usize| -> Result<(u32, u32)> {
            if index >= count { return Ok((0, 0)) }
            let offset = 112 + index * 8;
            if offset + 8 > optsz as usize { return Err(mismatch("truncated PE directory")) }
            Ok((u32_at(&raw, opt + offset)?, u32_at(&raw, opt + offset + 4)?))
        };
        let start = opt + optsz as usize;
        let table = raw.get(start..start + nsect as usize * 40)
            .ok_or_else(|| mismatch("truncated PE section table"))?;
        let mut sections = Vec::with_capacity(nsect as usize);
        for header in table.chunks_exact(40) {
            let rawsz = u32_at(header, 16)?;
            sections.push(Section {
                name: header[..8].iter().copied().take_while(|&b| b != 0).collect(),
                vaddr: u32_at(header, 12)?,
                vsize: u32_at(header, 8)?.max(rawsz),
                rawptr: u32_at(header, 20)?,
                rawsz,
                characteristics: u32_at(header, 36)?,
            });
        }
        Ok(Self {
            export_dir: directory(0)?, import_dir: directory(1)?, exception_dir: directory(3)?,
            path, raw, machine, image_base, size_of_image, sections,
        })
    }

    pub(crate) fn section(&self, rva: u32) -> Option<&Section> {
        self.sections.iter().find(|s| rva >= s.vaddr && rva - s.vaddr < s.vsize)
    }

    // Virtual padding has no file bytes. Never let a read spill into the next section.
    fn file_range(&self, rva: u32) -> Result<std::ops::Range<usize>> {
        let s = self.section(rva).ok_or_else(|| mismatch(format!("rva {rva:#x} outside sections")))?;
        let start = s.rawptr as usize + (rva - s.vaddr) as usize;
        let end = (s.rawptr as usize + s.rawsz as usize).min(self.raw.len());
        if start >= end { return Err(mismatch(format!("rva {rva:#x} outside file"))) }
        Ok(start..end)
    }

    pub fn raw_offset(&self, rva: u32) -> Result<usize> {
        Ok(self.file_range(rva)?.start)
    }

    pub fn rva_of_raw(&self, off: usize) -> Result<u32> {
        for section in &self.sections {
            let start = section.rawptr as usize;
            if start <= off && off < start + section.rawsz as usize {
                return Ok(section.vaddr.wrapping_add((off - start) as u32));
            }
        }
        Err(mismatch(format!("file offset {off:#x} outside sections")))
    }

    pub fn read_rva(&self, rva: u32, n: usize) -> Result<&[u8]> {
        self.raw[self.file_range(rva)?].get(..n)
            .ok_or_else(|| mismatch(format!("rva {rva:#x} truncated")))
    }

    pub fn u16_rva(&self, rva: u32) -> Result<u16> {
        u16_at(self.read_rva(rva, 2)?, 0)
    }

    pub fn u32_rva(&self, rva: u32) -> Result<u32> {
        u32_at(self.read_rva(rva, 4)?, 0)
    }

    pub fn u64_rva(&self, rva: u32) -> Result<u64> {
        u64_at(self.read_rva(rva, 8)?, 0)
    }

    fn cstring(&self, rva: u32, limit: usize) -> Option<&[u8]> {
        let bytes = &self.raw[self.file_range(rva).ok()?];
        let len = bytes.iter().take(limit).position(|&b| b == 0)?;
        Some(&bytes[..len])
    }

    pub fn cstring_rva(&self, rva: u32, maxlen: usize) -> Option<Vec<u8>> {
        self.cstring(rva, maxlen).map(<[u8]>::to_vec)
    }

    pub fn in_image(&self, va: u64) -> bool {
        va >= self.image_base && va - self.image_base < self.size_of_image as u64
    }

    pub fn exports(&self) -> Result<Vec<(Vec<u8>, u32)>> {
        Ok(self.export_refs()?.into_iter().map(|(name, rva)| (name.to_vec(), rva)).collect())
    }

    pub(crate) fn export_refs(&self) -> Result<Vec<(&[u8], u32)>> {
        let (rva, size) = self.export_dir;
        if rva == 0 || size == 0 {
            return Ok(Vec::new());
        }
        let end = rva
            .checked_add(size)
            .filter(|end| *end <= self.size_of_image)
            .ok_or_else(|| mismatch("export directory outside image"))?;
        if end - rva < 40 {
            return Err(mismatch("truncated export directory"));
        }
        let nfuncs = self.u32_rva(rva + 20)?;
        let nnames = self.u32_rva(rva + 24)?;
        let funcs = self.u32_rva(rva + 28)?;
        let names = self.u32_rva(rva + 32)?;
        let ords = self.u32_rva(rva + 36)?;
        if nnames > 65536 || nfuncs > 65536 {
            return Err(mismatch("unreasonable export table"));
        }
        let mut out = Vec::with_capacity(nnames as usize);
        for i in 0..nnames {
            let name_rva = self.u32_rva(array_entry(names, 4 * i)?)?;
            let Some(name) = self.cstring(name_rva, 2048).filter(|s| !s.is_empty()) else { continue };
            let o = u32::from(self.u16_rva(array_entry(ords, 2 * i)?)?);
            if o >= nfuncs { continue }
            let func = self.u32_rva(array_entry(funcs, 4 * o)?)?;
            out.push((name, func));
        }
        Ok(out)
    }

    pub fn text(&self) -> Result<(&[u8], u32)> {
        let text = self.sections.iter().find(|s| s.name == b".text" && s.rawsz != 0)
            .ok_or_else(|| mismatch("no .text section"))?;
        Ok((self.read_rva(text.vaddr, text.rawsz as usize)?, text.vaddr))
    }

    pub fn rdata_blocks(&self) -> Vec<(&[u8], u32, usize)> {
        self.sections.iter()
            .filter(|s| (s.name == b".rdata" || s.name == b".data") && s.rawsz != 0)
            .filter_map(|s| {
                let start = s.rawptr as usize;
                Some((self.raw.get(start..start + s.rawsz as usize)?, s.vaddr, start))
            }).collect()
    }

    pub fn functions(&self) -> Result<Vec<RuntimeFunction>> {
        let (directory, size) = self.exception_dir;
        if directory == 0 || !(12..=4 * 1024 * 1024).contains(&size) || size % 12 != 0 {
            return Err(mismatch("no valid function table"));
        }
        let bytes = self.read_rva(directory, size as usize)?;
        Ok(bytes.as_chunks::<12>().0.iter().map(RuntimeFunction::parse).collect())
    }

    /// Match the requested decorated symbol and its NUL directly in the file.
    /// Unrelated C++ import names can be hundreds of bytes long.
    pub(crate) fn import_slot(&self, library: &[u8], symbol: &[u8]) -> Result<Option<u32>> {
        let (directory, size) = self.import_dir;
        if directory == 0 || size == 0 { return Ok(None) }
        let mut found = None;
        for index in 0..(size / 20).min(1024) {
            let descriptor = self.read_rva(array_entry(directory, index * 20)?, 20)?;
            let original = u32_at(descriptor, 0)?;
            let name_rva = u32_at(descriptor, 12)?;
            let first_thunk = u32_at(descriptor, 16)?;
            if original == 0 && name_rva == 0 && first_thunk == 0 { return Ok(found) }
            let dll = self.cstring(name_rva, 260).ok_or_else(|| mismatch("invalid import DLL"))?;
            if !dll.eq_ignore_ascii_case(library) { continue }
            let lookup = if original != 0 { original } else { first_thunk };
            for slot in 0..65536 {
                let value = self.u64_rva(array_entry(lookup, slot * 8)?)?;
                if value == 0 { break }
                if value >> 63 != 0 { continue } // ordinal
                let rva = u32::try_from(value).map_err(|_| mismatch("invalid import RVA"))?;
                if self.cstring(array_entry(rva, 2)?, symbol.len() + 1) == Some(symbol) {
                    if found.is_some() { return Err(mismatch("ambiguous imported symbol")) }
                    found = Some(array_entry(first_thunk, slot * 8)?);
                }
            }
        }
        Err(mismatch("unterminated import directory"))
    }
}

fn array_entry(base: u32, offset: u32) -> Result<u32> {
    base.checked_add(offset)
        .ok_or_else(|| mismatch("PE table entry outside address range"))
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct RuntimeFunction {
    pub start: u32,
    pub end: u32,
    pub unwind: u32,
}

impl RuntimeFunction {
    pub(crate) fn parse(bytes: &[u8; 12]) -> Self {
        let [start, end, unwind] = bytes.as_chunks::<4>().0 else { unreachable!() };
        Self {
            start: u32::from_le_bytes(*start),
            end: u32::from_le_bytes(*end),
            unwind: u32::from_le_bytes(*unwind),
        }
    }
}

fn field<const N: usize>(raw: &[u8], off: usize) -> Result<[u8; N]> {
    raw.get(off..).and_then(|tail| tail.first_chunk()).copied().ok_or_else(|| mismatch("truncated PE"))
}

fn u16_at(raw: &[u8], off: usize) -> Result<u16> {
    Ok(u16::from_le_bytes(field(raw, off)?))
}

fn u32_at(raw: &[u8], off: usize) -> Result<u32> {
    Ok(u32::from_le_bytes(field(raw, off)?))
}

fn u64_at(raw: &[u8], off: usize) -> Result<u64> {
    Ok(u64::from_le_bytes(field(raw, off)?))
}

pub fn sha256_file(path: impl AsRef<Path>) -> Result<String> {
    use sha2::{Digest, Sha256};
    let path = path.as_ref();
    let bytes = fs::read(path).map_err(|source| ProfileError::Io {
        path: path.display().to_string(),
        source,
    })?;
    Ok(format!("{:x}", Sha256::digest(&bytes)))
}
