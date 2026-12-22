//! 内存中已有的数据直接取摘要。只校验磁盘版本时按块读取，避免载入整个词典或脚本。
use sha2::{Digest, Sha256};
use std::{fs::File, io::{self, Read}, path::Path};

pub(crate) fn sha256(bytes: &[u8]) -> String {
    hex::encode(Sha256::digest(bytes))
}

pub(crate) fn file_sha256(path: &Path, max: u64) -> io::Result<Option<String>> {
    let file = match File::open(path) {
        Ok(file) => file,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(error),
    };
    if !file.metadata()?.is_file() {
        return Err(io::Error::new(io::ErrorKind::InvalidInput, format!("不是普通文件：{}", path.display())));
    }
    let mut hash = Sha256::new();
    let size = io::copy(&mut file.take(max.saturating_add(1)), &mut hash)?;
    if size > max {
        return Err(io::Error::new(io::ErrorKind::InvalidData, format!("文件超过大小上限：{}", path.display())));
    }
    Ok(Some(hex::encode(hash.finalize())))
}
