//! Managed guard control files shared by the workbench and CEP service.
//! The caller owns the guard process and decides when to request a mode change.

use std::{
    collections::BTreeMap,
    fs,
    io::{self, Read, Write},
    path::{Path, PathBuf},
    process,
    sync::atomic::{AtomicU64, Ordering},
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

use serde::{Deserialize, Serialize};
use serde_json::Value;

pub const PROTOCOL: &str = "aeloc-managed-guard/1";
pub const CONTROL_VERSION: u64 = 1;
pub const MAX_STATUS_BYTES: u64 = 1 << 20;

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum EngineMode {
    On,
    Off,
    Init,
    Stop,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
pub struct HostIdentity {
    pub pid: u32,
    pub ctime: u64,
    pub image: String,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
pub struct ControlRequest {
    pub protocol: String,
    #[serde(rename = "gen")]
    pub generation: u64,
    pub request_id: String,
    pub host: HostIdentity,
    pub mode: EngineMode,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct EngineStatus {
    pub protocol: String,
    pub control_version: u64,
    pub control_ready: bool,
    pub language_ready: bool,
    pub ready: bool,
    pub phase: String,
    pub mode: String,
    pub state: String,
    pub runtime_pid: Option<u32>,
    pub runtime_ctime: Option<u64>,
    pub host: Option<HostIdentity>,
    pub request_id: String,
    pub generation: u64,
    pub ack_gen: u64,
    pub applied_gen: u64,
    pub pending: bool,
    pub error: Option<String>,
    pub session_lost: bool,
    pub updated: Option<f64>,
    pub extra: BTreeMap<String, Value>,
}

impl EngineStatus {
    /// Reuse the runtime's bounded status snapshot so control and phase reflect the same poll.
    pub fn from_guard_value(value: Value) -> Result<Self, EngineError> {
        serde_json::from_value::<GuardStatus>(value)?.into_status()
    }

    /// Whether the guard currently reports an active, ready session.
    pub fn running(&self) -> bool { self.ready && self.mode == "on" }

    /// Only a completed discovery from this request can supply new menu
    /// addresses. The caller still checks the bound host and generation.
    pub fn observed_menu_edit(&self, session: &str, revision: u64) -> bool {
        !session.is_empty() && revision > 0 && self.running() && !self.pending
            && self.generation == self.applied_gen && self.error.is_none() && !self.session_lost
            && !self.request_id.is_empty()
            && self.extra.get("popup_diag").is_some_and(|popup| {
                popup["phase"] == "applied" && popup["rows_pending"] == false
                    && popup["background_discovery_pending"] == false
                    && popup["background_scan_error"] == "" && popup["scan"]["complete_index"] == true
            })
            && self.extra.get("discovery_diag").is_some_and(|doc| {
                doc["source"] == "cep-menu-observation" && doc["phase"] == "verified-edit"
                    && doc["request_id"] == self.request_id && doc["session"] == session
                    && doc["revision"] == revision
            })
    }

    pub fn summary(&self) -> String {
        let mut text = format!(
            "{} · {} · 模式 {} · {}",
            self.protocol, self.phase, self.mode, self.state
        );
        if !self.language_ready {
            text.push_str(" · 语言未就绪");
        }
        if let Some(error) = self.error.as_deref().filter(|error| !error.is_empty()) {
            text.push_str(" · ");
            text.push_str(error);
        }
        text
    }
}

#[derive(Debug, thiserror::Error)]
pub enum EngineError {
    #[error("读取引擎状态失败：{0}")]
    Io(#[from] io::Error),
    #[error("引擎状态文件过大")]
    Oversized,
    #[error("JSON 处理失败：{0}")]
    Json(#[from] serde_json::Error),
    #[error("引擎控制协议不匹配：{0}")]
    Protocol(String),
}

/// Backend contract used by the workbench. Implementations must be read-only
/// until an explicit mode request is made through `request`.
pub trait EngineBackend {
    fn name(&self) -> &'static str;

    fn status(&self) -> Result<Option<EngineStatus>, EngineError>;

    fn request(&self, mode: EngineMode, generation: u64, host: &HostIdentity)
        -> Result<ControlRequest, EngineError>;

    /// Poll until the guard acknowledges `request_id` and reports control
    /// ready. Returns the latest status on timeout or when none is present.
    fn wait_for_ack(
        &self,
        request_id: &str,
        timeout: Duration,
    ) -> Result<Option<EngineStatus>, EngineError> {
        let deadline = Instant::now() + timeout;
        loop {
            let status = self.status()?;
            if let Some(current) = status.as_ref() && current.request_id == request_id
                && current.control_ready {
                return Ok(status);
            }
            if Instant::now() >= deadline { return Ok(status); }
            std::thread::sleep(Duration::from_millis(50));
        }
    }
}

pub fn backend_for(data_root: impl Into<PathBuf>) -> Box<dyn EngineBackend> {
    let selected = std::env::var("AELOC_ENGINE_BACKEND").ok();
    backend_with(data_root.into(), selected.as_deref())
}

/// Keep the Python guard as the default for embedders. The desktop service selects Rust explicitly.
pub fn backend_with(root: PathBuf, selected: Option<&str>) -> Box<dyn EngineBackend> {
    match selected.map(|s| s.trim().to_ascii_lowercase()).as_deref() {
        Some("rust" | "rust-guard" | "rust-guard-control") => Box::new(RustGuardBackend::new(root)),
        _ => Box::new(GuardBackend::new(root)),
    }
}

#[derive(Clone, Debug)]
pub struct GuardBackend {
    data_root: PathBuf,
}

#[derive(Clone, Debug)]
pub struct RustGuardBackend {
    inner: GuardBackend,
}

#[derive(Serialize)]
struct Channels {
    language: bool,
    title: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    unchanged_since: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    menu_index: Option<Value>,
}

#[derive(Serialize)]
struct Request<'a> {
    #[serde(flatten)]
    control: &'a ControlRequest,
    #[serde(skip_serializing_if = "Option::is_none")]
    channels: Option<Channels>,
}

impl RustGuardBackend {
    pub fn new(data_root: impl Into<PathBuf>) -> Self {
        Self { inner: GuardBackend::new(data_root) }
    }

    pub fn request_channels(&self, generation: u64, host: &HostIdentity, language: bool, title: bool)
        -> Result<ControlRequest, EngineError>
    {
        self.request_initial_channels(generation, host, language, title, None)
    }

    pub fn request_initial_channels(
        &self, generation: u64, host: &HostIdentity, language: bool, title: bool, menu_index: Option<Value>,
    ) -> Result<ControlRequest, EngineError> {
        let mode = if language || title { EngineMode::On } else { EngineMode::Off };
        self.inner.publish(mode, generation, host, Some(Channels {
            language, title, unchanged_since: None, menu_index,
        }))
    }

    /// A positive generation identifies the last confirmed request in the same
    /// AE project revision. Zero requests a fresh index after an edit.
    pub fn request_project_channels(
        &self, generation: u64, host: &HostIdentity, language: bool, title: bool, unchanged_since: u64,
    ) -> Result<ControlRequest, EngineError> {
        let mode = if language || title { EngineMode::On } else { EngineMode::Off };
        self.inner.publish(mode, generation, host, Some(Channels {
            language, title, unchanged_since: Some(unchanged_since), menu_index: None,
        }))
    }
}

impl EngineBackend for RustGuardBackend {
    fn name(&self) -> &'static str { "rust-guard-control" }

    fn status(&self) -> Result<Option<EngineStatus>, EngineError> { self.inner.status() }

    fn request(&self, mode: EngineMode, generation: u64, host: &HostIdentity)
        -> Result<ControlRequest, EngineError>
    {
        self.inner.request(mode, generation, host)
    }
}

impl GuardBackend {
    pub fn new(data_root: impl Into<PathBuf>) -> Self {
        Self { data_root: data_root.into() }
    }

    pub fn control_dir(&self) -> PathBuf {
        self.data_root.join("guard_runtime").join("control")
    }

    pub fn status_path(&self) -> PathBuf { self.control_dir().join("status.json") }

    pub fn request_path(&self) -> PathBuf { self.control_dir().join("request.json") }

    fn publish(&self, mode: EngineMode, generation: u64, host: &HostIdentity, channels: Option<Channels>)
        -> Result<ControlRequest, EngineError>
    {
        let request = ControlRequest {
            protocol: PROTOCOL.into(),
            generation,
            request_id: new_request_id(),
            host: host.clone(),
            mode,
        };
        let mut envelope = Request { control: &request, channels };
        let mut bytes = serde_json::to_vec(&envelope)?;
        // The guard caps one control document at 1 MiB. A large project
        // still needs to start when its optional discovery hints do not fit.
        if bytes.len() > 1 << 20 && let Some(channels) = &mut envelope.channels
            && channels.menu_index.take().is_some()
        {
            eprintln!("CEP menu index exceeds control document size, rediscovering in guard");
            bytes = serde_json::to_vec(&envelope)?;
        }
        let dir = self.control_dir();
        fs::create_dir_all(&dir)?;
        let tmp = dir.join(format!("request.json.tmp.{}", request.request_id));
        let path = dir.join("request.json");
        let mut file = fs::File::create_new(&tmp)?;
        let write = file.write_all(&bytes).and_then(|_| file.sync_all());
        drop(file);
        if let Err(error) = write.and_then(|_| retry_shared(40, || fs::rename(&tmp, &path))) {
            if let Err(cleanup) = fs::remove_file(&tmp) {
                eprintln!("删除未提交的引擎请求失败：{cleanup}");
            }
            return Err(error.into());
        }
        Ok(request)
    }
}

impl EngineBackend for GuardBackend {
    fn name(&self) -> &'static str { "frida-python-guard" }

    fn status(&self) -> Result<Option<EngineStatus>, EngineError> {
        let path = self.status_path();
        let Some(bytes) = read_shared(&path)? else { return Ok(None) };
        let status: GuardStatus = serde_json::from_slice(&bytes)?;
        status.into_status().map(Some)
    }

    fn request(&self, mode: EngineMode, generation: u64, host: &HostIdentity)
        -> Result<ControlRequest, EngineError>
    {
        self.publish(mode, generation, host, None)
    }
}

fn read_shared(path: &Path) -> Result<Option<Vec<u8>>, EngineError> {
    let file = match retry_shared(5, || fs::File::open(path)) {
        Ok(file) => file,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(e.into()),
    };
    // Read the same open file even if the guard replaces its status mid-poll.
    let mut bytes = Vec::new();
    file.take(MAX_STATUS_BYTES + 1).read_to_end(&mut bytes)?;
    if bytes.len() as u64 > MAX_STATUS_BYTES { return Err(EngineError::Oversized); }
    Ok(Some(bytes))
}

// Windows readers can briefly deny opening or replacing a shared control file.
fn retry_shared<T>(attempts: usize, mut operation: impl FnMut() -> io::Result<T>) -> io::Result<T> {
    use io::ErrorKind::{AlreadyExists, PermissionDenied};
    for _ in 1..attempts {
        match operation() {
            Err(e) if matches!(e.kind(), PermissionDenied | AlreadyExists) => {
                std::thread::sleep(Duration::from_millis(20));
            }
            result => return result,
        }
    }
    operation()
}

#[derive(Default, Deserialize)]
#[serde(default)]
struct GuardStatus {
    protocol: String,
    control_version: u64,
    control_ready: bool,
    language_ready: bool,
    ready: bool,
    phase: String,
    mode: String,
    state: String,
    runtime_pid: u32,
    runtime_ctime: u64,
    host: Value,
    request_id: String,
    #[serde(rename = "gen")]
    generation: u64,
    ack_gen: u64,
    applied_gen: u64,
    pending: bool,
    error: String,
    session_lost: bool,
    updated: Option<f64>,
    #[serde(flatten)]
    extra: BTreeMap<String, Value>,
}

impl GuardStatus {
    fn into_status(self) -> Result<EngineStatus, EngineError> {
        if self.protocol != PROTOCOL { return Err(EngineError::Protocol(self.protocol)); }
        let host = serde_json::from_value::<HostIdentity>(self.host).ok().filter(|host| host.pid > 0);
        Ok(EngineStatus {
            protocol: self.protocol,
            control_version: self.control_version,
            control_ready: self.control_ready,
            language_ready: self.language_ready,
            ready: self.ready,
            phase: self.phase,
            mode: self.mode,
            state: self.state,
            runtime_pid: (self.runtime_pid > 0).then_some(self.runtime_pid),
            runtime_ctime: (self.runtime_ctime > 0).then_some(self.runtime_ctime),
            host,
            request_id: self.request_id,
            generation: self.generation,
            ack_gen: self.ack_gen,
            applied_gen: self.applied_gen,
            pending: self.pending,
            error: (!self.error.is_empty()).then_some(self.error),
            session_lost: self.session_lost,
            updated: self.updated,
            extra: self.extra,
        })
    }
}

fn new_request_id() -> String {
    static COUNTER: AtomicU64 = AtomicU64::new(0);
    let nanos = SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_nanos();
    format!(
        "rust-{}-{nanos}-{}",
        process::id(),
        COUNTER.fetch_add(1, Ordering::Relaxed)
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use tempfile::tempdir;

    fn host() -> HostIdentity {
        HostIdentity {
            pid: 4242,
            ctime: 638_000_000_000_000_000,
            image: "C:/Program Files/Adobe/AfterFX.exe".into(),
        }
    }

    fn write_status(root: &Path, value: Value) {
        let path = root.join("guard_runtime/control");
        fs::create_dir_all(&path).unwrap();
        fs::write(
            path.join("status.json"),
            serde_json::to_vec(&value).unwrap(),
        )
        .unwrap();
    }

    #[test]
    fn missing_status_returns_none() {
        let root = tempdir().unwrap();
        let backend = GuardBackend::new(root.path());
        assert!(backend.status().unwrap().is_none());
    }

    #[test]
    fn default_factory_keeps_the_verified_guard() {
        let root = tempdir().unwrap();
        assert_eq!(
            backend_with(root.path().to_path_buf(), None).name(),
            "frida-python-guard"
        );
        assert_eq!(
            backend_with(root.path().to_path_buf(), Some("python")).name(),
            "frida-python-guard"
        );
    }

    #[test]
    fn rust_backend_is_explicit_and_shares_the_protocol() {
        let root = tempdir().unwrap();
        for name in ["rust", "rust-guard", "rust-guard-control", "RUST-GUARD"] {
            let backend = backend_with(root.path().to_path_buf(), Some(name));
            assert_eq!(backend.name(), "rust-guard-control", "{name}");
            assert!(backend.status().unwrap().is_none());
        }
        let backend = backend_with(root.path().to_path_buf(), Some("rust-guard"));
        let request = backend.request(EngineMode::On, 8, &host()).unwrap();
        assert_eq!(request.generation, 8);
        assert_eq!(request.mode, EngineMode::On);
    }

    #[test]
    fn reads_status_and_preserves_extra_fields() {
        let root = tempdir().unwrap();
        write_status(
            root.path(),
            json!({
                "protocol": PROTOCOL,
                "control_version": 1,
                "control_ready": true,
                "language_ready": true,
                "phase": "control",
                "ready": true,
                "runtime_pid": 99,
                "runtime_ctime": 123,
                "host": {"pid": 42, "ctime": 7, "image": "AfterFX.exe"},
                "gen": 3,
                "ack_gen": 3,
                "applied_gen": 3,
                "mode": "on",
                "state": "running",
                "pending": false,
                "error": "",
                "session_lost": false,
                "request_id": "req-1",
                "updated": 1.5,
                "draw_stats": {"hooks": 2},
            }),
        );
        let status = GuardBackend::new(root.path()).status().unwrap().unwrap();
        assert!(status.running());
        assert_eq!(status.runtime_pid, Some(99));
        assert_eq!(status.host.as_ref().unwrap().pid, 42);
        assert_eq!(status.extra["draw_stats"]["hooks"], 2);
        assert!(status.summary().contains("running"));
    }

    #[test]
    fn acknowledged_edits_are_bound_to_the_exact_request_and_reconciled_menu() {
        let valid = json!({
            "protocol": PROTOCOL, "ready": true, "mode": "on", "gen": 5, "applied_gen": 5,
            "request_id": "a", "pending": false, "session_lost": false,
            "popup_diag": {"phase":"applied", "rows_pending":false, "background_discovery_pending":false,
                "background_scan_error":"", "scan":{"complete_index":true}},
            "discovery_diag": {"source":"cep-menu-observation", "phase":"verified-edit", "request_id":"a",
                "session":"work", "revision":42}
        });
        let status = EngineStatus::from_guard_value(valid.clone()).unwrap();
        assert!(status.observed_menu_edit("work", 42));
        assert!(!status.observed_menu_edit("work", 41));
        assert!(!status.observed_menu_edit("new", 42));
        for (key, value) in [
            ("/request_id", json!("b")), ("/pending", json!(true)), ("/applied_gen", json!(4)),
            ("/popup_diag/rows_pending", json!(true)), ("/popup_diag/scan/complete_index", json!(false)),
            ("/popup_diag/background_scan_error", json!("interrupted")), ("/session_lost", json!(true)),
            ("/discovery_diag/phase", json!("scanning")),
        ] {
            let mut doc = valid.clone();
            *doc.pointer_mut(key).unwrap() = value;
            assert!(!EngineStatus::from_guard_value(doc).unwrap().observed_menu_edit("work", 42), "{key}");
        }
    }

    #[test]
    fn malformed_status_is_reported() {
        let root = tempdir().unwrap();
        let path = root.path().join("guard_runtime/control");
        fs::create_dir_all(&path).unwrap();
        fs::write(path.join("status.json"), b"{ broken").unwrap();
        let error = GuardBackend::new(root.path()).status().unwrap_err();
        assert!(matches!(error, EngineError::Json(_)));
    }

    #[test]
    fn protocol_mismatch_is_rejected() {
        let root = tempdir().unwrap();
        write_status(root.path(), json!({"protocol": "other/9"}));
        let error = GuardBackend::new(root.path()).status().unwrap_err();
        assert!(matches!(error, EngineError::Protocol(_)));
    }

    #[test]
    fn request_is_written_atomically_and_round_trips() {
        let root = tempdir().unwrap();
        let backend = GuardBackend::new(root.path());
        let request = backend.request(EngineMode::On, 7, &host()).unwrap();
        assert_eq!(request.protocol, PROTOCOL);
        assert_eq!(request.generation, 7);
        assert_eq!(request.mode, EngineMode::On);
        assert!(request.request_id.starts_with("rust-"));
        let raw = fs::read(backend.request_path()).unwrap();
        let decoded: ControlRequest = serde_json::from_slice(&raw).unwrap();
        assert_eq!(decoded, request);
        let wire: Value = serde_json::from_slice(&raw).unwrap();
        assert_eq!(wire["gen"], 7);
        assert_eq!(wire["mode"], "on");
        assert!(wire.get("generation").is_none());
        let leftovers: Vec<_> = fs::read_dir(backend.control_dir())
            .unwrap()
            .filter_map(Result::ok)
            .filter(|entry| entry.file_name().to_string_lossy().contains(".tmp."))
            .collect();
        assert!(leftovers.is_empty());
    }

    #[test]
    fn wait_for_ack_matches_the_request_id() {
        let root = tempdir().unwrap();
        write_status(
            root.path(),
            json!({
                "protocol": PROTOCOL,
                "control_ready": true,
                "request_id": "req-9",
                "mode": "on",
            }),
        );
        let status = GuardBackend::new(root.path())
            .wait_for_ack("req-9", Duration::ZERO)
            .unwrap()
            .unwrap();
        assert_eq!(status.request_id, "req-9");
        let other = GuardBackend::new(root.path())
            .wait_for_ack("req-other", Duration::ZERO)
            .unwrap()
            .unwrap();
        assert_eq!(other.request_id, "req-9");
    }
}
