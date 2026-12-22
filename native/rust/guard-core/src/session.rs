//! UI-side engine intent and receipt interpretation, ported from
//! `app.engine_session`.

use serde_json::Value;

pub type HostTuple = (u32, u64, String);

pub fn host_identity(host: &Value) -> Option<HostTuple> {
    let host = host.as_object()?;
    let pid = host.get("pid")?.as_u64()?;
    let ctime = host.get("ctime")?.as_u64()?;
    let image = host.get("image")?.as_str()?;
    if pid == 0 || pid > u32::MAX as u64 || ctime == 0 || image.is_empty() {
        return None;
    }
    Some((pid as u32, ctime, normalize_host_image(image)))
}

pub fn normalize_host_image(image: &str) -> String {
    image.replace('/', "\\").to_lowercase()
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct LanguageCommand {
    pub host: HostTuple,
    pub mode: String,
    pub generation: u64,
}

impl LanguageCommand {
    pub fn receipt_phase(&self, status: &Value, title: Option<bool>) -> &'static str {
        let expected_mode = if title == Some(true) {
            "on"
        } else {
            &self.mode
        };
        if status.get("ack_gen").and_then(Value::as_u64) != Some(self.generation)
            || status.get("mode").and_then(Value::as_str) != Some(expected_mode)
            || status.get("host").and_then(host_identity).as_ref() != Some(&self.host)
        {
            return "waiting-receipt";
        }
        if let Some(title) = title {
            let Some(channels) = status.get("channels").and_then(Value::as_object) else {
                return "waiting-receipt";
            };
            if channels.len() != 2
                || channels.get("language").and_then(Value::as_bool) != Some(self.mode == "on")
                || channels.get("title").and_then(Value::as_bool) != Some(title)
            {
                return "waiting-receipt";
            }
        }
        if status.get("gen").and_then(Value::as_u64) == Some(self.generation)
            && status.get("applied_gen").and_then(Value::as_u64) == Some(self.generation)
            && status.get("language_ready").and_then(Value::as_bool) == Some(true)
        {
            return "applied";
        }
        "acknowledged"
    }

    pub fn acknowledged(&self, status: &Value) -> bool {
        self.receipt_phase(status, None) != "waiting-receipt"
    }

    pub fn applied(&self, status: &Value) -> bool {
        self.receipt_phase(status, None) == "applied"
    }

    pub fn matches_session(&self, session: &BackgroundSession) -> bool {
        self.mode == "on"
            && self.generation == session.generation
            && self.host.0 == session.host_pid
            && self.host.1 == session.host_ctime
            && self.host.2 == session.host_image
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct BackgroundSession {
    pub generation: u64,
    pub host_pid: u32,
    pub host_ctime: u64,
    pub host_image: String,
}

impl BackgroundSession {
    pub fn from_value(value: &Value) -> Option<Self> {
        let object = value.as_object()?;
        Some(Self {
            generation: object.get("gen")?.as_u64()?,
            host_pid: u32::try_from(object.get("host_pid")?.as_u64()?).ok()?,
            host_ctime: object.get("host_ctime")?.as_u64()?,
            host_image: object.get("host_image")?.as_str()?.to_owned(),
        })
    }
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum EngineOperation {
    #[default]
    Idle,
    Starting,
    Stopping,
}

#[derive(Clone, Debug, Default)]
pub struct EngineSessionState {
    pub effect_request: Option<bool>,
    pub language_request: Option<bool>,
    pub effect_generation: u64,
    pub language_generation: u64,
    pub language_host: Option<HostTuple>,
    pub sent_language_command: Option<LanguageCommand>,
    pub reopened_background: Option<BackgroundSession>,
    pub effect_receipt: Option<(u64, HostTuple, bool)>,
    pub effect_unsupported: Option<(u64, HostTuple)>,
    pub operation: EngineOperation,
    pub stop_result: Option<bool>,
}

impl EngineOperation {
    pub fn is_idle(self) -> bool {
        self == Self::Idle
    }
}

impl EngineSessionState {
    pub fn busy(&self) -> bool {
        !self.operation.is_idle()
    }

    pub fn stop_status(&self) -> &'static str {
        if self.operation == EngineOperation::Stopping {
            return "正在停止引擎";
        }
        if self.stop_result == Some(false) {
            return "未确认引擎已停止";
        }
        if self.stop_result == Some(true) {
            return "引擎已停止";
        }
        ""
    }

    pub fn begin(&mut self, operation: EngineOperation) {
        self.operation = operation;
        self.stop_result = None;
    }

    pub fn finish(&mut self, stop_result: Option<bool>) {
        self.operation = EngineOperation::Idle;
        self.stop_result = stop_result;
    }

    pub fn requested_language_command(&self, enabled: bool) -> Option<LanguageCommand> {
        let host = self.language_host.clone()?;
        if self.language_generation == 0 {
            return None;
        }
        Some(LanguageCommand {
            host,
            mode: if enabled { "on" } else { "off" }.to_owned(),
            generation: self.language_generation,
        })
    }

    pub fn channels(&self, effect_default: bool, language_default: bool) -> [bool; 3] {
        [
            self.effect_request.unwrap_or(effect_default),
            self.language_request.unwrap_or(language_default),
            self.language_request.unwrap_or(language_default),
        ]
    }

    pub fn request_effect(&mut self, enabled: bool) -> u64 {
        self.effect_request = Some(enabled);
        self.effect_generation += 1;
        self.effect_receipt = None;
        self.effect_unsupported = None;
        self.effect_generation
    }

    pub fn request_language(&mut self, enabled: bool, now: u64) {
        self.language_request = Some(enabled);
        self.refresh_language(now);
    }

    pub fn refresh_language(&mut self, now: u64) {
        self.language_generation = now.max(self.language_generation.saturating_add(1));
    }

    pub fn resume_background(&mut self, session: Option<BackgroundSession>) {
        self.reopened_background = session;
        if let Some(session) = &self.reopened_background {
            self.language_request = Some(true);
            self.language_generation = session.generation;
            self.language_host = Some((session.host_pid, session.host_ctime, session.host_image.clone()));
            self.sent_language_command = self.requested_language_command(true);
        }
    }

    pub fn language_command(
        &mut self,
        host: HostTuple,
        enabled: bool,
        now: u64,
    ) -> Option<LanguageCommand> {
        if self.language_host.as_ref() != Some(&host) || self.language_generation == 0 {
            self.language_host = Some(host);
            self.refresh_language(now);
            self.sent_language_command = None;
        }
        self.requested_language_command(enabled)
    }

    pub fn effect_phase(
        &self,
        enabled: bool,
        running: bool,
        confirmed: bool,
        host: Option<&HostTuple>,
    ) -> &'static str {
        if !running {
            return if enabled { "waiting-engine" } else { "idle" };
        }
        if confirmed && let Some(host) = host {
            if enabled && matches!(&self.effect_unsupported,
                Some((generation, target)) if *generation == self.effect_generation && target == host)
            {
                return "unsupported";
            }
            if matches!(&self.effect_receipt,
                Some((generation, target, on)) if *generation == self.effect_generation
                    && target == host && *on == enabled)
            {
                return if enabled { "ready" } else { "paused" };
            }
        }
        if !enabled && self.effect_request.is_none() {
            return "idle";
        }
        "waiting-receipt"
    }

    pub fn language_phase(
        &self,
        enabled: bool,
        status: &Value,
        running: bool,
        confirmed: bool,
    ) -> &'static str {
        if !running {
            return if enabled { "waiting-engine" } else { "idle" };
        }
        if confirmed && let Some(command) = self.requested_language_command(enabled) {
            return command.receipt_phase(status, None);
        }
        "waiting-receipt"
    }
}

pub fn background_ready(
    status: &Value,
    confirmed: bool,
    engine_enabled: bool,
    effects_controller: bool,
    language_requested: bool,
    language_configured: bool,
    language_command: Option<&LanguageCommand>,
) -> bool {
    if !(confirmed && engine_enabled) {
        return false;
    }
    if effects_controller {
        return true;
    }
    language_requested
        && language_configured
        && status.get("mode").and_then(Value::as_str) == Some("on")
        && status.get("language_ready").and_then(Value::as_bool) == Some(true)
        && language_command.is_none_or(|command| command.applied(status))
}
