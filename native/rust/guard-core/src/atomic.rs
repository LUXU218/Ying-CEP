//! Replace a single document after flushing its contents to disk.

use std::{
    fs::{self, File},
    io::{self, Write},
    path::Path,
    sync::atomic::{AtomicU64, Ordering},
    thread,
    time::Duration,
};

static SEQUENCE: AtomicU64 = AtomicU64::new(1);

pub fn atomic_write(path: &Path, bytes: &[u8]) -> io::Result<()> {
    let Some(parent) = path.parent() else {
        return Err(io::Error::new(io::ErrorKind::InvalidInput, "missing file parent"));
    };
    fs::create_dir_all(parent)?;
    let seq = SEQUENCE.fetch_add(1, Ordering::Relaxed);
    let temp = path.with_added_extension(format!("tmp.{}.{seq}", std::process::id()));
    let mut file = File::create_new(&temp)?;
    let result = file.write_all(bytes).and_then(|_| file.sync_all());
    drop(file);
    let result = result.and_then(|_| replace(&temp, path));
    if result.is_err() && let Err(error) = fs::remove_file(&temp) {
        eprintln!("remove {}: {error}", temp.display());
    }
    result
}

fn replace(temp: &Path, path: &Path) -> io::Result<()> {
    // Windows readers may briefly deny replacement.
    for _ in 1..40 {
        match fs::rename(temp, path) {
            Err(e) if matches!(e.kind(), io::ErrorKind::PermissionDenied | io::ErrorKind::AlreadyExists) =>
                thread::sleep(Duration::from_millis(20)),
            result => return result,
        }
    }
    fs::rename(temp, path)
}
