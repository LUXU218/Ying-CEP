//! Control-plane files with the same atomic replace and reader-sharing retry
//! policy as the Python managed guard. A failed publish keeps the previous
//! status instead of inventing a fresh ready document.

use std::{
    fs::{self, File, Metadata},
    io::{self, Read},
    os::windows::ffi::OsStrExt,
    path::{Path, PathBuf},
    thread,
    time::Duration,
};

use serde_json::Value;
use windows_sys::Win32::{
    Foundation::{HANDLE, INVALID_HANDLE_VALUE, WAIT_FAILED, WAIT_OBJECT_0, WAIT_TIMEOUT},
    Storage::FileSystem::{
        FILE_NOTIFY_CHANGE_FILE_NAME, FindCloseChangeNotification,
        FindFirstChangeNotificationW, FindNextChangeNotification,
    },
    System::Threading::WaitForMultipleObjects,
};

pub const MAX_CONTROL_BYTES: u64 = 1 << 20;
pub use aelocalizer_guard_core::atomic::atomic_write;

#[derive(Clone, Debug)]
pub struct ControlPaths {
    pub data_root: PathBuf,
    pub runtime_dir: PathBuf,
    pub out: PathBuf,
    pub control: PathBuf,
    pub tmp: PathBuf,
    pub engine_dict: PathBuf,
    pub stop_flag: PathBuf,
    pub log: PathBuf,
    pub lock: PathBuf,
    pub lock_id: PathBuf,
    pub request: PathBuf,
    pub status: PathBuf,
    pub dump_now: PathBuf,
}

impl ControlPaths {
    pub fn new(data_root: impl Into<PathBuf>, engine_dict: Option<PathBuf>) -> Self {
        let data_root = data_root.into();
        let runtime_dir = data_root.join("guard_runtime");
        let out = runtime_dir.join("out");
        let control = runtime_dir.join("control");
        let tmp = runtime_dir.join("tmp");
        let engine_dict = engine_dict.unwrap_or_else(|| data_root.join("engine_dict"));
        Self {
            stop_flag: engine_dict.join("STOP_NOW.flag"),
            log: out.join("managed_guard.log"),
            lock: out.join("guard.lock"),
            lock_id: out.join("guard.lock.json"),
            request: control.join("request.json"),
            status: control.join("status.json"),
            dump_now: out.join("DUMP_NOW.flag"),
            data_root,
            runtime_dir,
            out,
            control,
            tmp,
            engine_dict,
        }
    }

    pub fn ensure_directories(&self) -> io::Result<()> {
        fs::create_dir_all(&self.out)?;
        fs::create_dir_all(&self.control)?;
        fs::create_dir_all(&self.tmp)
    }
}

// Request publication replaces a file and STOP creates one. Notifications only
// wake the loop; the control files and their ordinary checks remain authoritative.
struct DirectoryChange(HANDLE);

impl DirectoryChange {
    fn open(path: &Path) -> io::Result<Self> {
        let path: Vec<u16> = path.as_os_str().encode_wide().chain([0]).collect();
        let handle = unsafe { FindFirstChangeNotificationW(path.as_ptr(), 0, FILE_NOTIFY_CHANGE_FILE_NAME) };
        if handle == INVALID_HANDLE_VALUE { return Err(io::Error::last_os_error()) }
        Ok(Self(handle))
    }
}

impl Drop for DirectoryChange {
    fn drop(&mut self) {
        if unsafe { FindCloseChangeNotification(self.0) } == 0 {
            eprintln!("control notification close failed: {}", io::Error::last_os_error());
        }
    }
}

pub(crate) struct ControlWake {
    control: DirectoryChange,
    dictionary: DirectoryChange,
}

impl ControlWake {
    pub(crate) fn open(paths: &ControlPaths) -> io::Result<Self> {
        Ok(Self {
            control: DirectoryChange::open(&paths.control)?,
            dictionary: DirectoryChange::open(&paths.engine_dict)?,
        })
    }

    pub(crate) fn wait(&self, timeout: Duration) -> io::Result<bool> {
        let handles = [self.dictionary.0, self.control.0];
        let ms = timeout.as_millis().min(u128::from(u32::MAX - 1)) as u32;
        let result = unsafe { WaitForMultipleObjects(2, handles.as_ptr(), 0, ms) };
        match result {
            WAIT_TIMEOUT => Ok(false),
            WAIT_FAILED => Err(io::Error::last_os_error()),
            n if n == WAIT_OBJECT_0 || n == WAIT_OBJECT_0 + 1 => {
                let handle = handles[(n - WAIT_OBJECT_0) as usize];
                if unsafe { FindNextChangeNotification(handle) } == 0 {
                    return Err(io::Error::last_os_error());
                }
                Ok(true)
            }
            n => Err(io::Error::other(format!("unexpected control wait result {n}"))),
        }
    }
}

#[derive(Debug, thiserror::Error)]
pub enum ControlIoError {
    #[error("control file I/O failed: {0}")]
    Io(#[from] io::Error),
    #[error("control file is too large")]
    Oversized,
    #[error("control JSON is invalid: {0}")]
    Json(#[from] serde_json::Error),
}

/// Read one JSON document. Missing files are `Ok(None)`; malformed or
/// oversized documents are errors so the caller can log and keep the last
/// accepted state.
pub fn read_json(path: &Path) -> Result<Option<Value>, ControlIoError> {
    let mut bytes = Vec::new();
    read_document(path, &mut bytes)?.map(|_| serde_json::from_slice(&bytes))
        .transpose().map_err(Into::into)
}

/// Read the timestamp and bytes from the same handle across atomic replacements.
pub(crate) fn read_document(
    path: &Path, raw: &mut Vec<u8>,
) -> Result<Option<Metadata>, ControlIoError> {
    let mut retries = 4;
    loop {
        match read_bytes(path, raw) {
            Err(ControlIoError::Io(e)) if e.kind() == io::ErrorKind::NotFound => return Ok(None),
            Err(ControlIoError::Io(e)) if e.kind() == io::ErrorKind::PermissionDenied && retries > 0 => {
                retries -= 1;
                thread::sleep(Duration::from_millis(20));
            }
            result => return result.map(Some),
        }
    }
}

fn read_bytes(path: &Path, raw: &mut Vec<u8>) -> Result<Metadata, ControlIoError> {
    let file = File::open(path)?;
    let meta = file.metadata()?;
    if meta.len() > MAX_CONTROL_BYTES {
        return Err(ControlIoError::Oversized);
    }
    raw.clear();
    raw.reserve(meta.len() as usize + 1);
    file.take(MAX_CONTROL_BYTES + 1).read_to_end(raw)?;
    if raw.len() as u64 > MAX_CONTROL_BYTES {
        return Err(ControlIoError::Oversized);
    }
    Ok(meta)
}

pub fn write_json(path: &Path, value: &Value) -> Result<(), ControlIoError> {
    let bytes = serde_json::to_vec(value)?;
    atomic_write(path, &bytes).map_err(ControlIoError::Io)
}

pub fn write_text(path: &Path, text: &[u8]) -> Result<(), ControlIoError> {
    atomic_write(path, text).map_err(ControlIoError::Io)
}

pub fn remove_if_exists(path: &Path) {
    if let Err(error) = fs::remove_file(path)
        && error.kind() != io::ErrorKind::NotFound
    {
        eprintln!("remove {}: {error}", path.display());
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::fs;
    use tempfile::tempdir;

    #[test]
    fn missing_request_is_none_and_malformed_is_error() {
        let folder = tempdir().unwrap();
        let path = folder.path().join("request.json");
        assert!(read_json(&path).unwrap().is_none());
        fs::write(&path, b"{ broken").unwrap();
        assert!(matches!(read_json(&path), Err(ControlIoError::Json(_))));
    }

    #[test]
    fn control_wakes_for_published_requests_and_repeated_stop_flags() {
        let folder = tempdir().unwrap();
        let paths = ControlPaths::new(folder.path(), None);
        paths.ensure_directories().unwrap();
        fs::create_dir(&paths.engine_dict).unwrap();
        let wake = ControlWake::open(&paths).unwrap();
        assert!(!wake.wait(Duration::ZERO).unwrap());
        for generation in 1..=2 {
            write_json(&paths.request, &json!({"gen": generation})).unwrap();
            assert!(wake.wait(Duration::from_secs(1)).unwrap());
            while wake.wait(Duration::ZERO).unwrap() {}
            fs::write(&paths.stop_flag, "stop").unwrap();
            assert!(wake.wait(Duration::from_secs(1)).unwrap());
            fs::remove_file(&paths.stop_flag).unwrap();
            assert!(wake.wait(Duration::from_secs(1)).unwrap());
        }
    }

    #[test]
    fn write_replaces_and_leaves_no_temp() {
        let folder = tempdir().unwrap();
        let path = folder.path().join("status.json");
        write_json(&path, &json!({"ready": false})).unwrap();
        write_json(&path, &json!({"ready": true, "text": "中文"})).unwrap();
        let value = read_json(&path).unwrap().unwrap();
        assert_eq!(value["ready"], true);
        assert_eq!(value["text"], "中文");
        let leftovers: Vec<_> = fs::read_dir(folder.path())
            .unwrap()
            .filter_map(Result::ok)
            .filter(|entry| entry.file_name().to_string_lossy().contains(".tmp."))
            .collect();
        assert!(leftovers.is_empty());
    }

    #[test]
    fn oversized_document_is_rejected_before_parse() {
        let folder = tempdir().unwrap();
        let path = folder.path().join("huge.json");
        let file = fs::File::create(&path).unwrap();
        file.set_len(MAX_CONTROL_BYTES + 1).unwrap();
        assert!(matches!(read_json(&path), Err(ControlIoError::Oversized)));
    }
}
