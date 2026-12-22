use std::{
    collections::{BTreeMap, BTreeSet},
    path::{Path, PathBuf},
    sync::Arc,
    thread,
    time::{Duration, Instant},
};

use aelocalizer_frida_host::{
    Host, HostConfig, HostError, HostEvent, HostRpcHandle, HostStartupTiming, ScriptMessage,
};
use serde_json::{Value, json};

use crate::agent::{Agent, AgentError};

pub type Mapping = BTreeMap<String, Value>;

/// Build fresh profiles for each new session, including a restart at the same path.
pub type AgentFactory =
    Arc<dyn Fn(&LanguageTarget, &Mapping) -> Result<Agent, String> + Send + Sync>;

const DEFAULT_AGENT_RELATIVE: &str = "guard_runtime/rust/language/agent.js";
const MAX_VISIBLE_STREAMS: usize = 128;

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum SessionPhase {
    #[default]
    Idle,
    Starting,
    Ready,
    Degraded,
    Failed,
    Closed,
}

impl SessionPhase {
    fn as_str(self) -> &'static str {
        match self {
            Self::Idle => "idle",
            Self::Starting => "starting",
            Self::Ready => "ready",
            Self::Degraded => "degraded",
            Self::Failed => "failed",
            Self::Closed => "closed",
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct LanguageTarget {
    pub pid: u32,
    pub ctime: u64,
    pub image: String,
}

impl LanguageTarget {
    fn json(&self) -> Value {
        json!({"pid": self.pid, "ctime": self.ctime, "image": self.image})
    }

    pub fn new(pid: u32, ctime: u64, image: impl Into<String>) -> Self {
        Self {
            pid,
            ctime,
            image: image.into(),
        }
    }
}

#[derive(Clone, Copy, Debug)]
pub struct LanguageConfig {
    pub command_timeout: Duration,
    pub ready_timeout: Duration,
    pub rpc_timeout: Duration,
    pub close_timeout: Duration,
    pub drain_timeout: Duration,
}

impl Default for LanguageConfig {
    fn default() -> Self {
        Self {
            command_timeout: Duration::from_secs(15),
            ready_timeout: Duration::from_secs(15),
            rpc_timeout: Duration::from_secs(5),
            close_timeout: Duration::from_secs(5),
            drain_timeout: Duration::from_secs(2),
        }
    }
}

impl LanguageConfig {
    fn host_config(self) -> HostConfig {
        HostConfig {
            command_timeout: self.command_timeout,
            shutdown_timeout: self.close_timeout,
            ..HostConfig::default()
        }
    }
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct SessionOutcome {
    pub ready: bool,
    pub error: String,
}

impl SessionOutcome {
    pub fn ready() -> Self {
        Self {
            ready: true,
            error: String::new(),
        }
    }

    pub fn unavailable(detail: impl Into<String>) -> Self {
        Self {
            ready: false,
            error: detail.into(),
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct CloseReport {
    /// The script/session handles were released.
    pub released: bool,
    /// `mode(false)`/drain could not prove every native write was restored.
    pub restore_unknown: bool,
}

#[derive(Default)]
pub struct FridaLanguage {
    agent_path: Option<PathBuf>,
    agent_factory: Option<AgentFactory>,
    agent: Option<Agent>,
    config: LanguageConfig,
    host: Option<Host>,
    target: Option<LanguageTarget>,
    phase: SessionPhase,
    frida_version: String,
    agent_profile_ms: Option<u64>,
    frida_startup: Option<HostStartupTiming>,
    frida_open_ms: Option<u64>,
    frida_attach_ms: Option<u64>,
    agent_init_ms: Option<u64>,
    close_steps: Value,
    enabled: Option<bool>,
    wire: u64,
    applied_gen: u64,
    mapping: Option<Mapping>,
    stats: Value,
    observed: Value,
    error: String,
    map_error: String,
    messages: u64,
    messages_dropped: u64,
    error_count: u64,
    sessions: u64,
    visible_streams: BTreeSet<u64>,
    restore_unknown: bool,
    release_failed: bool,
}

impl FridaLanguage {
    /// Resolve `AELOC_LANGUAGE_AGENT`, falling back to the deployed agent
    /// path under the data root. The file is read on first apply so a guard
    /// started before deployment does not cache a stale miss.
    pub fn from_environment(data_root: impl AsRef<Path>, config: LanguageConfig) -> Self {
        let explicit = std::env::var_os("AELOC_LANGUAGE_AGENT").filter(|value| !value.is_empty());
        let default = data_root.as_ref().join(DEFAULT_AGENT_RELATIVE);
        let agent_path = explicit.map(PathBuf::from).or(Some(default));
        Self::with_agent_path(agent_path, config)
    }

    pub fn with_agent_path(agent_path: Option<PathBuf>, config: LanguageConfig) -> Self {
        let mut language = Self::default();
        language.agent_path = agent_path;
        language.config = config;
        language.stats = json!({});
        language
    }

    pub fn with_agent(agent: Agent, config: LanguageConfig) -> Self {
        let mut language = Self::with_agent_path(None, config);
        language.agent = Some(agent);
        language
    }

    pub fn with_agent_factory(factory: AgentFactory, config: LanguageConfig) -> Self {
        let mut language = Self::with_agent_path(None, config);
        language.agent_factory = Some(factory);
        language
    }

    pub fn phase(&self) -> SessionPhase {
        self.phase
    }

    pub fn is_ready(&self) -> bool {
        self.phase == SessionPhase::Ready
    }

    pub fn apply(
        &mut self, enabled: bool, target: &LanguageTarget, generation: u64, mapping: &Mapping,
    ) -> SessionOutcome {
        self.sync(Some(target), enabled, generation, mapping)
    }

    pub fn refresh(&mut self, enabled: bool, generation: u64, mapping: &Mapping) -> SessionOutcome {
        self.sync(None, enabled, generation, mapping)
    }

    fn sync(
        &mut self, target: Option<&LanguageTarget>, enabled: bool, generation: u64, mapping: &Mapping,
    ) -> SessionOutcome {
        if generation < self.applied_gen {
            return SessionOutcome::unavailable("stale-generation");
        }
        if self.host.is_some() {
            self.drain_events();
            if self.phase == SessionPhase::Failed {
                self.release();
                return SessionOutcome::unavailable(self.error.clone());
            }
            if target.is_some() && self.target.as_ref() != target && !self.close().released {
                return SessionOutcome::unavailable("previous-language-session-close-failed");
            }
        }
        let starting = self.host.is_none();
        if starting {
            let Some(target) = target else {
                return SessionOutcome::unavailable(if self.error.is_empty() {
                    "language-session-not-connected".into()
                } else { self.error.clone() });
            };
            if let Err(error) = self.connect(target, mapping) {
                self.error = error;
                self.phase = SessionPhase::Failed;
                self.release();
                return SessionOutcome::unavailable(self.error.clone());
            }
        }
        if let Err(error) = self.update(enabled, mapping) {
            self.error = error;
            self.phase = SessionPhase::Degraded;
            self.drain_events();
            if self.phase == SessionPhase::Failed {
                self.release();
            } else if starting {
                // An ON call may already have taken effect before a stats failure.
                if self.enabled.is_some() || self.restore_unknown {
                    self.close();
                } else {
                    self.release();
                }
                if self.host.is_none() {
                    self.phase = SessionPhase::Failed;
                }
            }
            return SessionOutcome::unavailable(self.error.clone());
        }
        if starting {
            self.sessions += 1;
        }
        self.applied_gen = generation;
        self.phase = SessionPhase::Ready;
        self.error.clear();
        SessionOutcome::ready()
    }

    fn update(&mut self, enabled: bool, mapping: &Mapping) -> Result<(), String> {
        // Stop drawing before changing the map. Enable only after the map is acknowledged.
        if !enabled && (self.enabled == Some(true) || self.restore_unknown) {
            self.set_mode(false)?;
        }
        if self.mapping.as_ref() != Some(mapping) {
            let payload = Value::Object(mapping.iter().map(|(k, v)| (k.clone(), v.clone())).collect());
            let result = self.rpc(|a| &a.rpc.set_map, vec![payload], self.config.rpc_timeout);
            let not_submitted = result.as_ref().is_err_and(HostError::rpc_not_submitted);
            if let Err(error) = result.map_err(|e| failure("map", e))
                .and_then(|v| accepted(v, "map"))
            {
                if !not_submitted {
                    self.mapping = None;
                }
                self.map_error = error.clone();
                return Err(error);
            }
            self.mapping = Some(mapping.clone());
        }
        self.map_error.clear();
        if self.enabled != Some(enabled) || self.restore_unknown {
            self.set_mode(enabled)?;
        }
        self.refresh_stats()?;
        if let Some(actual) = self.stats.get("enabled").and_then(Value::as_bool)
            && actual != enabled
        {
            self.enabled = None;
            self.restore_unknown = true;
            return Err("language-stats:mode-mismatch".into());
        }
        Ok(())
    }

    pub fn diagnostics(&self) -> Value {
        let agent = self.agent.as_ref().map_or("", |a| a.name.as_str());
        let mut draw = self.stats.clone();
        draw["agent"] = json!(agent);
        draw["phase"] = json!(self.phase.as_str());
        draw["messages"] = json!(self.messages);
        draw["messages_dropped"] = json!(self.messages_dropped);
        draw["error_count"] = json!(self.error_count);
        draw["sessions"] = json!(self.sessions);
        draw["agent_profile_ms"] = json!(self.agent_profile_ms);
        draw["frida_startup"] = self.frida_startup.map_or(Value::Null, |timing| json!({
            "runtime_init_us": timing.runtime_init.as_micros(),
            "device_manager_us": timing.device_manager.as_micros(),
            "local_device_us": timing.local_device.as_micros(),
        }));
        draw["frida_open_ms"] = json!(self.frida_open_ms);
        draw["frida_attach_ms"] = json!(self.frida_attach_ms);
        draw["agent_init_ms"] = json!(self.agent_init_ms);
        draw["visible_streams"] = json!(self.visible_streams.len());
        if !self.close_steps.is_null() {
            draw["close_steps"] = self.close_steps.clone();
        }
        if !self.frida_version.is_empty() {
            draw["frida_version"] = json!(self.frida_version);
        }
        let mut diag = json!({
            "draw_error": self.error, "map_error": self.map_error,
            "popup": {}, "popup_error": "", "popup_restore_unknown": self.restore_unknown,
            "identity": {
                "source": "rust-frida", "agent": agent, "frida_version": self.frida_version,
                "target": self.target.as_ref().map(LanguageTarget::json),
            },
            "rows_pending": false, "background_discovery_pending": false,
            "stop_stage": "", "stop_reason": "", "stop_detail": "",
        });
        diag["draw"] = draw;
        diag
    }

    pub fn observe(&mut self) -> Value {
        if !self.is_ready() {
            return Value::Null;
        }
        match self.rpc(|a| &a.rpc.observe, vec![], self.config.rpc_timeout) {
            Ok(Value::Object(mut rows)) => {
                rows.insert("host".into(), self.target.as_ref().map_or(Value::Null, LanguageTarget::json));
                self.observed = Value::Object(rows);
                return self.observed.clone();
            }
            Ok(_) => self.error = "language-observe:not-an-object".into(),
            Err(error) => self.error = failure("observe", error),
        }
        self.error_count += 1;
        Value::Null
    }

    /// Keep the session attached until OFF and an idle paint queue are confirmed.
    pub fn close(&mut self) -> CloseReport {
        if self.host.is_none() {
            self.clear_session_state();
            self.phase = SessionPhase::Closed;
            return CloseReport {
                released: !self.release_failed,
                restore_unknown: self.restore_unknown || self.release_failed,
            };
        }
        self.close_steps = json!({});
        let start = Instant::now();
        self.drain_events();
        self.close_steps["events_us"] = json!(start.elapsed().as_micros());
        if self.phase != SessionPhase::Failed && let Err(error) = self.restore() {
            // A target can exit while OFF is in flight. Only a lifecycle event proves loss.
            self.drain_events();
            if self.phase != SessionPhase::Failed {
                self.error = error;
                self.phase = SessionPhase::Degraded;
                self.restore_unknown = true;
                return CloseReport { released: false, restore_unknown: true };
            }
        }
        self.restore_unknown = false;
        let released = self.release();
        self.release_failed = !released;
        self.phase = SessionPhase::Closed;
        CloseReport { released, restore_unknown: self.restore_unknown || self.release_failed }
    }

    fn restore(&mut self) -> Result<(), String> {
        if self.enabled == Some(true) || self.restore_unknown {
            let start = Instant::now();
            let result = self.set_mode(false);
            self.close_steps["mode_off_us"] = json!(start.elapsed().as_micros());
            result?;
        }
        let start = Instant::now();
        let result = self.drain_until_idle();
        self.close_steps["drain_us"] = json!(start.elapsed().as_micros());
        result
    }

    fn release(&mut self) -> bool {
        let mut released = true;
        if let Some(host) = self.host.take() {
            let start = Instant::now();
            if let Err(error) = host.unload_script() {
                self.error.push_str(&format!("; language-close-unload:{error}"));
                self.restore_unknown = true;
            }
            self.close_steps["unload_us"] = json!(start.elapsed().as_micros());
            let start = Instant::now();
            if let Err(error) = host.shutdown() {
                self.error.push_str(&format!("; language-close-shutdown:{error}"));
                released = false;
            }
            self.close_steps["shutdown_us"] = json!(start.elapsed().as_micros());
        }
        self.clear_session_state();
        released
    }

    fn clear_session_state(&mut self) {
        self.target = None;
        self.enabled = None;
        self.mapping = None;
        self.visible_streams.clear();
        // A new process at the same image path can be a different build.
        if self.agent_factory.is_some() {
            self.agent = None;
        }
    }

    pub fn target(&self) -> Option<&LanguageTarget> {
        self.target.as_ref()
    }

    /// A changed session, mode or successfully applied map needs a fresh paint.
    pub fn presentation_state(&self) -> Option<(u64, bool, u64)> {
        let sequence = self.stats.get("map_seq").and_then(Value::as_u64)?;
        Some((self.sessions, self.enabled?, sequence))
    }

    /// RPC-only view of the verified session's loaded script.
    ///
    /// Auxiliary owners (popup definitions, effect titles) share the one
    /// production agent instead of opening a second host session. The handle
    /// stops accepting calls as soon as this session shuts down.
    pub fn rpc_handle(&self) -> Option<HostRpcHandle> {
        self.host.as_ref().map(Host::rpc_handle)
    }

    pub fn observed(&self) -> &Value {
        &self.observed
    }

    /// Current visible activity stream addresses reported by the agent.
    ///
    /// These are read-only hints for popup discovery. The set is replaced by
    /// each agent snapshot and cleared when the target/session changes.
    pub fn popup_streams(&self) -> Vec<u64> {
        self.visible_streams.iter().copied().collect()
    }

    fn connect(&mut self, target: &LanguageTarget, mapping: &Mapping) -> Result<(), String> {
        self.phase = SessionPhase::Starting;
        self.error.clear();
        self.map_error.clear();
        self.restore_unknown = false;
        self.release_failed = false;
        self.stats = json!({});
        self.observed = Value::Null;
        self.close_steps = Value::Null;
        self.frida_startup = None;
        self.frida_open_ms = None;
        self.frida_attach_ms = None;
        self.agent_init_ms = None;
        if let Some(factory) = &self.agent_factory {
            let start = Instant::now();
            let agent = factory(target, mapping);
            self.agent_profile_ms = Some(elapsed_ms(start));
            self.agent = Some(agent?);
        } else if self.agent.is_none() {
            let path = self.agent_path.as_ref().ok_or("rust-language-agent-missing")?;
            self.agent = Some(Agent::load(path).map_err(|e| agent_error_text(path, e))?);
        }

        let start = Instant::now();
        let host = Host::spawn(self.config.host_config()).map_err(|e| failure("open", e))?;
        let ready = host.wait_ready(self.config.ready_timeout).map_err(|e| failure("ready", e))?;
        self.frida_open_ms = Some(elapsed_ms(start));
        self.frida_startup = ready.startup;
        self.frida_version = ready.frida_version;
        let start = Instant::now();
        host.attach(target.pid).map_err(|e| failure("attach", e))?;
        self.frida_attach_ms = Some(elapsed_ms(start));
        let start = Instant::now();
        let agent = self.agent.as_mut().expect("agent resolved before attach");
        let source = if self.agent_factory.is_some() {
            std::mem::take(&mut agent.source)
        } else {
            agent.source.clone()
        };
        host.load_script(source, &agent.name).map_err(|e| failure("load", e))?;
        self.host = Some(host);
        self.drain_events();
        if self.phase == SessionPhase::Failed {
            return Err(self.error.clone());
        }
        let ready = self.rpc(|a| &a.rpc.ready, vec![], self.config.ready_timeout)
            .map_err(|e| failure("agent-ready", e))?;
        accepted(ready, "agent-ready")?;
        self.agent_init_ms = Some(elapsed_ms(start));
        self.target = Some(target.clone());
        Ok(())
    }

    fn rpc(
        &self, method: impl FnOnce(&Agent) -> &str, args: Vec<Value>, timeout: Duration,
    ) -> Result<Value, HostError> {
        let (Some(host), Some(agent)) = (&self.host, &self.agent) else {
            return Err(HostError::InvalidState("not-connected".into()));
        };
        host.rpc_owned(method(agent), args, timeout)
    }

    fn set_mode(&mut self, enabled: bool) -> Result<(), String> {
        self.wire = self.wire.saturating_add(1);
        let args = vec![json!(enabled), json!(self.wire)];
        let result = self.rpc(|a| &a.rpc.mode, args, self.config.rpc_timeout);
        if let Err(error) = &result && !error.rpc_not_submitted() {
            // 派发后丢失回执时，远端可能已切换模式，关闭前必须重新确认还原。
            self.enabled = None;
            self.restore_unknown = true;
        }
        accepted(result.map_err(|e| failure("mode", e))?, "mode")?;
        self.enabled = Some(enabled);
        self.restore_unknown = false;
        Ok(())
    }

    fn refresh_stats(&mut self) -> Result<(), String> {
        let stats = self.rpc(|a| &a.rpc.stats, vec![], self.config.rpc_timeout)
            .map_err(|e| failure("stats", e))?;
        if !stats.is_object() {
            return Err("language-stats:not-an-object".into());
        }
        self.stats = stats;
        Ok(())
    }

    fn drain_until_idle(&mut self) -> Result<(), String> {
        let deadline = Instant::now() + self.config.drain_timeout;
        loop {
            self.drain_events();
            if self.phase == SessionPhase::Failed {
                return Ok(());
            }
            self.refresh_stats()?;
            let (Some(pending), Some(active)) = (self.stats.get("pending"), self.stats.get("active")) else {
                return Err("language-drain-stats-incomplete".into());
            };
            if stat_zero(pending) && stat_zero(active) {
                return Ok(());
            }
            if Instant::now() >= deadline {
                return Err("language-close-drain-timeout".into());
            }
            thread::sleep(Duration::from_millis(20));
        }
    }

    fn drain_events(&mut self) {
        while let Some(host) = &self.host {
            match host.try_event() {
                Ok(Some(event)) => self.accept_event(event),
                Ok(None) => break,
                Err(error) => {
                    self.accept_event(HostEvent::Fatal { error: error.to_string() });
                    break;
                }
            }
        }
    }

    fn accept_event(&mut self, event: HostEvent) {
        if self.phase == SessionPhase::Failed {
            return;
        }
        self.error = match event {
            HostEvent::Message(message) => {
                self.messages += 1;
                self.ingest_message(message);
                return;
            }
            HostEvent::MessagesDropped { count } => {
                self.messages_dropped = self.messages_dropped.saturating_add(count);
                if self.error.is_empty() {
                    self.error = format!("language-messages-dropped:{count}");
                }
                return;
            }
            HostEvent::SessionDetached { expected: false, .. } => "language-target-detached".into(),
            HostEvent::ScriptDestroyed => "language-script-destroyed".into(),
            HostEvent::Fatal { error } => format!("language-actor-failed:{}", short(&error)),
            HostEvent::Stopped => "language-actor-stopped".into(),
            _ => return,
        };
        self.visible_streams.clear();
        self.phase = SessionPhase::Failed;
    }

    fn ingest_message(&mut self, message: ScriptMessage) {
        let value: Value = match serde_json::from_str(&message.json) {
            Ok(value) => value,
            Err(error) => {
                self.error_count += 1;
                self.error = format!("language-message:{error}");
                eprintln!("{}", self.error);
                return;
            }
        };
        if value.get("type").and_then(Value::as_str) == Some("error") {
            let detail = value
                .get("description")
                .and_then(Value::as_str)
                .unwrap_or("agent script error");
            self.error = format!("language-script:{}", short(detail));
            self.error_count = self.error_count.saturating_add(1);
            return;
        }
        let Some(payload) = value.get("payload").and_then(Value::as_object) else {
            return;
        };
        if let Some(error) = payload.get("error").and_then(Value::as_str) {
            self.error = format!("language-agent:{}", short(error));
            self.error_count = self.error_count.saturating_add(1);
        }
        if let Some(streams) = payload.get("popup_streams").and_then(Value::as_array) {
            let mut visible = BTreeSet::new();
            for item in streams.iter().take(MAX_VISIBLE_STREAMS) {
                let address = item
                    .as_str()
                    .and_then(|text| u64::from_str_radix(text.trim_start_matches("0x"), 16).ok())
                    .or_else(|| item.as_u64());
                if let Some(address) = address.filter(|address| {
                    *address > 0 && *address < 0x8000_0000_0000 && *address % 8 == 0
                }) {
                    visible.insert(address);
                }
            }
            self.visible_streams = visible;
        }
    }
}

fn failure(stage: &str, error: impl std::fmt::Display) -> String {
    format!("language-{stage}:{}", short(&error.to_string()))
}

fn accepted(value: Value, operation: &str) -> Result<(), String> {
    if truthy(&value) {
        Ok(())
    } else {
        Err(format!("language-{operation}:agent rejected {operation}"))
    }
}

fn elapsed_ms(started: Instant) -> u64 {
    u64::try_from(started.elapsed().as_millis()).unwrap_or(u64::MAX)
}

impl Drop for FridaLanguage {
    fn drop(&mut self) {
        if self.host.is_some() && !self.close().released {
            eprintln!("language release incomplete: {}", self.error);
        }
    }
}

fn agent_error_text(path: &Path, error: AgentError) -> String {
    match error {
        AgentError::Io { .. } => format!("rust-language-agent-missing:{}", path.display()),
        other => format!("rust-language-agent-invalid:{}", short(&other.to_string())),
    }
}

fn stat_zero(value: &Value) -> bool {
    match value {
        Value::Bool(value) => !*value,
        Value::Number(number) => number.as_u64() == Some(0),
        Value::Null => true,
        _ => false,
    }
}

fn truthy(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Bool(value) => *value,
        Value::Number(number) => number.as_f64().is_some_and(|value| value != 0.0),
        Value::String(text) => !text.is_empty(),
        Value::Array(items) => !items.is_empty(),
        Value::Object(items) => !items.is_empty(),
    }
}

fn short(value: &str) -> String {
    value.chars().take(200).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn language() -> FridaLanguage {
        FridaLanguage::with_agent_path(None, LanguageConfig::default())
    }

    fn message(value: Value) -> ScriptMessage {
        ScriptMessage {
            json: value.to_string(),
            data: None,
        }
    }

    fn streams(values: &[Value]) -> ScriptMessage {
        message(json!({"payload": {"popup_streams": values}}))
    }

    #[test]
    fn popup_stream_messages_replace_the_snapshot_and_filter_invalid_addresses() {
        let mut language = language();
        language.ingest_message(streams(&[
            json!("0x1000"),
            json!("0x1008"),
            json!(4096),
            json!("0x1001"),
            json!("0x0"),
            json!("0x800000000000"),
            json!("not-an-address"),
        ]));
        assert_eq!(language.popup_streams(), vec![0x1000, 0x1008]);

        language.ingest_message(streams(&[json!("0x2000")]));
        assert_eq!(
            language.popup_streams(),
            vec![0x2000],
            "each agent snapshot must replace stale stream addresses"
        );

        language.ingest_message(streams(&[]));
        assert!(language.popup_streams().is_empty());
    }

    #[test]
    fn popup_streams_are_bounded() {
        let mut language = language();
        let values: Vec<Value> = (0..200)
            .map(|index| json!(format!("0x{:x}", 0x1000 + index * 8)))
            .collect();
        language.ingest_message(streams(&values));
        let streams = language.popup_streams();
        assert_eq!(streams.len(), MAX_VISIBLE_STREAMS);
        assert_eq!(streams.last().copied(), Some(0x1000 + 127 * 8));
    }

    #[test]
    fn popup_streams_clear_on_disconnect_close_and_state_reset() {
        let mut language = language();
        language.ingest_message(streams(&[json!("0x1000")]));
        language.accept_event(HostEvent::Stopped);
        assert!(language.popup_streams().is_empty());

        language.ingest_message(streams(&[json!("0x2000")]));
        language.clear_session_state();
        assert!(language.popup_streams().is_empty());

        language.ingest_message(streams(&[json!("0x3000")]));
        assert!(language.close().released);
        assert!(language.popup_streams().is_empty());
        assert!(language.target().is_none());
    }

    #[test]
    fn destroyed_script_keeps_its_error_when_stale_messages_arrive() {
        let mut language = language();
        language.ingest_message(streams(&[json!("0x1000")]));
        language.accept_event(HostEvent::ScriptDestroyed);
        language.accept_event(HostEvent::Message(streams(&[json!("0x2000")])));
        language.accept_event(HostEvent::Message(message(json!({
            "type": "error",
            "description": "queued script error",
        }))));
        assert_eq!(language.phase(), SessionPhase::Failed);
        assert!(!language.is_ready());
        assert!(language.popup_streams().is_empty());
        assert_eq!(
            language.diagnostics()["draw_error"],
            "language-script-destroyed",
        );
    }

    #[test]
    fn unsent_updates_keep_the_last_confirmed_map_and_mode() {
        let mut language = language();
        language.agent = Some(Agent::from_source("idle", "rpc.exports = {};"));
        language.host = Some(Host::spawn(language.config.host_config()).unwrap());
        language.config.rpc_timeout = Duration::ZERO;
        language.enabled = Some(true);
        let previous = Mapping::from([("Example".to_owned(), json!("示例"))]);
        language.mapping = Some(previous.clone());

        let map_error = language.update(true, &Mapping::new()).unwrap_err();
        assert!(map_error.contains("not submitted"), "{map_error}");
        assert_eq!(language.mapping.as_ref(), Some(&previous));
        let mode_error = language.update(false, &previous).unwrap_err();
        assert!(mode_error.contains("not submitted"), "{mode_error}");
        assert_eq!(language.enabled, Some(true));
        assert!(!language.restore_unknown);
        language.host.take().unwrap().shutdown().unwrap();
    }
}
