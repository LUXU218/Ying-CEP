//! 同目录原子替换。锁文件独立于数据文件，替换数据后仍能串行化其他写入方。
#[path = "staged.rs"]
mod staged;
pub(crate) use staged::staged_file;

use std::{fs::{self, File, OpenOptions}, io, path::Path};

pub(crate) fn parent_directory(path: &Path) -> &Path {
    path.parent().filter(|p| !p.as_os_str().is_empty()).unwrap_or(Path::new("."))
}

pub(crate) fn lock_file(root: &Path, name: impl AsRef<Path>) -> io::Result<File> {
    fs::create_dir_all(root)?;
    let file = OpenOptions::new().read(true).write(true).create(true).truncate(false)
        .open(root.join(name))?;
    file.lock()?;
    Ok(file)
}

pub(crate) fn atomic_write(path: &Path, bytes: &[u8]) -> io::Result<()> {
    let dir = parent_directory(path);
    fs::create_dir_all(dir)?;
    staged_file(dir, bytes)?.persist(path)?;
    Ok(())
}

pub(crate) fn read_optional(path: &Path) -> io::Result<Option<Vec<u8>>> {
    match fs::read(path) {
        Ok(bytes) => Ok(Some(bytes)),
        Err(err) if err.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(err) => Err(err),
    }
}

pub(crate) fn read_json<T: serde::de::DeserializeOwned>(path: &Path) -> io::Result<Option<T>> {
    read_optional(path)?.map(|bytes| serde_json::from_slice(&bytes).map_err(io::Error::from)).transpose()
}
