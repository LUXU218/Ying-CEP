//! Control protocol v1 state machine, ported from `ControlState`.
//!
//! Rejected requests never commit generation, mode or readiness. A new host
//! may replace an old one only after the old identity is proven dead.

use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};

use serde_json::{Value, json};

use crate::identity::{HostIdentity, HostProbe, HostStatus, ProductionProbe};

pub use crate::process::PROTOCOL;
pub const CONTROL_VERSION: u64 = 1;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum EngineMode {
    On,
    Off,
    Init,
    Stop,
}

impl EngineMode {
    pub fn parse(value: Option<&Value>) -> Option<Self> {
        match value?.as_str()? {
            "on" => Some(Self::On),
            "off" => Some(Self::Off),
            "init" => Some(Self::Init),
            "stop" => Some(Self::Stop),
            _ => None,
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::On => "on",
            Self::Off => "off",
            Self::Init => "init",
            Self::Stop => "stop",
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RequestOutcome {
    pub accepted: bool,
    pub error: Option<&'static str>,
    pub stop_requested: bool,
}

impl RequestOutcome {
    fn reject(error: &'static str) -> Self {
        Self {
            accepted: false,
            error: Some(error),
            stop_requested: false,
        }
    }

    fn accept(stop_requested: bool) -> Self {
        Self {
            accepted: true,
            error: None,
            stop_requested,
        }
    }
}

pub struct ControlState {
    probe: Arc<dyn HostProbe>,
    pub host: Option<HostIdentity>,
    pub session: String,
    pub last_gen: u64,
    pub mode: String,
    pub language_requested: bool,
    pub title_requested: bool,
    pub state: String,
    pub error: String,
    pub session_lost: bool,
    pub request_id: String,
    pub language_ready: bool,
    pub phase: String,
    pub applied_gen: u64,
    pub pending: bool,
    pub rows_pending: bool,
    pub background_discovery_pending: bool,
    pub idempotent: bool,
    pub popup_skipped: u64,
    pub popup_reasons: Value,
    pub popup_unsupported: u64,
    pub popup_error: String,
    pub popup_restore_unknown: bool,
    pub title_enabled: bool,
    pub title_ready: bool,
    pub title_error: String,
    pub title_phase: String,
    pub title_restore_unknown: bool,
    pub title_diag: Value,
    pub identity: Value,
    pub popup_diag: Value,
    pub discovery_diag: Value,
    pub draw_stats: Value,
    pub draw_error: String,
    pub map_error: String,
    pub stop_stage: String,
    pub stop_reason: String,
    pub stop_detail: String,
    pub effect_restore_pending: bool,
}

impl Default for ControlState {
    fn default() -> Self {
        Self::new(Arc::new(ProductionProbe))
    }
}

impl ControlState {
    pub fn new(probe: Arc<dyn HostProbe>) -> Self {
        Self {
            probe,
            host: None,
            session: String::new(),
            last_gen: 0,
            mode: "off".to_owned(),
            language_requested: false,
            title_requested: false,
            state: "ready".to_owned(),
            error: String::new(),
            session_lost: false,
            request_id: String::new(),
            language_ready: false,
            phase: "control".to_owned(),
            applied_gen: 0,
            pending: false,
            rows_pending: false,
            background_discovery_pending: false,
            idempotent: false,
            popup_skipped: 0,
            popup_reasons: json!({}),
            popup_unsupported: 0,
            popup_error: String::new(),
            popup_restore_unknown: false,
            title_enabled: false,
            title_ready: true,
            title_error: String::new(),
            title_phase: "off".to_owned(),
            title_restore_unknown: false,
            title_diag: json!({}),
            identity: json!({}),
            popup_diag: json!({}),
            discovery_diag: json!({}),
            draw_stats: json!({}),
            draw_error: String::new(),
            map_error: String::new(),
            stop_stage: String::new(),
            stop_reason: String::new(),
            stop_detail: String::new(),
            effect_restore_pending: false,
        }
    }

    pub fn with_production_probe() -> Self {
        Self::default()
    }

    /// Replace the probe in tests or embedding; production code keeps the
    /// Win32 tri-state probe.
    pub fn set_probe(&mut self, probe: Arc<dyn HostProbe>) {
        self.probe = probe;
    }

    pub fn host_key(host: &HostIdentity) -> String {
        format!("{}|{}|{}", host.pid, host.ctime, host.image)
    }

    fn host_status(&self) -> HostStatus {
        self.host
            .as_ref()
            .map_or(HostStatus::Dead, |host| self.probe.status(host))
    }

    pub fn language_mode(&self) -> &str {
        self.channel_mode(self.language_requested)
    }

    pub fn title_mode(&self) -> &str {
        self.channel_mode(self.title_requested)
    }

    fn channel_mode(&self, requested: bool) -> &str {
        if self.mode == "on" && !requested {
            "off"
        } else {
            &self.mode
        }
    }

    pub fn status(&self, runtime_pid: u32, runtime_ctime: u64, ready: bool) -> Value {
        let mut status = json!({
            "protocol": PROTOCOL, "control_version": CONTROL_VERSION,
            "control_ready": ready, "language_ready": self.language_ready,
            "phase": self.phase, "ready": ready,
            "runtime_pid": runtime_pid, "runtime_ctime": runtime_ctime,
            "host": self.host, "session": self.session,
            "gen": self.last_gen, "ack_gen": self.last_gen, "applied_gen": self.applied_gen,
            "mode": self.mode,
            "channels": {"language": self.language_requested, "title": self.title_requested},
            "state": self.state, "pending": self.pending, "error": self.error,
            "rows_pending": self.rows_pending,
            "background_discovery_pending": self.background_discovery_pending,
            "popup_skipped": self.popup_skipped, "popup_unsupported": self.popup_unsupported,
            "popup_error": self.popup_error, "popup_restore_unknown": self.popup_restore_unknown,
            "title_enabled": self.title_enabled, "title_ready": self.title_ready,
            "title_error": self.title_error, "title_phase": self.title_phase,
            "title_restore_unknown": self.title_restore_unknown,
            "draw_error": self.draw_error, "map_error": self.map_error,
            "stop_stage": self.stop_stage, "stop_reason": self.stop_reason,
            "stop_detail": self.stop_detail, "effect_restore_pending": self.effect_restore_pending,
            "session_lost": self.session_lost, "request_id": self.request_id, "updated": unix_time(),
        });
        // Clone JSON trees directly to avoid re-serializing every diagnostic entry.
        status["popup_reasons"] = self.popup_reasons.clone();
        status["title_diag"] = self.title_diag.clone();
        status["draw_stats"] = self.draw_stats.clone();
        status["identity"] = self.identity.clone();
        status["popup_diag"] = self.popup_diag.clone();
        status["discovery_diag"] = self.discovery_diag.clone();
        status
    }

    fn reset_discovery(&mut self) {
        self.rows_pending = false;
        self.background_discovery_pending = false;
        self.discovery_diag = json!({});
    }

    pub fn mark_session_lost(&mut self) {
        if self.host.is_some() && self.host_status() == HostStatus::Dead {
            self.session_lost = true;
            self.mode = "off".to_owned();
            self.language_requested = false;
            self.title_requested = false;
            self.state = "session-lost".to_owned();
            self.error = "host-exited".to_owned();
            self.language_ready = false;
            self.phase = "control".to_owned();
            self.pending = false;
            self.reset_discovery();
        }
    }

    pub fn handle(&mut self, request: &Value) -> RequestOutcome {
        self.idempotent = false;
        let Some(object) = request.as_object() else {
            return RequestOutcome::reject("request");
        };
        if object.get("protocol").and_then(Value::as_str) != Some(PROTOCOL) {
            return RequestOutcome::reject("protocol");
        }
        let Some(mode) = EngineMode::parse(object.get("mode")) else {
            return RequestOutcome::reject("mode");
        };

        if mode == EngineMode::Stop {
            self.language_requested = false;
            self.title_requested = false;
            self.mode = "stop".to_owned();
            self.state = "stopped".to_owned();
            self.error.clear();
            self.request_id = request_id(object.get("request_id"));
            self.language_ready = false;
            self.pending = false;
            self.phase = "control".to_owned();
            self.reset_discovery();
            return RequestOutcome::accept(true);
        }

        let (language_requested, title_requested) = match object.get("channels") {
            None => (mode == EngineMode::On, mode == EngineMode::On),
            Some(channels) => {
                let (Some(language), Some(title)) =
                    (channels["language"].as_bool(), channels["title"].as_bool())
                else {
                    return RequestOutcome::reject("channels");
                };
                if (language || title) != (mode == EngineMode::On) {
                    return RequestOutcome::reject("channels-mode");
                }
                (language, title)
            }
        };

        let Some(generation) = object
            .get("gen")
            .and_then(Value::as_u64)
            .filter(|value| *value > 0)
        else {
            return RequestOutcome::reject("gen");
        };
        let Some(actual) = self
            .probe
            .validate(object.get("host").unwrap_or(&Value::Null))
        else {
            return RequestOutcome::reject("host");
        };
        if generation < self.last_gen {
            return RequestOutcome::reject("stale-gen");
        }
        let changed_host = self.host.as_ref() != Some(&actual);
        if changed_host && self.host.is_some() {
            match self.host_status() {
                HostStatus::Alive => return RequestOutcome::reject("host-busy"),
                HostStatus::Unknown => return RequestOutcome::reject("host-unknown"),
                HostStatus::Dead => {}
            }
        }
        if generation == self.last_gen {
            if changed_host {
                return RequestOutcome::reject("stale-gen");
            }
            if mode.as_str() != self.mode {
                return RequestOutcome::reject("same-gen-mode");
            }
            if (language_requested, title_requested)
                != (self.language_requested, self.title_requested)
            {
                return RequestOutcome::reject("same-gen-channels");
            }
            self.idempotent = true;
            return RequestOutcome::accept(false);
        }

        if changed_host {
            self.session = Self::host_key(&actual);
            self.host = Some(actual);
            self.session_lost = false;
        }
        self.last_gen = generation;
        self.mode = mode.as_str().to_owned();
        self.language_requested = language_requested;
        self.title_requested = title_requested;
        self.state = "control-acked".to_owned();
        self.error.clear();
        self.request_id = request_id(object.get("request_id"));
        self.language_ready = false;
        self.phase = "language-pending".to_owned();
        self.pending = matches!(mode, EngineMode::On | EngineMode::Off);
        self.reset_discovery();
        RequestOutcome::accept(false)
    }

    /// Copy the language diagnostics shape into status-facing fields.
    pub fn sync_language_diag(&mut self, diagnostics: &Value) {
        self.take_language_diag(diagnostics.clone());
    }

    /// Move the large draw and popup tables directly from the agent response.
    pub fn take_language_diag(&mut self, mut diagnostics: Value) {
        let Some(object) = diagnostics.as_object_mut() else {
            self.draw_error = format!("diagnostics:{:.140}", diagnostics);
            return;
        };
        let mut table = |field: &str| object.remove(field).unwrap_or_else(|| json!({}));
        self.draw_stats = table("draw");
        self.popup_reasons = table("popup_reasons");
        self.identity = table("identity");
        self.popup_diag = table("popup");
        let text = |field: &str| diagnostics[field].as_str().unwrap_or_default().to_owned();
        self.draw_error = text("draw_error");
        self.map_error = text("map_error");
        self.popup_unsupported = diagnostics["popup_unsupported"].as_u64().unwrap_or(0);
        self.popup_error = text("popup_error");
        self.popup_restore_unknown = diagnostics["popup_restore_unknown"] == true;
        self.rows_pending = diagnostics["rows_pending"] == true;
        self.background_discovery_pending = diagnostics["background_discovery_pending"] == true;
        self.stop_stage = text("stop_stage");
        self.stop_reason = text("stop_reason");
        self.stop_detail = text("stop_detail");
    }
}

fn request_id(value: Option<&Value>) -> String {
    match value {
        None | Some(Value::Null) => String::new(),
        Some(Value::String(text)) => text.clone(),
        Some(other) => other.to_string(),
    }
}

fn unix_time() -> f64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_secs_f64())
        .unwrap_or(0.0)
}
