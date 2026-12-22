#[path = "../../src/storage.rs"]
mod storage;
pub(crate) use storage::{atomic_write, lock_file, read_json, read_optional, staged_file};

use sha2::{Digest, Sha256};
use std::{fs::File, io};

pub(crate) fn file_digest(file: &mut File) -> io::Result<Sha256> {
    let mut hash = Sha256::new();
    io::copy(file, &mut hash)?;
    Ok(hash)
}

#[cfg(windows)]
pub(crate) fn wide(text: impl AsRef<std::ffi::OsStr>) -> Vec<u16> {
    use std::os::windows::ffi::OsStrExt;
    text.as_ref().encode_wide().chain([0]).collect()
}
