//! Windows process identity and control-file liveness used by deployment and
//! lifecycle management. The tri-state rule is intentionally conservative:
//! access denied or an unreadable sidecar is `Unknown`, never "dead".

use std::{fs, io, path::{Path, PathBuf}};

use serde::Deserialize;
use serde_json::Value;

pub use crate::process::{
    HostGone, HostIdentity, PROTOCOL, normalize_image, process_identity, same_identity,
};

#[derive(Clone, Debug, PartialEq, Eq, Deserialize)]
pub struct LockRecord {
    pub pid: u32,
    pub ctime: u64,
    pub image: String,
    pub token: String,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum LockState {
    Alive(LockRecord),
    Dead,
    Unknown,
    Missing,
}

impl LockState {
    pub fn in_use(&self) -> bool {
        matches!(self, Self::Alive(_) | Self::Unknown)
    }
}

#[derive(Clone, Debug, PartialEq)]
pub struct StatusSnapshot {
    pub protocol: String,
    pub runtime_pid: u32,
    pub runtime_ctime: u64,
    pub control_ready: bool,
    pub ready: bool,
    pub language_ready: bool,
    pub mode: String,
    pub state: String,
    pub phase: String,
    pub error: String,
    pub updated: f64,
    pub raw: Value,
}

#[derive(Clone, Debug)]
pub struct RuntimePaths {
    pub data_root: PathBuf,
    pub runtime_dir: PathBuf,
    pub rust_dir: PathBuf,
    pub out: PathBuf,
    pub control: PathBuf,
    pub tmp: PathBuf,
    pub engine_dict: PathBuf,
    pub stop_flag: PathBuf,
    pub log: PathBuf,
    pub lock: PathBuf,
    pub lock_id: PathBuf,
    pub start_lock: PathBuf,
    pub request: PathBuf,
    pub status: PathBuf,
    pub dump_now: PathBuf,
}

impl RuntimePaths {
    pub fn new(data_root: impl Into<PathBuf>, engine_dict: Option<PathBuf>) -> Self {
        let data_root = data_root.into();
        let runtime_dir = data_root.join("guard_runtime");
        let out = runtime_dir.join("out");
        let control = runtime_dir.join("control");
        let tmp = runtime_dir.join("tmp");
        let rust_dir = runtime_dir.join("rust");
        let engine_dict = engine_dict.unwrap_or_else(|| data_root.join("engine_dict"));
        Self {
            stop_flag: engine_dict.join("STOP_NOW.flag"),
            log: out.join("rust-guard.log"),
            lock: out.join("guard.lock"),
            lock_id: out.join("guard.lock.json"),
            start_lock: out.join("rust-start.json"),
            request: control.join("request.json"),
            status: control.join("status.json"),
            dump_now: out.join("DUMP_NOW.flag"),
            data_root, runtime_dir, rust_dir, out, control, tmp,
            engine_dict,
        }
    }

    pub fn ensure(&self) -> io::Result<()> {
        fs::create_dir_all(&self.out)?;
        fs::create_dir_all(&self.control)?;
        fs::create_dir_all(&self.tmp)?;
        fs::create_dir_all(&self.rust_dir)
    }
}

pub fn read_status(paths: &RuntimePaths) -> Option<StatusSnapshot> {
    let raw = fs::read(&paths.status).ok()?;
    if raw.len() > (1 << 20) {
        return None;
    }
    let value: Value = serde_json::from_slice(&raw).ok()?;
    if value["protocol"] != PROTOCOL {
        return None;
    }
    let text = |field: &str| value[field].as_str().unwrap_or_default().to_owned();
    Some(StatusSnapshot {
        protocol: PROTOCOL.to_owned(),
        runtime_pid: u32::try_from(value["runtime_pid"].as_u64()?).ok()?,
        runtime_ctime: value["runtime_ctime"].as_u64()?,
        control_ready: value["control_ready"] == true,
        ready: value["ready"] == true,
        language_ready: value["language_ready"] == true,
        mode: text("mode"),
        state: text("state"),
        phase: text("phase"),
        error: text("error"),
        updated: value["updated"].as_f64().unwrap_or(0.0),
        raw: value,
    })
}

pub fn inspect_lock(paths: &RuntimePaths) -> LockState {
    let lock = inspect_record(paths);
    if lock == LockState::Missing {
        return status_liveness(read_status(paths).as_ref());
    }
    lock
}

pub(crate) fn inspect_record(paths: &RuntimePaths) -> LockState {
    let lock_text = match fs::read_to_string(&paths.lock) {
        Ok(text) => text,
        Err(error) if error.kind() == io::ErrorKind::NotFound => {
            return LockState::Missing;
        }
        Err(_) => return LockState::Unknown,
    };
    let Ok(pid) = lock_text.trim().parse::<u32>() else {
        return LockState::Unknown;
    };
    if pid == 0 {
        return LockState::Unknown;
    }
    let actual = match process_identity(pid) {
        Err(HostGone) => return LockState::Dead,
        Ok(None) => return LockState::Unknown,
        Ok(Some(identity)) => identity,
    };
    let Some(record) = read_sidecar(&paths.lock_id) else {
        return LockState::Unknown;
    };
    if record.pid != pid || record.ctime != actual.ctime
        || !record.image.eq_ignore_ascii_case(&actual.image)
    {
        return LockState::Dead;
    }
    if record.token.is_empty() {
        return LockState::Unknown;
    }
    LockState::Alive(record)
}

fn read_sidecar(path: &Path) -> Option<LockRecord> {
    #[derive(Deserialize)]
    struct Sidecar {
        protocol: String,
        #[serde(flatten)]
        record: LockRecord,
    }
    let side: Sidecar = serde_json::from_slice(&fs::read(path).ok()?).ok()?;
    (side.protocol == PROTOCOL).then_some(side.record)
}

pub(crate) fn status_liveness(status: Option<&StatusSnapshot>) -> LockState {
    match status {
        Some(s) if s.runtime_pid != 0 && s.runtime_ctime != 0 => {
            if process_in_use(s.runtime_pid, s.runtime_ctime) {
                LockState::Unknown
            } else {
                LockState::Dead
            }
        }
        _ => LockState::Missing,
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Deserialize, serde::Serialize)]
pub struct StartRecord {
    pub pid: u32,
    pub ctime: u64,
}

pub fn read_start_record(paths: &RuntimePaths) -> io::Result<Option<StartRecord>> {
    let bytes = match fs::read(&paths.start_lock) {
        Ok(bytes) => bytes,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(io::Error::new(error.kind(), format!("读取 Guard 启动记录失败：{error}"))),
    };
    let record: StartRecord = serde_json::from_slice(&bytes)
        .map_err(|error| io::Error::new(io::ErrorKind::InvalidData, format!("Guard 启动记录损坏：{error}")))?;
    if record.pid == 0 || record.ctime == 0 {
        return Err(io::Error::new(io::ErrorKind::InvalidData, "Guard 启动记录缺少有效的进程身份"));
    }
    Ok(Some(record))
}

pub(crate) fn process_in_use(pid: u32, ctime: u64) -> bool {
    match crate::process::open_live(pid) {
        Err(HostGone) => false,
        Ok(None) => true,
        Ok(Some((_, created))) => created == ctime,
    }
}

pub(crate) fn active_start(paths: &RuntimePaths) -> io::Result<Option<StartRecord>> {
    Ok(read_start_record(paths)?.filter(|r| process_in_use(r.pid, r.ctime)))
}

pub fn start_lock_in_use(paths: &RuntimePaths) -> bool {
    match active_start(paths) {
        Ok(active) => active.is_some(),
        Err(error) => {
            eprintln!("无法确认 Guard 是否正在启动，保留启动记录：{error}");
            true
        }
    }
}

pub fn write_start_record(paths: &RuntimePaths, identity: &HostIdentity) -> io::Result<()> {
    let record = StartRecord { pid: identity.pid, ctime: identity.ctime };
    crate::atomic::atomic_write(&paths.start_lock, &serde_json::to_vec(&record)?)
}

pub fn clear_start_record(paths: &RuntimePaths) {
    if let Err(error) = remove_if_exists(&paths.start_lock) {
        eprintln!("clear start record: {error}");
    }
}

/// True when a guard may still own the data root. Unknown is treated as in-use.
pub fn runtime_in_use(paths: &RuntimePaths) -> bool {
    start_lock_in_use(paths) || guard_in_use(paths)
}

fn guard_in_use(paths: &RuntimePaths) -> bool {
    inspect_record(paths).in_use() || status_liveness(read_status(paths).as_ref()).in_use()
}

pub fn cleanup_stale(paths: &RuntimePaths) -> Result<bool, io::Error> {
    prepare_start(paths, false)
}

pub(crate) fn prepare_start(paths: &RuntimePaths, keep_recovery: bool) -> Result<bool, io::Error> {
    if active_start(paths)?.is_some() || guard_in_use(paths) {
        return Ok(false);
    }
    for file in [&paths.lock, &paths.lock_id, &paths.start_lock, &paths.request,
                 &paths.stop_flag, &paths.dump_now] {
        remove_if_exists(file)?;
    }
    if !keep_recovery {
        remove_if_exists(&paths.status)?;
    }
    for directory in [&paths.out, &paths.control, &paths.tmp] {
        let entries = match fs::read_dir(directory) {
            Ok(entries) => entries,
            Err(e) if e.kind() == io::ErrorKind::NotFound => continue,
            Err(e) => return Err(e),
        };
        for entry in entries {
            let entry = entry?;
            let name = entry.file_name();
            let name = name.to_string_lossy();
            if name.contains(".tmp.") || name.starts_with(".staging-") {
                remove_if_exists(&entry.path())?;
            }
        }
    }
    Ok(true)
}

pub fn write_stop_flag(paths: &RuntimePaths) -> io::Result<()> {
    fs::create_dir_all(&paths.engine_dict)?;
    fs::write(&paths.stop_flag, b"1")
}

pub fn remove_if_exists(path: &Path) -> io::Result<()> {
    match fs::remove_file(path) {
        Ok(()) => Ok(()),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(error),
    }
}

pub fn file_tail(path: &Path, limit: usize) -> String {
    let Ok(raw) = fs::read(path) else {
        return String::new();
    };
    let text = String::from_utf8_lossy(&raw);
    let mut tail: Vec<&str> = text.lines().rev().take(limit).collect();
    tail.reverse();
    tail.join("\n")
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use tempfile::tempdir;

    fn own() -> HostIdentity {
        process_identity(std::process::id()).unwrap().unwrap()
    }

    #[test]
    fn missing_corrupt_and_unreadable_start_records_are_distinct() {
        let folder = tempdir().unwrap();
        let paths = RuntimePaths::new(folder.path(), None);
        paths.ensure().unwrap();
        assert_eq!(read_start_record(&paths).unwrap(), None);
        for bytes in ["{broken", r#"{"pid":0,"ctime":1}"#] {
            fs::write(&paths.start_lock, bytes).unwrap();
            assert_eq!(read_start_record(&paths).unwrap_err().kind(), io::ErrorKind::InvalidData);
            assert!(runtime_in_use(&paths));
            assert_eq!(cleanup_stale(&paths).unwrap_err().kind(), io::ErrorKind::InvalidData);
            assert_eq!(fs::read_to_string(&paths.start_lock).unwrap(), bytes);
        }
        fs::remove_file(&paths.start_lock).unwrap();
        fs::create_dir(&paths.start_lock).unwrap();
        assert_ne!(read_start_record(&paths).unwrap_err().kind(), io::ErrorKind::NotFound);
        assert!(start_lock_in_use(&paths));
        assert!(prepare_start(&paths, true).is_err());
    }

    #[test]
    fn portable_restart_keeps_the_previous_native_recovery_receipt() {
        let folder = tempdir().unwrap();
        let paths = RuntimePaths::new(folder.path(), None);
        paths.ensure().unwrap();
        let stale = br#"{"native_recovery_host":{"pid":42,"ctime":5,"image":"AfterFX.exe"}}"#;
        fs::write(&paths.status, stale).unwrap();
        fs::write(&paths.request, "stale request").unwrap();
        assert!(prepare_start(&paths, true).unwrap());
        assert_eq!(fs::read(&paths.status).unwrap(), stale);
        assert!(!paths.request.exists());
        assert!(cleanup_stale(&paths).unwrap());
        assert!(!paths.status.exists());
    }

    fn write_lock(paths: &RuntimePaths, identity: &HostIdentity, token: &str) {
        fs::create_dir_all(&paths.out).unwrap();
        fs::write(&paths.lock, identity.pid.to_string()).unwrap();
        let side = serde_json::json!({
            "protocol": PROTOCOL,
            "pid": identity.pid,
            "ctime": identity.ctime,
            "image": identity.image,
            "token": token,
        });
        fs::write(&paths.lock_id, serde_json::to_vec(&side).unwrap()).unwrap();
    }

    #[test]
    fn own_process_lock_is_alive_and_blocks_cleanup() {
        let folder = tempdir().unwrap();
        let paths = RuntimePaths::new(folder.path(), None);
        paths.ensure().unwrap();
        let own = own();
        write_lock(&paths, &own, "token-1");
        assert!(matches!(inspect_lock(&paths), LockState::Alive(_)));
        assert!(runtime_in_use(&paths));
        assert!(!cleanup_stale(&paths).unwrap());
        assert!(paths.lock.exists());
    }

    #[test]
    fn dead_lock_is_cleaned_after_identity_is_dead() {
        let folder = tempdir().unwrap();
        let paths = RuntimePaths::new(folder.path(), None);
        paths.ensure().unwrap();
        fs::write(&paths.lock, u32::MAX.to_string()).unwrap();
        fs::write(
            &paths.lock_id,
            serde_json::to_vec(&serde_json::json!({
                "protocol": PROTOCOL,
                "pid": u32::MAX,
                "ctime": 1,
                "image": "C:\\missing.exe",
                "token": "dead",
            }))
            .unwrap(),
        )
        .unwrap();
        assert!(matches!(inspect_lock(&paths), LockState::Dead));
        assert!(cleanup_stale(&paths).unwrap());
        assert!(!paths.lock.exists());
        assert!(!paths.lock_id.exists());
    }

    #[test]
    fn missing_lock_with_dead_status_is_cleaned() {
        let folder = tempdir().unwrap();
        let paths = RuntimePaths::new(folder.path(), None);
        paths.ensure().unwrap();
        fs::write(
            &paths.status,
            serde_json::to_vec(&serde_json::json!({
                "protocol": PROTOCOL,
                "runtime_pid": u32::MAX,
                "runtime_ctime": 1,
                "control_ready": true,
                "updated": 1.0,
            }))
            .unwrap(),
        )
        .unwrap();
        assert!(cleanup_stale(&paths).unwrap());
        assert!(!paths.status.exists());
    }

    #[test]
    fn malformed_lock_is_not_removed() {
        let folder = tempdir().unwrap();
        let paths = RuntimePaths::new(folder.path(), None);
        paths.ensure().unwrap();
        fs::write(&paths.lock, b"garbage").unwrap();
        assert!(matches!(inspect_lock(&paths), LockState::Unknown));
        assert!(!cleanup_stale(&paths).unwrap());
    }
}
