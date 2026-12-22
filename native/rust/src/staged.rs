//! 临时文件与目标同目录。写完并同步后，调用方再决定覆盖、禁止覆盖或重试。
use std::{io::{self, Write}, path::Path};

pub(crate) fn staged_file(dir: &Path, bytes: &[u8]) -> io::Result<tempfile::NamedTempFile> {
    let mut file = tempfile::Builder::new().suffix(".tmp").tempfile_in(dir)?;
    file.write_all(bytes)?;
    file.as_file().sync_all()?;
    Ok(file)
}
