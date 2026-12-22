//! Application-side engine intent and host-bound status receipts.

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(try_from = "HostIdentityRecord")]
pub struct HostIdentity {
    pub pid: u32,
    pub ctime: u64,
    pub image: String,
}

#[derive(Deserialize)]
struct HostIdentityRecord {
    pid: u32,
    ctime: u64,
    image: String,
}

impl TryFrom<HostIdentityRecord> for HostIdentity {
    type Error = &'static str;

    fn try_from(record: HostIdentityRecord) -> Result<Self, Self::Error> {
        Self::new(record.pid, record.ctime, &record.image).ok_or("invalid host identity")
    }
}

impl HostIdentity {
    pub fn new(pid: u32, ctime: u64, image: &str) -> Option<Self> {
        if pid == 0 || ctime == 0 || image.is_empty() {
            return None;
        }
        Some(Self { pid, ctime, image: image.replace('/', "\\").to_lowercase() })
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum LanguageMode {
    On,
    Off,
}

impl From<bool> for LanguageMode {
    fn from(enabled: bool) -> Self {
        if enabled { Self::On } else { Self::Off }
    }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct RuntimeReceipt {
    pub host: Option<HostIdentity>,
    pub mode: Option<LanguageMode>,
    #[serde(rename = "ack_gen")]
    pub acknowledgement: Option<u64>,
    #[serde(rename = "gen")]
    pub revision: Option<u64>,
    #[serde(rename = "applied_gen")]
    pub applied: Option<u64>,
    #[serde(rename = "language_ready", default)]
    pub ready: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct LanguageCommand {
    pub host: HostIdentity,
    pub mode: LanguageMode,
    pub generation: u64,
}

impl LanguageCommand {
    pub fn acknowledged(&self, receipt: &RuntimeReceipt) -> bool {
        receipt.acknowledged(&self.host, self.mode, self.generation)
    }

    pub fn applied(&self, receipt: &RuntimeReceipt) -> bool {
        self.acknowledged(receipt) && receipt.ready_at(self.generation)
    }
}

impl RuntimeReceipt {
    fn acknowledged(&self, host: &HostIdentity, mode: LanguageMode, generation: u64) -> bool {
        self.host.as_ref() == Some(host) && self.mode == Some(mode)
            && self.acknowledgement == Some(generation)
    }

    fn ready_at(&self, generation: u64) -> bool {
        self.ready && self.revision == Some(generation) && self.applied == Some(generation)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum EngineOperation {
    #[default]
    Idle,
    Starting,
    Stopping,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum ChannelPhase {
    Idle,
    WaitingEngine,
    WaitingReceipt,
    Unsupported,
    Ready,
    Paused,
    Acknowledged,
    Applied,
}

#[derive(Debug, Clone, Default)]
pub struct EngineSession {
    pub effect_request: Option<bool>,
    pub language_request: Option<bool>,
    pub effect_generation: u64,
    pub language_generation: u64,
    pub operation: EngineOperation,
    pub sent_language_command: Option<LanguageCommand>,
    language_host: Option<HostIdentity>,
    effect_result: Option<(u64, HostIdentity, bool)>,
    effect_unsupported: Option<(u64, HostIdentity)>,
    stop_result: Option<bool>,
}

impl EngineSession {
    pub fn busy(&self) -> bool {
        self.operation != EngineOperation::Idle
    }

    pub fn stop_status(&self) -> &'static str {
        if self.operation == EngineOperation::Stopping {
            return "正在停止引擎";
        }
        match self.stop_result {
            Some(false) => "未确认引擎已停止",
            Some(true) => "引擎已停止",
            None => "",
        }
    }

    pub fn begin(&mut self, operation: EngineOperation) {
        self.operation = operation;
        self.stop_result = None;
    }

    pub fn finish(&mut self, stop_result: Option<bool>) {
        self.operation = EngineOperation::Idle;
        self.stop_result = stop_result;
    }

    pub fn channels(&self, effect_default: bool, language_default: bool) -> [bool; 3] {
        let language = self.language_request.unwrap_or(language_default);
        [
            self.effect_request.unwrap_or(effect_default),
            language,
            language,
        ]
    }

    pub fn request_effect(&mut self, enabled: bool) -> u64 {
        self.effect_request = Some(enabled);
        self.effect_generation = self.effect_generation.saturating_add(1);
        self.effect_result = None;
        self.effect_unsupported = None;
        self.effect_generation
    }

    pub fn record_effect_result(&mut self, generation: u64, host: HostIdentity, enabled: bool) {
        self.effect_result = Some((generation, host, enabled));
    }

    pub fn record_effect_unsupported(&mut self, generation: u64, host: HostIdentity) {
        self.effect_unsupported = Some((generation, host));
    }

    pub fn refresh_language(&mut self, now: u64) {
        self.language_generation = now.max(self.language_generation.saturating_add(1));
    }

    pub fn request_language(&mut self, enabled: bool, now: u64) {
        self.language_request = Some(enabled);
        self.refresh_language(now);
    }

    pub fn resume_background(&mut self, host: HostIdentity, generation: u64) {
        self.language_request = Some(true);
        self.language_generation = generation;
        self.language_host = Some(host);
        self.sent_language_command = self.requested_language_command(true);
    }

    pub fn requested_language_command(&self, enabled: bool) -> Option<LanguageCommand> {
        if self.language_generation == 0 {
            return None;
        }
        Some(LanguageCommand {
            host: self.language_host.clone()?,
            mode: enabled.into(),
            generation: self.language_generation,
        })
    }

    pub fn language_command(&mut self, host: HostIdentity, enabled: bool, now: u64) -> LanguageCommand {
        if self.language_host.as_ref() != Some(&host) || self.language_generation == 0 {
            self.language_host = Some(host.clone());
            self.refresh_language(now);
            self.sent_language_command = None;
        }
        LanguageCommand { host, mode: enabled.into(), generation: self.language_generation }
    }

    pub fn effect_phase(
        &self,
        enabled: bool,
        running: bool,
        confirmed: bool,
        host: Option<&HostIdentity>,
    ) -> ChannelPhase {
        if !running {
            return channel_waiting_engine(enabled);
        }
        if let Some(host) = host.filter(|_| confirmed) {
            let current = |generation, identity: &HostIdentity| generation == self.effect_generation && identity == host;
            if enabled && self.effect_unsupported.as_ref().is_some_and(|(g, id)| current(*g, id)) {
                return ChannelPhase::Unsupported;
            }
            if self.effect_result.as_ref().is_some_and(|(g, id, mode)| current(*g, id) && *mode == enabled) {
                return if enabled { ChannelPhase::Ready } else { ChannelPhase::Paused };
            }
        }
        if !enabled && self.effect_request.is_none() {
            ChannelPhase::Idle
        } else {
            ChannelPhase::WaitingReceipt
        }
    }

    pub fn language_phase(
        &self,
        enabled: bool,
        receipt: &RuntimeReceipt,
        running: bool,
        confirmed: bool,
    ) -> ChannelPhase {
        if !running {
            return channel_waiting_engine(enabled);
        }
        let generation = self.language_generation;
        let matched = confirmed && generation != 0 && self.language_host.as_ref()
            .is_some_and(|host| receipt.acknowledged(host, enabled.into(), generation));
        if !matched {
            ChannelPhase::WaitingReceipt
        } else if receipt.ready_at(generation) {
            ChannelPhase::Applied
        } else {
            ChannelPhase::Acknowledged
        }
    }
}

fn channel_waiting_engine(enabled: bool) -> ChannelPhase {
    if enabled {
        ChannelPhase::WaitingEngine
    } else {
        ChannelPhase::Idle
    }
}

pub struct BackgroundReadiness<'a> {
    pub confirmed: bool,
    pub engine_enabled: bool,
    pub effects_controller: bool,
    pub language_requested: bool,
    pub language_configured: bool,
    pub language_command: Option<&'a LanguageCommand>,
}

impl BackgroundReadiness<'_> {
    pub fn ready(&self, receipt: &RuntimeReceipt) -> bool {
        self.confirmed
            && self.engine_enabled
            && (self.effects_controller
                || (self.language_requested
                    && self.language_configured
                    && receipt.ready
                    && receipt.mode == Some(LanguageMode::On)
                    && self.language_command.is_none_or(|command| command.applied(receipt))))
    }
}
