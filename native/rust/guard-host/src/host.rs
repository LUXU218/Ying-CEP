//! Managed guard control, native channel ownership and ordered shutdown.

use std::{
    collections::BTreeSet,
    fs::{self, OpenOptions},
    io::{self, Write},
    path::PathBuf,
    sync::Arc,
    thread,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

use aelocalizer_guard_core::{
    HostIdentity, HostProbe, HostStatus, ProductionProbe,
    capture::{clear_capture, write_capture},
    control::ControlState,
    identity::process_identity,
    mapping::{Mapping, MappingLoader},
};
use aelocalizer_popup_session::CapturedPopupDefinition;
use serde_json::{Value, json};

use crate::io::{
    ControlPaths, ControlWake, read_json, read_document, remove_if_exists, write_json, write_text,
};
use crate::language::FridaGuardLanguage;
use crate::mutex::NamedMutex;

const POLL_INTERVAL: Duration = Duration::from_millis(150);
const STATUS_INTERVAL: Duration = Duration::from_secs(1);
const CAPTURE_INTERVAL: Duration = Duration::from_secs(1);
const DISCOVERY_INTERVAL: Duration = Duration::from_secs(1);

// Only an idle background search can be deferred. A missing or late sample
// never postpones a click, a visible stream change or the recovery journal.
fn menu_sample_current(paths: &ControlPaths, request_id: &str) -> bool {
    read_menu_sample(paths, request_id).is_some_and(|doc| doc["unchanged"] == true)
}

fn read_menu_sample(paths: &ControlPaths, request_id: &str) -> Option<Value> {
    if request_id.is_empty() { return None; }
    let mut bytes = Vec::new();
    let meta = match read_document(&paths.control.join("menu-observation.json"), &mut bytes) {
        Ok(Some(meta)) => meta,
        Ok(None) => return None,
        Err(error) => {
            eprintln!("menu observation read: {error}");
            return None;
        }
    };
    let age = meta.modified().inspect_err(|error| eprintln!("menu observation time: {error}"))
        .ok().and_then(|time| time.elapsed().ok());
    if !age.is_some_and(|d| d < Duration::from_secs(4)) { return None; }
    match serde_json::from_slice::<Value>(&bytes) {
        Ok(doc) => (doc["request_id"] == request_id).then_some(doc),
        Err(error) => {
            eprintln!("menu observation JSON: {error}");
            None
        }
    }
}

#[derive(Debug, Eq, PartialEq)]
struct MenuRevision {
    request: String,
    session: String,
    revision: u64,
}

impl MenuRevision {
    fn read(paths: &ControlPaths, request: &str) -> Option<Self> {
        let sample = read_menu_sample(paths, request)?;
        let session = sample["session"].as_str()?;
        let revision = sample["revision"].as_u64()?;
        if session.is_empty() || session.len() > 48 || revision == 0 || !sample["unchanged"].is_boolean() {
            return None;
        }
        Some(Self { request: request.to_owned(), session: session.to_owned(), revision })
    }
}

// Only a complete pass bracketed by the same project sample can stand in
// for another idle search. Clicks and visible streams have their own checks.
#[derive(Default)]
struct MenuCoverage {
    started: Option<MenuRevision>,
    awaiting_rows: Option<MenuRevision>,
    checked: Option<MenuRevision>,
}

impl MenuCoverage {
    fn observe(&mut self, sample: Option<MenuRevision>, running: bool, result: &DiscoveryOutcome) {
        if !result.available || !result.error.is_empty() {
            if running || !result.error.is_empty() { *self = Self::default(); }
        } else if result.pending {
            if !running {
                self.started = sample;
                self.awaiting_rows = None;
                self.checked = None;
            } else if sample != self.started {
                self.started = None;
            }
        } else {
            let same = self.started.take() == sample;
            let complete = same && running
                && result.diag["source"] == "read-only-discovery" && result.diag["phase"] == "ready"
                && result.diag["discovery_pending"] == false;
            if complete && result.rows_pending {
                self.awaiting_rows = sample;
                self.checked = None;
            } else {
                self.awaiting_rows = None;
                self.checked = if complete { sample } else { None };
            }
        }
    }
}
const STOP_RETRY_INTERVAL: Duration = Duration::from_millis(150);

fn unverified_popup_diag() -> Value {
    json!({
        "backend": "rust-frida-agent",
        "phase": "unsupported",
        "error": "popup-layout-unverified",
        "restore_pending": false,
        "written": 0,
    })
}

pub const EXIT_LOCKED: i32 = 4;
pub const EXIT_IDENTITY: i32 = 3;
pub const EXIT_LOCK_WRITE: i32 = 2;
pub const EXIT_STATUS_WRITE: i32 = 5;

#[derive(Clone, Debug)]
pub struct HostConfig {
    pub paths: ControlPaths,
    pub language_agent: Option<PathBuf>,
    pub cep_owner: Option<HostIdentity>,
    pub popup_enabled: bool,
    pub title_enabled: bool,
}

impl HostConfig {
    pub fn new(data_root: impl Into<PathBuf>, engine_dict: Option<PathBuf>) -> Self {
        Self {
            paths: ControlPaths::new(data_root, engine_dict),
            language_agent: None,
            cep_owner: None,
            popup_enabled: false,
            title_enabled: false,
        }
    }

    pub fn from_env() -> io::Result<Self> {
        Self::resolve(None, None)
    }

    pub fn resolve(root: Option<PathBuf>, dict: Option<PathBuf>) -> io::Result<Self> {
        let path = |key| std::env::var_os(key).filter(|s| !s.is_empty()).map(PathBuf::from);
        let native = |key| std::env::var(key).is_ok_and(|s| {
            s.eq_ignore_ascii_case("rust") || s.eq_ignore_ascii_case("native")
        });
        let dict = if root.is_some() { dict } else { dict.or_else(|| path("AELOC_ENGINE_DICT")) };
        let data_root = match root.or_else(|| path("AELOC_DATA_ROOT")) {
            Some(root) => root,
            None => path("LOCALAPPDATA")
                .ok_or_else(|| io::Error::new(io::ErrorKind::NotFound, "LOCALAPPDATA is not set"))?
                .join("AeLocalizer"),
        };
        let mut config = Self::new(data_root, dict);
        config.language_agent = path("AELOC_LANGUAGE_AGENT");
        config.popup_enabled = native("AELOC_POPUP_BACKEND");
        config.title_enabled = native("AELOC_TITLE_BACKEND");
        Ok(config)
    }
}

pub use aelocalizer_frida_language::SessionOutcome as LanguageOutcome;

/// The language/runtime seam. The Frida transport is connected through
/// `crate::language::FridaGuardLanguage`; tests inject deterministic ports.
pub trait LanguagePort: Send {
    fn set_profile_probe(&mut self, _on: bool) {}

    fn apply(
        &mut self,
        mode: &str,
        host: &HostIdentity,
        generation: u64,
        mapping: &Mapping,
    ) -> LanguageOutcome;
    fn refresh(&mut self, mode: &str, generation: u64, mapping: &Mapping) -> LanguageOutcome;
    fn diagnostics(&mut self) -> Value {
        json!({})
    }
    fn observe(&mut self) -> Value {
        Value::Null
    }
    /// True after the Frida session itself is lost (not a transient RPC
    /// degradation). The popup channel is restored before the next attach.
    fn lost(&self) -> bool {
        false
    }
    /// Read-only visible activity stream hints reported by the language agent.
    fn popup_streams(&self) -> Vec<u64> {
        Vec::new()
    }
    fn typed_popup_supported(&self) -> bool {
        true
    }
    /// Return true only after every native write has been restored/released.
    fn close(&mut self) -> bool;
}

#[derive(Clone, Debug)]
pub struct PopupOutcome {
    pub ready: bool,
    pub error: String,
    pub phase: String,
    pub restore_unknown: bool,
    pub diag: Value,
}

#[derive(Clone, Debug)]
pub struct TitleOutcome {
    pub ready: bool,
    pub error: String,
    pub phase: String,
    pub restore_unknown: bool,
    pub diag: Value,
}

impl TitleOutcome {
    pub fn disabled() -> Self {
        Self {
            ready: true,
            error: String::new(),
            phase: "off".into(),
            restore_unknown: false,
            diag: json!({"backend": "rust-frida-title", "phase": "off"}),
        }
    }
}

#[derive(Clone, Debug)]
pub struct DiscoveryOutcome {
    pub available: bool,
    pub pending: bool,
    pub rows_pending: bool,
    pub error: String,
    pub diag: Value,
}

impl DiscoveryOutcome {
    pub fn unsupported() -> Self {
        Self {
            available: false,
            pending: false,
            rows_pending: false,
            error: String::new(),
            diag: Value::Null,
        }
    }
}

/// Optional Rust effect-title owner backed by the shared production agent.
/// `None` keeps Python as the only title owner.
pub trait TitlePort: Send {
    fn prepare_on(&mut self, _host: &HostIdentity) {}
    fn discard_prepared_on(&mut self) {}

    fn apply(
        &mut self,
        mode: &str,
        host: &HostIdentity,
        generation: u64,
        mapping: &Mapping,
    ) -> TitleOutcome;
    fn refresh(
        &mut self,
        mode: &str,
        host: &HostIdentity,
        generation: u64,
        mapping: &Mapping,
    ) -> TitleOutcome;
    fn status(&self, mode: &str) -> TitleOutcome;
    /// Return true only after translated captions are restored and the hook is
    /// released. A pending restore must keep the shared script loaded.
    fn close(&mut self) -> bool;
    fn session_lost(&mut self, host_alive: bool) -> bool;
    fn needs_restore(&self) -> bool;
    fn diagnostics(&self) -> Value;
}

/// Optional native popup session owned by the same guard loop as the
/// language session. `None` means the Python backend remains the popup owner.
pub trait PopupPort: Send {
    fn prepare_index(&mut self, _host: &HostIdentity, _index: &Value) {}
    fn prepare_on(&mut self, _host: &HostIdentity) {}
    fn prepare_off(&mut self, _host: &HostIdentity, _unchanged: bool) {}
    fn prepare_project(&mut self, _unchanged: Option<bool>) {}
    fn discard_prepared_off(&mut self) {}

    fn prepare_known_on(&mut self, _host: &HostIdentity, _streams: &[u64]) {}

    fn set_visible_streams(&mut self, _streams: Vec<u64>) {}

    fn apply(&mut self, mode: &str, host: &HostIdentity, generation: u64) -> PopupOutcome;
    fn refresh(&mut self, mode: &str, host: &HostIdentity, generation: u64) -> PopupOutcome;
    fn status(&self, mode: &str) -> PopupOutcome;
    fn close(&mut self) -> bool;
    fn session_lost(&mut self, host_alive: bool) -> bool;
    fn needs_restore(&self) -> bool;
    fn diagnostics(&self) -> Value;
    fn capture_definitions(&self, _host: &HostIdentity) -> Vec<CapturedPopupDefinition> {
        Vec::new()
    }
    /// Advance read-only parameter discovery. The default means this popup
    /// port has no discovery channel; it must not be interpreted as an error.
    fn discover(&mut self, _host: &HostIdentity, _streams: &[u64]) -> DiscoveryOutcome {
        DiscoveryOutcome::unsupported()
    }
}

/// Safe default until the Frida/native language implementation is connected.
pub struct UnavailableLanguage;

impl LanguagePort for UnavailableLanguage {
    fn apply(
        &mut self,
        _mode: &str,
        _host: &HostIdentity,
        _generation: u64,
        _mapping: &Mapping,
    ) -> LanguageOutcome {
        LanguageOutcome::unavailable("rust-language-not-connected")
    }

    fn refresh(&mut self, _mode: &str, _generation: u64, _mapping: &Mapping) -> LanguageOutcome {
        LanguageOutcome::unavailable("rust-language-not-connected")
    }

    fn close(&mut self) -> bool {
        true
    }
}

#[derive(Clone, Debug)]
pub struct HostExit {
    pub code: i32,
    pub message: String,
}

impl HostExit {
    fn ok(message: impl Into<String>) -> Self {
        Self {
            code: 0,
            message: message.into(),
        }
    }

    fn error(code: i32, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
        }
    }
}

fn recovery_target(paths: &ControlPaths) -> Result<Option<HostIdentity>, HostExit> {
    let invalid = |message| HostExit::error(EXIT_IDENTITY, format!("recovery status: {message}"));
    let Some(mut previous) = read_json(&paths.status).map_err(|e| invalid(e.to_string()))? else {
        return Ok(None);
    };
    // Older native agents recorded the active owner in the main host field.
    let saved = if let Some(saved) = previous.get_mut("native_recovery_host") {
        saved.take()
    } else if previous["mode"] == "on"
        && (previous["title_enabled"] == true || previous["popup_diag"]["backend"] == "rust-frida-agent")
    {
        previous["host"].take()
    } else {
        Value::Null
    };
    let host: Option<HostIdentity> = serde_json::from_value(saved).map_err(|e| invalid(e.to_string()))?;
    if host.as_ref().is_some_and(|h| h.pid == 0 || h.ctime == 0 || h.image.is_empty()) {
        return Err(invalid("invalid host identity".into()));
    }
    Ok(host)
}

struct LockGuard {
    paths: ControlPaths,
    token: String,
}

impl LockGuard {
    fn write(paths: &ControlPaths, own: &HostIdentity) -> io::Result<Self> {
        let token = format!(
            "{}|{}|{:x}-{}",
            own.pid,
            own.ctime,
            unix_nanos(),
            std::process::id()
        );
        write_text(&paths.lock, own.pid.to_string().as_bytes()).map_err(io::Error::other)?;
        write_json(
            &paths.lock_id,
            &json!({
                "protocol": aelocalizer_guard_core::PROTOCOL,
                "pid": own.pid,
                "ctime": own.ctime,
                "image": own.image,
                "token": token,
                "created": unix_seconds(),
            }),
        )
        .map_err(|error| {
            remove_if_exists(&paths.lock);
            io::Error::other(error)
        })?;
        Ok(Self {
            paths: paths.clone(),
            token,
        })
    }

    fn touch(&self) {
        let now = SystemTime::now();
        for path in [&self.paths.lock, &self.paths.lock_id] {
            if let Err(e) = OpenOptions::new().write(true).open(path).and_then(|f| f.set_modified(now)) {
                eprintln!("touch {}: {e}", path.display());
            }
        }
    }

    fn owns_sidecar(&self) -> bool {
        match read_json(&self.paths.lock_id) {
            Ok(Some(value)) => value["token"] == self.token,
            Ok(None) => false,
            Err(error) => {
                eprintln!("guard lock identity: {error}");
                false
            }
        }
    }

    fn release(&self) {
        if self.owns_sidecar() {
            remove_if_exists(&self.paths.lock);
            remove_if_exists(&self.paths.lock_id);
        }
    }
}

impl Drop for LockGuard {
    fn drop(&mut self) {
        self.release();
    }
}

#[derive(PartialEq, Eq)]
struct CaptureStamp {
    draw_revision: u64,
    popup_display_only: bool,
    host: HostIdentity,
    definitions: Vec<CapturedPopupDefinition>,
}

fn merge_capture_definitions(
    observation: &mut Value,
    definitions: &[CapturedPopupDefinition],
    mapping: &Mapping,
    popup_display_only: bool,
) {
    let mut scopes = match observation["scopes"].take() {
        Value::Array(rows) => rows,
        _ => Vec::new(),
    };
    let mut missing = match observation["enum_seen"].take() {
        Value::Object(labels) => labels,
        _ => serde_json::Map::new(),
    };
    let scope_count = scopes.len();
    let mut painted = BTreeSet::new();
    for row in scopes.iter_mut().filter_map(Value::as_object_mut) {
        row.insert("source".into(), json!("paint"));
        if let (Some(effect), Some(parameter), Some(label)) = (
            row.get("effect").and_then(Value::as_str),
            row.get("parameter").and_then(Value::as_str),
            row.get("en").and_then(Value::as_str),
        ) {
            painted.insert((effect, parameter, label));
        }
    }
    let mut added = Vec::new();
    let mut known = BTreeSet::new();
    let mut serialized = Vec::with_capacity(definitions.len());
    for definition in definitions {
        let effect = definition.effect.as_str();
        let parameter = definition.parameter.as_str();
        let mut display_only = popup_display_only;
        for option in &definition.options {
            let label = option.trim();
            let key = (effect, parameter, label);
            // Only painted options can prove that a longer display label is safe.
            let seen = painted.contains(&key);
            display_only &= seen;
            if label.is_empty() {
                continue;
            }
            if !seen && scope_count + added.len() < 3000 && known.insert(key) {
                added.push(json!({
                    "effect": effect, "parameter": parameter, "en": label, "source": "definition",
                }));
            }
            let normalized = label.split_whitespace().collect::<Vec<_>>().join(" ");
            if !mapping.contains_key(&normalized)
                && !normalized.chars().any(|ch| ('\u{4e00}'..='\u{9fff}').contains(&ch))
            {
                missing.entry(normalized).or_insert_with(|| json!(1));
            }
        }
        let mut row = json!(definition);
        row["display_only"] = json!(display_only);
        serialized.push(row);
    }
    scopes.extend(added);
    observation["scopes"] = Value::Array(scopes);
    observation["enum_seen"] = Value::Object(missing);
    observation["popup_definitions"] = Value::Array(serialized);
}

struct StopTiming {
    started: Instant,
    source: &'static str,
    generation: Option<u64>,
    file_age: Option<Duration>,
    attempts: u64,
    restore: Duration,
    title_close: Duration,
    popup_close: Duration,
    language_close: Duration,
}

pub struct GuardHost {
    config: HostConfig,
    probe: Arc<dyn HostProbe>,
    // Field order is teardown order: the title owner restores captions first,
    // then the popup owner restores text, before the shared language script is
    // unloaded.
    title: Option<Box<dyn TitlePort>>,
    popup: Option<Box<dyn PopupPort>>,
    language: Box<dyn LanguagePort>,
    state: ControlState,
    mapping: MappingLoader,
    recovery_host: Option<HostIdentity>,
    own: HostIdentity,
    // Drop the sidecar before another process can acquire the mutex.
    lock: LockGuard,
    _mutex: NamedMutex,
    last_request: Option<Vec<u8>>,
    request_bytes: Vec<u8>,
    request_timing: Value,
    last_status: Instant,
    last_capture: Instant,
    last_discovery: Option<Instant>,
    last_capture_stamp: Option<CaptureStamp>,
    discovery_pending: bool,
    menu_coverage: MenuCoverage,
    language_ready_only: bool,
    stop_timing: Option<StopTiming>,
}

impl GuardHost {
    pub fn new(
        config: HostConfig,
        probe: Arc<dyn HostProbe>,
        language: Box<dyn LanguagePort>,
    ) -> Result<Self, HostExit> {
        Self::new_with_popup(config, probe, language, None)
    }

    pub fn new_with_popup(
        config: HostConfig,
        probe: Arc<dyn HostProbe>,
        language: Box<dyn LanguagePort>,
        popup: Option<Box<dyn PopupPort>>,
    ) -> Result<Self, HostExit> {
        Self::new_with_ports(config, probe, None, language, popup)
    }

    pub fn new_with_ports(
        config: HostConfig,
        probe: Arc<dyn HostProbe>,
        title: Option<Box<dyn TitlePort>>,
        language: Box<dyn LanguagePort>,
        popup: Option<Box<dyn PopupPort>>,
    ) -> Result<Self, HostExit> {
        let mutex = NamedMutex::acquire(&config.paths.data_root).ok_or_else(|| {
            HostExit::error(
                EXIT_LOCKED,
                "another managed guard (including a legacy guard) owns this data root",
            )
        })?;
        config.paths.ensure_directories().map_err(|error| {
            HostExit::error(EXIT_LOCK_WRITE, format!("create runtime dirs: {error}"))
        })?;
        clear_capture(&config.paths.out);
        let own = process_identity(std::process::id())
            .ok()
            .flatten()
            .ok_or_else(|| HostExit::error(EXIT_IDENTITY, "cannot read own process identity"))?;
        if own.ctime == 0 {
            return Err(HostExit::error(EXIT_IDENTITY, "own creation time is zero"));
        }
        let lock = LockGuard::write(&config.paths, &own).map_err(|error| {
            HostExit::error(EXIT_LOCK_WRITE, format!("write guard lock: {error}"))
        })?;
        let mut state = ControlState::new(probe.clone());
        let recovery_host = if title.is_some() || popup.is_some() {
            recovery_target(&config.paths)?
        } else {
            None
        };
        if let Some(host) = recovery_host.as_ref() {
            state.session = ControlState::host_key(host);
            state.host = Some(host.clone());
        }
        state.title_enabled = title.is_some();
        state.title_ready = title.is_none() || recovery_host.is_none();
        Ok(Self {
            mapping: MappingLoader::new(config.paths.engine_dict.clone()),
            config,
            probe,
            title,
            language,
            popup,
            state,
            recovery_host,
            own,
            lock,
            _mutex: mutex,
            last_request: None,
            request_bytes: Vec::new(),
            request_timing: Value::Null,
            last_status: Instant::now(),
            last_capture: Instant::now(),
            last_discovery: None,
            last_capture_stamp: None,
            discovery_pending: false,
            menu_coverage: MenuCoverage::default(),
            language_ready_only: false,
            stop_timing: None,
        })
    }

    pub fn with_production_language(config: HostConfig) -> Result<Self, HostExit> {
        let slot = aelocalizer_popup_session::rpc_slot();
        let popup: Option<Box<dyn PopupPort>> = config.popup_enabled.then(|| {
            Box::new(crate::popup::NativePopupPort::with_rpc(
                &config,
                slot.clone(),
            )) as Box<dyn PopupPort>
        });
        let title: Option<Box<dyn TitlePort>> = config.title_enabled.then(|| {
            Box::new(crate::title::NativeTitlePort::with_rpc(
                &config,
                slot.clone(),
            )) as Box<dyn TitlePort>
        });
        let language = FridaGuardLanguage::production_with_slot(&config, slot);
        Self::new_with_ports(
            config,
            Arc::new(ProductionProbe),
            title,
            Box::new(language),
            popup,
        )
    }

    pub fn status(&self) -> Value {
        self.status_with_ready(true)
    }

    fn status_with_ready(&self, ready: bool) -> Value {
        let mut status = self.state.status(self.own.pid, self.own.ctime, ready);
        status["backend"] = json!("rust");
        if self.title.is_some() || self.popup.is_some() {
            // A null owner distinguishes an unarmed request from older
            // statuses that recorded the AE identity only in "host".
            status["native_recovery_host"] = json!(self.recovery_host);
        }
        if !self.request_timing.is_null() {
            status["request_timing"] = self.request_timing.clone();
        }
        if let Some(stop) = &self.stop_timing {
            status["stop_timing"] = json!({
                "source": stop.source,
                "generation": stop.generation,
                "file_age_us": stop.file_age.map(|age| age.as_micros()),
                "elapsed_us": stop.started.elapsed().as_micros(),
                "attempts": stop.attempts,
                "recorded_restore_us": stop.restore.as_micros(),
                "title_close_us": stop.title_close.as_micros(),
                "popup_close_us": stop.popup_close.as_micros(),
                "language_close_us": stop.language_close.as_micros(),
            });
        }
        status
    }

    pub fn paths(&self) -> &ControlPaths {
        &self.config.paths
    }

    pub fn run(mut self) -> HostExit {
        let mut wake = ControlWake::open(self.paths()).inspect_err(|error| {
            self.log(&format!("control notifications unavailable, polling: {error}"));
        }).ok();
        if let Err(error) = self.publish(true) {
            self.log(&format!("cannot publish initial ready status: {error}"));
            return HostExit::error(EXIT_STATUS_WRITE, "cannot publish initial ready status");
        }
        let backend = |native| if native { "rust" } else { "python" };
        self.log(&format!(
            "managed control ready pid={} popup={} title={}",
            self.own.pid, backend(self.popup.is_some()), backend(self.title.is_some()),
        ));

        while self.stop_timing.is_none() {
            if let Ok(meta) = fs::metadata(&self.config.paths.stop_flag) {
                self.begin_stop("flag", None, meta.modified().ok());
                break;
            }
            let tick = Instant::now();
            self.check_session_loss();
            if self.config.cep_owner.as_ref().is_some_and(|owner| {
                self.state.session_lost || self.probe.status(owner) == HostStatus::Dead
            }) {
                // CEP can disappear before sending STOP. Use the same drain to restore a live AE.
                self.begin_stop("cep-exit", None, None);
                continue;
            }
            self.process_request();
            if self.stop_timing.is_some() {
                break;
            }
            let heartbeat = self.last_status.elapsed() >= STATUS_INTERVAL;
            let discovery = self.poll_popup_discovery();
            if heartbeat || (discovery && self.state.rows_pending) {
                self.poll_language();
                self.lock.touch();
            }
            if discovery || heartbeat {
                self.publish_status();
            }
            self.capture_periodically();
            let delay = POLL_INTERVAL.saturating_sub(tick.elapsed());
            if let Some(watcher) = &wake {
                if let Err(error) = watcher.wait(delay) {
                    self.log(&format!("control notification failed, polling: {error}"));
                    wake = None;
                }
            } else {
                thread::sleep(delay);
            }
        }

        while !self.prepare_shutdown() {
            self.state.effect_restore_pending = true;
            self.publish_status();
            thread::sleep(STOP_RETRY_INTERVAL);
        }
        self.finish();
        HostExit::ok("managed control exit")
    }

    fn check_session_loss(&mut self) {
        if self.state.session_lost {
            return;
        }
        self.state.mark_session_lost();
        if !self.state.session_lost {
            return;
        }
        // mark_session_lost only commits a definitive Dead result.
        let title = self.title.as_mut().is_none_or(|port| port.session_lost(false));
        let popup = self.popup.as_mut().is_none_or(|port| port.session_lost(false));
        let language = self.language.close();
        if !title || !popup || !language {
            self.log("session loss left a native write pending");
        }
        if self.recovery_host == self.state.host {
            self.recovery_host = None;
        }
        self.language_ready_only = false;
        self.state.title_ready = self.title.is_none();
        self.state.title_phase = "session-lost".into();
        self.state.title_restore_unknown = self.title_pending();
        self.discovery_pending = false;
        self.menu_coverage = MenuCoverage::default();
        self.last_discovery = None;
        self.sync_diagnostics(None);
        self.publish_status();
    }

    fn process_request(&mut self) {
        let modified = match read_document(&self.config.paths.request, &mut self.request_bytes) {
            Ok(Some(meta)) => meta.modified().ok(),
            Ok(None) => return,
            Err(error) => {
                self.log(&format!("read request: {error}"));
                return;
            }
        };
        if self.last_request.as_ref() == Some(&self.request_bytes) {
            return;
        }
        let last = self.last_request.get_or_insert_default();
        std::mem::swap(last, &mut self.request_bytes);
        let request: Value = match serde_json::from_slice(last) {
            Ok(request) => request,
            Err(error) => {
                self.log(&format!("ignore request: {error}"));
                return;
            }
        };
        let received = SystemTime::now();
        let handling = Instant::now();
        let unchanged = request["channels"]["unchanged_since"].as_u64().map(|generation| {
            generation != 0 && generation == self.state.applied_gen && generation == self.state.last_gen
                && !self.state.pending && !self.state.session_lost && self.state.error.is_empty()
        });
        let outcome = self.state.handle(&request);
        if outcome.stop_requested {
            self.begin_stop("request", request["gen"].as_u64(), modified);
            return;
        }
        if !outcome.accepted {
            self.state.error = outcome.error.unwrap_or("request").to_owned();
            self.state.state = "rejected".to_owned();
            self.log(&format!(
                "reject gen={:?} mode={:?} err={}",
                request.get("gen"),
                request.get("mode"),
                self.state.error
            ));
            self.publish_status();
            return;
        }

        self.state.error.clear();
        self.log(&format!(
            "accept gen={:?} mode={}",
            request.get("gen"),
            self.state.mode
        ));
        if !self.state.idempotent && self.state.pending {
            self.menu_coverage = MenuCoverage::default();
            // The workbench can stop resending this generation while its
            // effects are pending. Only set_outcomes can advance applied_gen.
            self.request_timing = Value::Null;
            if self.title.is_some() {
                self.state.title_ready = false;
                self.state.title_phase = "pending".into();
            }
            let ack = Instant::now();
            self.publish_status();
            let ack_publish_us = ack.elapsed().as_micros();
            if self.state.language_mode() == "on" && let Some(popup) = &mut self.popup {
                popup.prepare_project(unchanged);
                if let Some(index) = request["channels"].get("menu_index")
                    && let Some(host) = &self.state.host {
                    popup.prepare_index(host, index);
                }
            }
            self.advance_channels(true, unchanged == Some(true));
            // The request has just examined the project. Give AE a chance to
            // finish the layer edit before the next independent read-only pass.
            if self.last_discovery.is_none() {
                self.last_discovery = Some(Instant::now() - (DISCOVERY_INTERVAL - POLL_INTERVAL));
            }
            if !self.request_timing.is_null() {
                self.request_timing["request_file_age_us"] = json!(
                    modified
                        .and_then(|stamp| received.duration_since(stamp).ok())
                        .map(|age| age.as_micros())
                );
                self.request_timing["received_at_unix_us"] = json!(
                    received
                        .duration_since(UNIX_EPOCH)
                        .ok()
                        .map(|age| age.as_micros())
                );
                self.request_timing["ack_publish_us"] = json!(ack_publish_us);
                self.request_timing["request_handling_us"] = json!(handling.elapsed().as_micros());
            }
        }
        self.publish_status();
    }

    fn record_recovery_host(&mut self, language: &LanguageOutcome) -> bool {
        if !language.ready
            || self.state.mode != "on"
            || self.state.host.is_none()
            || (self.title.is_none() && self.popup.is_none())
            || self.recovery_host == self.state.host
        {
            return true;
        }
        // Reserve the verified target before the title or popup channel writes
        // native text, including when a previously unavailable attach retries.
        let previous = std::mem::replace(&mut self.recovery_host, self.state.host.clone());
        if let Err(error) = self.publish(true) {
            self.recovery_host = previous;
            self.state.mode = "off".into();
            self.state.language_ready = false;
            self.state.pending = true;
            self.language_ready_only = false;
            if !self.language.close() {
                self.log("language close pending after recovery status failure");
            }
            self.state.error = format!("recovery-host-status:{error}");
            self.log(&self.state.error);
            return false;
        }
        true
    }

    fn title_pending(&self) -> bool {
        self.title.as_ref().is_some_and(|title| title.needs_restore())
    }

    fn popup_pending(&self) -> bool {
        self.popup.as_ref().is_some_and(|popup| popup.needs_restore())
    }

    fn poll_language(&mut self) {
        if !self.state.session_lost && (self.state.mode == "on"
            || (self.state.mode == "off" && !self.state.language_ready)
            || self.popup_pending() || self.title_pending())
        {
            self.advance_channels(false, false);
        }
    }

    fn advance_channels(&mut self, apply: bool, unchanged: bool) {
        if apply && self.state.title_mode() == "on"
            && let (Some(host), Some(title)) = (&self.state.host, &mut self.title)
        {
            title.prepare_on(host);
        }
        let restore = apply && self.state.language_mode() == "off";
        if restore && let (Some(host), Some(popup)) = (&self.state.host, &mut self.popup) {
            popup.prepare_off(host, unchanged);
        }
        self.apply_channels(apply);
        // A failed language bind can return before the other ports are reached.
        // Prepared data must never cross a request or a recovery retry.
        if apply && let Some(title) = &mut self.title {
            title.discard_prepared_on();
        }
        if restore && let Some(popup) = &mut self.popup {
            popup.discard_prepared_off();
        }
    }

    fn apply_channels(&mut self, apply: bool) {
        let Some(host) = self.state.host.as_ref() else { return };
        let mut stage = Instant::now();
        let mut elapsed = || {
            let now = Instant::now();
            let us = (now - stage).as_micros();
            stage = now;
            us
        };
        if apply && self.state.language_mode() == "on" && let Some(popup) = &mut self.popup {
            popup.prepare_on(host);
        }
        let prepare_popup_us = elapsed();
        let mapping_refresh = self.mapping.refresh();
        let dictionary_us = elapsed();

        self.language.set_profile_probe(self.state.mode == "on");
        let mode = self.state.language_mode();
        let generation = self.state.last_gen;
        let map = self.mapping.mapping();
        let language = if !apply && self.language_ready_only {
            self.language.refresh(mode, generation, map)
        } else {
            self.language.apply(mode, host, generation, map)
        };
        let language_us = elapsed();
        if !self.record_recovery_host(&language) {
            return;
        }
        let recovery_owner_us = elapsed();
        let unsupported = language.ready && self.popup_layout_unverified();
        if apply && language.ready && self.state.language_mode() == "on"
            && self.title.is_some() && !unsupported
            && let (Some(host), Some(popup)) = (&self.state.host, &mut self.popup)
        {
            // Only the read-only scan overlaps title handling.
            popup.prepare_known_on(host, &self.language.popup_streams());
        }
        let prepare_known_popup_us = elapsed();
        let title = self.advance_title(language.ready, apply);
        let title_us = elapsed();
        let popup = self.advance_popup(language.ready, apply, unsupported);
        let popup_us = elapsed();
        let confirmation = Instant::now();
        if apply {
            self.request_timing = json!({
                "generation": generation, "mode": self.state.mode,
                "prepare_popup_us": prepare_popup_us, "dictionary_us": dictionary_us,
                "language_us": language_us, "recovery_owner_us": recovery_owner_us,
                "prepare_known_popup_us": prepare_known_popup_us,
                "title_us": title_us, "popup_us": popup_us,
                "title": title.as_ref().map(|o| &o.diag["timings_us"]),
                "popup": popup.as_ref().map(|o| &o.diag["timings_us"]),
            });
        }
        self.set_outcomes(mapping_refresh.ready, language, title, popup);
        if apply {
            self.request_timing["state_confirmation_us"] = json!(confirmation.elapsed().as_micros());
        }
    }

    fn poll_popup_discovery(&mut self) -> bool {
        let (Some(host), Some(popup)) = (&self.state.host, &mut self.popup) else {
            return false;
        };
        let check_after = if self.discovery_pending { POLL_INTERVAL } else { DISCOVERY_INTERVAL };
        if self.state.session_lost
            || self.last_discovery.is_some_and(|t| t.elapsed() < check_after)
        {
            return false;
        }
        let idle = !self.discovery_pending && !self.state.rows_pending && self.state.language_mode() == "on"
            && self.state.last_gen == self.state.applied_gen && self.state.popup_diag["phase"] == "applied"
            && !self.state.pending && self.state.popup_error.is_empty()
            && self.state.popup_diag["rows_pending"] != true
            && self.state.popup_diag["background_discovery_pending"] != true
            && self.state.popup_diag["background_scan_error"] == "";
        if idle && self.state.popup_diag["scan"]["complete_index"] == true
            && self.menu_coverage.checked.is_none()
            && menu_sample_current(&self.config.paths, &self.state.request_id)
        {
            self.last_discovery = Some(Instant::now());
            self.state.discovery_diag = json!({"source": "cep-menu-observation", "phase": "unchanged"});
            return false;
        }
        let sample = MenuRevision::read(&self.config.paths, &self.state.request_id);
        if idle && self.state.popup_diag["scan"]["complete_index"] == true
            && self.menu_coverage.awaiting_rows.is_some() && sample == self.menu_coverage.awaiting_rows
        {
            self.menu_coverage.checked = self.menu_coverage.awaiting_rows.take();
        }
        if idle && sample.is_some() && sample == self.menu_coverage.checked {
            self.last_discovery = Some(Instant::now());
            let edit = sample.as_ref().expect("checked menu revision");
            self.state.discovery_diag = json!({
                "source": "cep-menu-observation", "phase": "verified-edit",
                "request_id": edit.request, "session": edit.session, "revision": edit.revision,
            });
            return false;
        }
        let result = popup.discover(host, &self.language.popup_streams());
        self.menu_coverage.observe(sample, self.discovery_pending, &result);
        self.last_discovery = Some(Instant::now());
        let already_pending = self.discovery_pending;
        self.discovery_pending = result.available && result.pending;
        // Poll a running worker cheaply. Re-publishing an identical pending
        // result each tick would keep postponing the language heartbeat.
        if already_pending && self.discovery_pending && !result.rows_pending {
            return false;
        }
        if !result.available {
            if !result.error.is_empty() {
                self.state.discovery_diag = json!({
                    "available": false, "pending": false, "error": result.error,
                });
            }
            return false;
        }
        self.state.discovery_diag = result.diag;
        self.state.rows_pending = result.rows_pending;
        self.state.background_discovery_pending =
            result.pending || self.state.popup_diag["background_discovery_pending"] == true;
        true
    }

    fn advance_title(&mut self, ready: bool, apply: bool) -> Option<TitleOutcome> {
        let host = self.state.host.as_ref()?;
        let title = self.title.as_mut()?;
        let mode = self.state.title_mode();
        let generation = self.state.last_gen;
        let mapping = self.mapping.mapping();
        if self.language.lost() {
            title.session_lost(true);
            return Some(title.status(mode));
        }
        if mode == "off" && !apply && !title.needs_restore() {
            let status = title.status(mode);
            if !ready || status.ready {
                return Some(status);
            }
        }
        Some(match mode {
            "off" => title.apply(mode, host, generation, mapping),
            "on" if ready && apply => title.apply(mode, host, generation, mapping),
            "on" if ready => title.refresh(mode, host, generation, mapping),
            _ => title.status(mode),
        })
    }

    fn advance_popup(&mut self, ready: bool, apply: bool, unsupported: bool) -> Option<PopupOutcome> {
        let host = self.state.host.as_ref()?;
        let popup = self.popup.as_mut()?;
        let mode = self.state.language_mode();
        if unsupported {
            return Some(PopupOutcome {
                ready: true, error: "popup-layout-unverified".into(), phase: "unsupported".into(),
                restore_unknown: false, diag: unverified_popup_diag(),
            });
        }
        if self.language.lost() {
            popup.session_lost(true);
            return Some(popup.status(mode));
        }
        if mode != "off" {
            if !ready {
                return Some(popup.status(mode));
            }
            popup.set_visible_streams(self.language.popup_streams());
            if !apply {
                let status = popup.status(mode);
                if matches!(status.phase.as_str(), "failed-restored" | "failed-restore-required") {
                    return Some(status);
                }
            }
        }
        Some(if apply || (mode == "off" && popup.needs_restore()) {
            popup.apply(mode, host, self.state.last_gen)
        } else {
            popup.refresh(mode, host, self.state.last_gen)
        })
    }

    fn popup_layout_unverified(&self) -> bool {
        if self.language.typed_popup_supported()
            || self
                .popup
                .as_ref()
                .is_none_or(|popup| popup.needs_restore())
        {
            return false;
        }
        // A previously recorded original takes priority over a channel's
        // current availability. Leave recovery to the existing popup port.
        let baseline = self
            .config
            .paths
            .data_root
            .join(aelocalizer_popup_session::BASELINE_RELATIVE);
        match read_json(&baseline) {
            Ok(None) => true,
            Ok(Some(value)) => value.as_object().is_some_and(serde_json::Map::is_empty),
            Err(error) => {
                self.log(&format!("popup baseline: {error}"));
                // The backend must report a corrupt journal instead of skipping recovery.
                false
            }
        }
    }

    fn set_outcomes(
        &mut self,
        mapping_ready: bool,
        language: LanguageOutcome,
        title: Option<TitleOutcome>,
        popup: Option<PopupOutcome>,
    ) {
        self.language_ready_only = language.ready;
        self.state.title_ready = title.as_ref().is_none_or(|t| t.ready);
        let dict_ok = self.state.mode == "off" || mapping_ready;
        let ready = dict_ok && language.ready && self.state.title_ready && popup.as_ref().is_none_or(|p| p.ready);
        self.state.language_ready = ready;
        self.state.pending = !ready;
        self.state.phase = match (title.as_ref(), popup.as_ref()) {
            (Some(t), _) if !t.ready && t.phase.starts_with("failed") => format!("title-{}", t.phase),
            (Some(t), _) if t.restore_unknown => "title-restore-required".into(),
            (_, Some(p)) if !p.ready && p.phase.starts_with("failed") => p.phase.clone(),
            _ if !dict_ok => "dictionary-error".into(),
            _ if ready => "language-applied".into(),
            _ => "language-syncing".into(),
        };
        if ready {
            self.state.applied_gen = self.state.last_gen;
            if self.state.mode == "off" && self.recovery_host == self.state.host {
                self.recovery_host = None;
            }
        }
        let map_error = (!dict_ok && !self.mapping.map_error().is_empty()).then_some(self.mapping.map_error());
        let errors = [
            map_error,
            (!language.ready).then_some(language.error.as_str()),
            title.as_ref().filter(|t| !t.ready).map(|t| t.error.as_str()),
            popup.as_ref().filter(|p| !p.ready).map(|p| p.error.as_str()),
        ];
        self.state.error = errors.into_iter().flatten().filter(|e| !e.is_empty()).collect::<Vec<_>>().join("; ");
        self.sync_diagnostics(popup);
    }

    fn sync_diagnostics(&mut self, outcome: Option<PopupOutcome>) {
        self.state.take_language_diag(self.language.diagnostics());
        if self.mapping.map_error().is_empty() {
            self.state.map_error.clear();
        } else {
            self.state.map_error = self.mapping.map_error().to_owned();
        }
        if let Some(popup) = &self.popup {
            let diag = match outcome {
                Some(result) if result.ready || result.phase == "unsupported" => result.diag,
                _ if self.popup_layout_unverified() => unverified_popup_diag(),
                _ => popup.diagnostics(),
            };
            if let Some(pending) = diag["rows_pending"].as_bool() {
                self.state.rows_pending = pending;
            }
            if let Some(pending) = diag["background_discovery_pending"].as_bool() {
                self.state.background_discovery_pending = pending;
            }
            self.state.popup_error = diag["error"].as_str().unwrap_or_default().to_owned();
            self.state.popup_restore_unknown = diag["restore_unknown"].as_bool()
                .unwrap_or_else(|| diag["phase"] == "failed-restore-required");
            self.state.popup_skipped = diag["skipped"].as_u64().unwrap_or(0);
            self.state.popup_unsupported = self.state.popup_skipped;
            self.state.popup_reasons = diag.get("reasons").cloned().unwrap_or_else(|| json!({}));
            self.state.popup_diag = diag;
        }
        if let Some(title) = &self.title {
            let diag = title.diagnostics();
            self.state.title_phase = diag["phase"].as_str().unwrap_or("idle").to_owned();
            self.state.title_error = diag["error"].as_str().unwrap_or_default().to_owned();
            self.state.title_restore_unknown = diag["restore_unknown"] == true;
            self.state.title_diag = diag;
        }
        self.state.background_discovery_pending |= self.discovery_pending;
    }

    fn publish_status(&mut self) {
        if let Err(error) = self.publish(true) {
            self.log(&format!("status write failed: {error}"));
        }
    }

    fn publish(&mut self, ready: bool) -> Result<(), crate::io::ControlIoError> {
        let status = self.status_with_ready(ready);
        write_json(&self.config.paths.status, &status)?;
        self.last_status = Instant::now();
        Ok(())
    }

    fn capture_periodically(&mut self) {
        if self.last_capture.elapsed() < CAPTURE_INTERVAL {
            return;
        }
        self.last_capture = Instant::now();
        if self.state.session_lost || self.language.lost() {
            if self.last_capture_stamp.take().is_some() {
                clear_capture(&self.config.paths.out);
            }
            return;
        }
        let Some(host) = self.state.host.as_ref() else {
            return;
        };
        let forced = self.config.paths.dump_now.exists();
        if forced {
            remove_if_exists(&self.config.paths.dump_now);
        }
        let draw = &self.state.draw_stats;
        let stamp = CaptureStamp {
            draw_revision: draw["seen_rev"].as_u64().unwrap_or(0),
            popup_display_only: self.state.language_mode() == "on"
                && draw["popup_display_only"].as_bool() == Some(true),
            host: host.clone(),
            definitions: self
                .popup
                .as_ref()
                .map_or_else(Vec::new, |popup| popup.capture_definitions(host)),
        };
        if !forced && self.last_capture_stamp.as_ref() == Some(&stamp) {
            return;
        }
        let mut observation = self.language.observe();
        if observation.get("host") != Some(&json!(host)) {
            return;
        }
        merge_capture_definitions(
            &mut observation,
            &stamp.definitions,
            self.mapping.mapping(),
            stamp.popup_display_only,
        );
        match write_capture(&self.config.paths.out, &observation) {
            Ok(()) => self.last_capture_stamp = Some(stamp),
            Err(error) => self.log(&format!("capture publish failed: {error}")),
        }
    }

    fn begin_stop(
        &mut self,
        source: &'static str,
        generation: Option<u64>,
        modified: Option<SystemTime>,
    ) {
        self.stop_timing = Some(StopTiming {
            started: Instant::now(),
            source,
            generation,
            file_age: modified.and_then(|time| time.elapsed().ok()),
            attempts: 0,
            restore: Duration::ZERO,
            title_close: Duration::ZERO,
            popup_close: Duration::ZERO,
            language_close: Duration::ZERO,
        });
        self.language.set_profile_probe(false);
        self.state.language_requested = false;
        self.state.title_requested = false;
        self.state.mode = "stop".to_owned();
        self.state.state = "stopping".to_owned();
        self.state.phase = "stopping".to_owned();
        self.state.language_ready = false;
        self.state.title_ready = self.title.is_none();
        self.state.title_restore_unknown = self.title_pending();
        self.state.pending = true;
        self.state.rows_pending = false;
        self.state.background_discovery_pending = false;
        self.state.discovery_diag = json!({});
        self.discovery_pending = false;
        self.menu_coverage = MenuCoverage::default();
        self.last_discovery = None;
        self.publish_status();
    }

    fn prepare_shutdown(&mut self) -> bool {
        let target = self.recovery_host.as_ref().or(self.state.host.as_ref());
        let status = target.map(|host| self.probe.status(host));
        let host_dead = status == Some(HostStatus::Dead);
        if host_dead {
            self.discard_exited_target();
        }
        let start = Instant::now();
        let restored = self.restore_recorded_host(status);
        let timing = self.stop_timing.as_mut().expect("shutdown was started");
        timing.attempts += 1;
        timing.restore += start.elapsed();
        if !restored {
            self.sync_diagnostics(None);
            return false;
        }
        // Restore title captions and popup text through the agent while it is
        // still loaded, then release the shared language script.
        let start = Instant::now();
        let title_ready = self.title.as_mut().is_none_or(|title| title.close());
        timing.title_close += start.elapsed();
        let start = Instant::now();
        let popup_ready = self.popup.as_mut().is_none_or(|popup| popup.close());
        timing.popup_close += start.elapsed();
        // Keep the shared script loaded while a restore is still pending;
        // releasing it first would make the retry impossible.
        let language_ready = title_ready && popup_ready && {
            let start = Instant::now();
            let closed = self.language.close();
            timing.language_close += start.elapsed();
            closed
        };
        self.sync_diagnostics(None);
        language_ready || (host_dead && !self.title_pending() && !self.popup_pending())
    }

    fn discard_exited_target(&mut self) {
        if let Some(title) = self.title.as_mut() {
            title.session_lost(false);
        }
        if let Some(popup) = self.popup.as_mut() {
            popup.session_lost(false);
        }
    }

    fn restore_recorded_host(&mut self, status: Option<HostStatus>) -> bool {
        let Some(host) = self.recovery_host.clone() else {
            return true;
        };
        match status {
            Some(HostStatus::Unknown) | None => {
                self.state.error = "recovery-host-unverified".into();
                return false;
            }
            Some(HostStatus::Dead) => {}
            Some(HostStatus::Alive) => {
                if let Some(popup) = &mut self.popup {
                    popup.prepare_off(&host, false);
                }
                self.mapping.refresh();
                let generation = self.state.last_gen;
                let mapping = self.mapping.mapping();
                let language = self.language.apply("off", &host, generation, mapping);
                if !language.ready {
                    if let Some(popup) = &mut self.popup {
                        popup.discard_prepared_off();
                    }
                    self.state.error = language.error;
                    return false;
                }
                let title = self
                    .title
                    .as_mut()
                    .map(|title| title.apply("off", &host, generation, mapping));
                let popup = if self.popup_layout_unverified() {
                    None
                } else {
                    self.popup
                        .as_mut()
                        .map(|popup| popup.apply("off", &host, generation))
                };
                if let Some(popup) = &mut self.popup {
                    popup.discard_prepared_off();
                }
                if let Some(outcome) = title.filter(|outcome| !outcome.ready) {
                    self.state.error = outcome.error;
                    return false;
                }
                if let Some(outcome) = popup.filter(|outcome| !outcome.ready) {
                    self.state.error = outcome.error;
                    return false;
                }
            }
        }
        self.recovery_host = None;
        self.state.error.clear();
        true
    }

    fn finish(&mut self) {
        // The directory event can precede the writer closing STOP_NOW.flag.
        // Consume it after restoration, while this guard still owns the lock.
        if self.stop_timing.as_ref().is_some_and(|timing| timing.source == "flag") {
            remove_if_exists(&self.config.paths.stop_flag);
        }
        self.state.state = "stopped".into();
        self.state.phase = "control".into();
        self.state.pending = false;
        self.state.effect_restore_pending = false;
        self.state.title_restore_unknown = self.title_pending();
        self.state.title_ready = !self.state.title_restore_unknown;
        self.state.rows_pending = false;
        self.state.background_discovery_pending = false;
        if let Err(error) = self.publish(false) {
            self.log(&format!("final status write failed: {error}"));
        }
        self.log("managed control exit");
    }

    fn log(&self, message: &str) {
        let result = OpenOptions::new().create(true).append(true).open(&self.config.paths.log)
            .and_then(|mut file| writeln!(file, "{:x} {message}", unix_nanos()));
        if let Err(error) = result {
            eprintln!("guard log: {error}: {message}");
        }
    }

    pub fn state(&self) -> &ControlState {
        &self.state
    }

    pub fn mapping(&mut self) -> &mut MappingLoader {
        &mut self.mapping
    }

    pub fn probe(&self) -> &Arc<dyn HostProbe> {
        &self.probe
    }
}

fn unix_seconds() -> f64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_secs_f64())
        .unwrap_or(0.0)
}

fn unix_nanos() -> u128 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos()
}

#[cfg(test)]
mod capture_tests {
    use super::*;

    #[test]
    fn only_a_fresh_unchanged_menu_sample_for_the_same_request_defers_discovery() {
        let root = tempfile::tempdir().unwrap();
        let paths = ControlPaths::new(root.path(), None);
        fs::create_dir_all(&paths.control).unwrap();
        let sample = paths.control.join("menu-observation.json");
        assert!(!menu_sample_current(&paths, "A"));
        write_json(&sample, &json!({"request_id":"A", "unchanged":false})).unwrap();
        assert!(!menu_sample_current(&paths, "A"));
        write_json(&sample, &json!({"request_id":"A", "unchanged":true})).unwrap();
        assert!(menu_sample_current(&paths, "A"));
        assert!(!menu_sample_current(&paths, "B"));
        OpenOptions::new().write(true).open(&sample).unwrap().set_modified(UNIX_EPOCH).unwrap();
        assert!(!menu_sample_current(&paths, "A"));
    }

    #[test]
    fn idle_discovery_must_cover_one_stable_edit_and_have_no_pending_rows() {
        let mut coverage = MenuCoverage::default();
        let stamp = |revision| Some(MenuRevision { request: "A".into(), session: "edit".into(), revision });
        let mut scan = DiscoveryOutcome {
            available: true, pending: true, rows_pending: false, error: String::new(),
            diag: json!({"source":"read-only-discovery","phase":"ready","discovery_pending":false}),
        };
        for (end, pending) in [(stamp(3), false), (None, false), (stamp(2), true), (stamp(2), false)] {
            scan.pending = true;
            scan.rows_pending = false;
            coverage.observe(stamp(2), false, &scan);
            assert_eq!(coverage.checked, None);
            scan.pending = false;
            scan.rows_pending = pending;
            let confirmed = end == stamp(2) && !pending;
            coverage.observe(end, true, &scan);
            assert_eq!(coverage.checked, if confirmed { stamp(2) } else { None });
        }
        scan.pending = true;
        coverage.observe(stamp(2), false, &scan);
        coverage.observe(stamp(3), true, &scan);
        scan.pending = false;
        coverage.observe(stamp(2), true, &scan);
        assert_eq!(coverage.checked, None);
        scan.pending = true;
        coverage.observe(stamp(3), false, &scan);
        scan.pending = false;
        scan.error = "lost".into();
        coverage.observe(stamp(3), true, &scan);
        assert_eq!(coverage.checked, None);
    }

    #[test]
    fn capture_keeps_scoped_paint_and_adds_original_menu_options() {
        let mut observation = json!({
            "scopes": [{"effect": "fx", "parameter": "mode", "en": "First"}],
            "enum_seen": {"Observed": 1},
        });
        let definitions = [CapturedPopupDefinition {
            effect: "fx".into(),
            parameter: "mode".into(),
            options: vec!["First".into(), "Second".into()],
            encoding: "mbcs".into(),
            capacity: 20,
            display_only: false,
        }];
        let mapping = Mapping::from([("First".into(), json!("一"))]);
        merge_capture_definitions(&mut observation, &definitions, &mapping, false);
        assert_eq!(observation["scopes"].as_array().unwrap().len(), 2);
        assert_eq!(observation["scopes"][0]["source"], "paint");
        assert_eq!(observation["scopes"][1]["source"], "definition");
        assert_eq!(observation["scopes"][1]["en"], "Second");
        assert_eq!(
            observation["enum_seen"],
            json!({"Observed": 1, "Second": 1})
        );
        assert_eq!(observation["popup_definitions"][0]["capacity"], 20);
        assert_eq!(observation["popup_definitions"][0]["display_only"], false);
    }

    #[test]
    fn display_only_requires_paint_for_every_option_with_the_same_owner() {
        let painted = json!({
            "scopes": [
                {"effect": "S_Shake", "parameter": "wrap", "en": "No"},
                {"effect": "S_Shake", "parameter": "wrap", "en": "Reflect"},
                {"effect": "another", "parameter": "wrap", "en": "Tile"},
            ],
        });
        let definitions = [CapturedPopupDefinition {
            effect: "S_Shake".into(),
            parameter: "wrap".into(),
            options: vec!["No".into(), "Tile".into(), "Reflect".into()],
            encoding: "utf8".into(),
            capacity: 16,
            display_only: false,
        }];
        let mut incomplete = painted.clone();
        merge_capture_definitions(&mut incomplete, &definitions, &Mapping::new(), true);
        assert_eq!(incomplete["popup_definitions"][0]["display_only"], false);

        let mut painted = painted;
        painted["scopes"][2]["effect"] = json!("S_Shake");
        merge_capture_definitions(&mut painted, &definitions, &Mapping::new(), true);
        assert_eq!(painted["popup_definitions"][0]["display_only"], true);
        assert_eq!(painted["popup_definitions"][0]["capacity"], 16);
    }
}
