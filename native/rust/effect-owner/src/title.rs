//! Effect-title state machine and authenticated single-owner broker.

use std::collections::{BTreeMap, BTreeSet};

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use crate::{EffectRecord, EffectScope, Target};

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct TitleMap {
    /// Registered title or owner-specific title key -> Chinese translation.
    pub translations: BTreeMap<String, String>,
    /// English registered titles that the hook may recognize.
    pub real_names: BTreeSet<String>,
    /// Effect match name -> registered English title.
    pub title_names: BTreeMap<String, String>,
}

impl TitleMap {
    pub fn from_effects(
        effects: &[EffectRecord],
        translations: &BTreeMap<String, String>,
        scope: &EffectScope,
    ) -> Result<Self, String> {
        Self::from_lookup(effects, scope, |key| translations.get(key).map(String::as_str))
    }

    /// Match the catalog directly against either a dedicated title table or the base dictionary.
    pub fn from_lookup<'a>(
        effects: &[EffectRecord], scope: &EffectScope, lookup: impl Fn(&str) -> Option<&'a str>,
    ) -> Result<Self, String> {
        let mut map = Self::default();
        for effect in effects {
            // The journal retains the exact caption, including whitespace.
            let caption = effect.display_name.trim();
            let owner = &effect.match_name;
            if caption.is_empty() || owner.is_empty() || !scope.allows(owner) {
                continue;
            }
            if map.title_names.insert(owner.clone(), caption.to_owned())
                .is_some_and(|previous| previous != caption)
            {
                return Err(format!("effect-title:ambiguous-match:{owner}"));
            }
            map.real_names.insert(caption.to_owned());
            let direct = lookup(caption).or_else(|| {
                if caption == effect.display_name { None } else { lookup(&effect.display_name) }
            });
            let (key, translation) = if let Some(text) = direct {
                (caption.to_owned(), text)
            } else {
                let key = format!("title\u{1f}{owner}\u{1f}name\u{1f}{caption}");
                let Some(text) = lookup(&key) else { continue };
                (key, text)
            };
            if !translation.is_empty() && translation != caption && translation != effect.display_name {
                map.translations.insert(key, translation.to_owned());
            }
        }
        Ok(map)
    }

    pub fn is_empty(&self) -> bool {
        self.translations.is_empty() && self.real_names.is_empty()
    }

    pub fn titles_json(&self) -> String {
        serde_json::to_string(&self.translations).expect("serialize title map")
    }
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TitleStats {
    pub running: bool,
    pub paused: bool,
    pub panes: usize,
    pub patched: u64,
    pub pending: usize,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub wake: Option<Value>,
    pub errors: u64,
    pub error: String,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RestoreReport {
    pub pending: bool,
    pub restored: usize,
    pub panes: usize,
}

impl TitleStats {
    pub(crate) fn parse(value: &Value, running: bool, paused: bool) -> Self {
        let number = |key: &str| value[key].as_u64().unwrap_or(0);
        let errors = value["nameErr"].as_array().into_iter().flatten()
            .filter_map(Value::as_str).take(3).collect::<Vec<_>>();
        Self {
            running,
            paused: value["paused"].as_bool().unwrap_or(paused),
            panes: number("panes") as usize,
            patched: number("namePatched"),
            pending: number("pending") as usize,
            wake: value.get("wake").cloned(),
            errors: number("nameErrors"),
            error: errors.join(" | "),
        }
    }
}

impl RestoreReport {
    pub(crate) fn drain(
        mut restore: impl FnMut() -> Result<Value, String>,
    ) -> Result<(Self, Option<u64>), String> {
        let mut remaining = 20;
        loop {
            remaining -= 1;
            let value = restore()?;
            let pending = value["pending"].as_u64().ok_or("title-agent:restore-response")?;
            if pending == 0 || remaining == 0 {
                let report = Self {
                    pending: pending != 0,
                    restored: value["restored_panes"].as_u64().unwrap_or(0) as usize,
                    panes: value["panes"].as_u64().unwrap_or(0) as usize,
                };
                return Ok((report, value["presentation"].as_u64()));
            }
            std::thread::sleep(std::time::Duration::from_millis(50));
        }
    }
}

/// A translated pane recorded by the hook, used to restore after a new
/// session replaces the one that wrote it.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct TitleRecord {
    pub pane: String,
    pub topic: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub topic_table: Option<String>,
    pub original: String,
    pub translation: String,
}

pub trait TitleBackend: Send {
    fn start(
        &mut self,
        target: &Target,
        map: &TitleMap,
        scope: Option<&BTreeSet<String>>,
    ) -> Result<(), String>;
    fn set_enabled(&mut self, enabled: bool) -> Result<(), String>;
    fn restore(&mut self) -> Result<RestoreReport, String>;
    fn stats(&mut self) -> Result<TitleStats, String>;
    fn close(&mut self) -> bool;
    /// Restore panes recorded by a previous session. Backends that cannot do
    /// this return `None`; the caller keeps its baseline in that case.
    fn restore_saved(&mut self, _records: &[TitleRecord]) -> Result<Option<RestoreReport>, String> {
        Ok(None)
    }
    fn export_records(&self) -> Result<Vec<TitleRecord>, String> {
        Ok(Vec::new())
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum Phase {
    Off,
    Applied,
    FailedRestored,
    FailedRestoreRequired,
    Closed,
}

impl Phase {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Off => "off",
            Self::Applied => "applied",
            Self::FailedRestored => "failed-restored",
            Self::FailedRestoreRequired => "failed-restore-required",
            Self::Closed => "closed",
        }
    }

    pub fn needs_restore(self) -> bool {
        matches!(self, Self::Applied | Self::FailedRestoreRequired)
    }
}

#[derive(Debug, thiserror::Error)]
pub enum TitleError {
    #[error("{0}")]
    Message(String),
}

pub struct EffectOwner {
    backend: Box<dyn TitleBackend>,
    target: Option<Target>,
    map: TitleMap,
    scope: Option<BTreeSet<String>>,
    generation: u64,
    phase: Phase,
    enabled: bool,
    error: String,
    stats: TitleStats,
}

impl EffectOwner {
    pub fn new(backend: Box<dyn TitleBackend>) -> Self {
        Self {
            backend,
            target: None,
            map: TitleMap::default(),
            scope: None,
            generation: 0,
            phase: Phase::Off,
            enabled: false,
            error: String::new(),
            stats: TitleStats::default(),
        }
    }

    pub fn phase(&self) -> Phase {
        self.phase
    }

    pub fn error(&self) -> &str {
        &self.error
    }

    pub fn target(&self) -> Option<&Target> {
        self.target.as_ref()
    }

    pub fn stats(&self) -> &TitleStats {
        &self.stats
    }

    pub fn needs_restore(&self) -> bool {
        self.phase.needs_restore() || self.enabled
    }

    pub fn apply(
        &mut self,
        target: &Target,
        generation: u64,
        map: TitleMap,
        scope: EffectScope,
    ) -> Result<TitleStats, String> {
        self.apply_with_saved(target, generation, map, scope, &[])
    }

    pub fn apply_with_saved(
        &mut self,
        target: &Target,
        generation: u64,
        map: TitleMap,
        scope: EffectScope,
        saved: &[TitleRecord],
    ) -> Result<TitleStats, String> {
        if generation < self.generation {
            return Err("effect-title:stale-generation".into());
        }
        if self.phase == Phase::FailedRestoreRequired && generation != self.generation {
            return Err("effect-title:restore-required".into());
        }
        self.generation = generation;
        let scope_names = scope.into_names();
        if self.phase == Phase::Applied && self.target.as_ref() == Some(target)
            && self.scope == scope_names && self.map == map {
            return self.refresh_applied();
        }
        let mut saved = saved;
        if self.phase == Phase::FailedRestoreRequired {
            // Finish queued restoration before enabling new captions.
            match self.error.as_str() {
                "effect-title:restore-pending" => { self.restore()?; }
                "effect-title:restore-saved-pending" if !saved.is_empty() => {
                    self.restore_saved(target, saved)?;
                    saved = &[];
                }
                _ => return Err("effect-title:restore-required".into()),
            }
        }
        if self.phase.needs_restore() {
            self.restore()?;
        }
        if self.phase == Phase::Closed {
            return Err("effect-title:owner-closed".into());
        }
        if map.is_empty() {
            self.restore_saved(target, saved)?;
        } else {
            self.backend.start(target, &map, scope_names.as_ref()).map_err(|e| self.failed(e))?;
            if !saved.is_empty() { self.restore_records(saved)?; }
        }
        self.target = Some(target.clone());
        self.map = map;
        self.scope = scope_names;
        if self.map.is_empty() {
            self.phase = Phase::Off;
            self.error.clear();
            return Ok(self.stats.clone());
        }
        self.backend.set_enabled(true).map_err(|e| self.failed(e))?;
        self.enabled = true;
        self.phase = Phase::Applied;
        self.refresh_applied()
    }

    fn failed(&mut self, detail: String) -> String {
        self.phase = Phase::FailedRestoreRequired;
        self.error = detail.clone();
        detail
    }

    fn refresh_applied(&mut self) -> Result<TitleStats, String> {
        self.refresh_stats()?;
        self.error.clear();
        Ok(self.stats.clone())
    }

    fn restored(&mut self, report: RestoreReport) -> TitleStats {
        self.stats.pending = 0;
        self.stats.panes = report.panes;
        self.phase = Phase::Off;
        self.error.clear();
        self.stats.clone()
    }

    pub fn restore(&mut self) -> Result<TitleStats, String> {
        if !self.needs_restore() {
            if self.phase != Phase::Closed {
                self.phase = Phase::Off;
            }
            return Ok(self.stats.clone());
        }
        self.backend.set_enabled(false)
            .map_err(|error| self.failed(format!("effect-title:disable:{error}")))?;
        self.enabled = false;
        let report = self.backend.restore()
            .map_err(|error| self.failed(format!("effect-title:restore:{error}")))?;
        if report.pending {
            match self.backend.stats() {
                Ok(stats) => self.stats = stats,
                Err(error) => eprintln!("title restore stats: {error}"),
            }
            return Err(self.failed("effect-title:restore-pending".into()));
        }
        Ok(self.restored(report))
    }

    fn restore_records(&mut self, records: &[TitleRecord]) -> Result<RestoreReport, String> {
        let report = self.backend.restore_saved(records)
            .map_err(|error| self.failed(format!("effect-title:restore-saved:{error}")))?
            .ok_or_else(|| self.failed("effect-title:restore-saved-unsupported".into()))?;
        if report.pending {
            return Err(self.failed("effect-title:restore-saved-pending".into()));
        }
        Ok(report)
    }

    /// Restore journaled panes with an empty map so no new translations can be staged.
    pub fn restore_saved(
        &mut self, target: &Target, records: &[TitleRecord],
    ) -> Result<TitleStats, String> {
        if records.is_empty() {
            return Ok(self.stats.clone());
        }
        if self.phase == Phase::Applied {
            self.restore()?;
        }
        self.backend.start(target, &TitleMap::default(), None)
            .map_err(|error| self.failed(format!("effect-title:restore-saved-start:{error}")))?;
        self.backend.set_enabled(false)
            .map_err(|error| self.failed(format!("effect-title:restore-saved-disable:{error}")))?;
        self.enabled = false;
        let report = self.restore_records(records)?;
        self.target = Some(target.clone());
        Ok(self.restored(report))
    }

    pub fn export_records(&mut self) -> Result<Vec<TitleRecord>, String> {
        self.backend.export_records()
    }

    pub fn close(&mut self) -> bool {
        if self.phase == Phase::Closed {
            return true;
        }
        if self.needs_restore() && self.restore().is_err() {
            return false;
        }
        let closed = self.backend.close();
        if closed {
            self.phase = Phase::Closed;
            self.enabled = false;
            self.error.clear();
        } else {
            self.phase = Phase::FailedRestoreRequired;
            self.error = "effect-title:close-failed".into();
        }
        closed
    }

    pub fn session_lost(&mut self, host_alive: bool) -> bool {
        if !host_alive {
            self.phase = Phase::Closed;
            self.enabled = false;
            self.error = "effect-title:target-exited".into();
            return self.backend.close();
        }
        self.restore().is_ok()
    }

    pub fn observe(&mut self) -> Value {
        if let Err(error) = self.refresh_stats() { eprintln!("{error}"); }
        self.snapshot()
    }

    fn snapshot(&self) -> Value {
        json!({
            "phase": self.phase.as_str(),
            "enabled": self.enabled,
            "target": self.target,
            "scope": self.scope,
            "stats": self.stats,
            "error": self.error,
        })
    }

    fn refresh_stats(&mut self) -> Result<(), String> {
        self.stats = self.backend.stats().map_err(|error| {
            self.error = format!("effect-title:stats:{error}");
            self.error.clone()
        })?;
        Ok(())
    }
}

#[derive(Debug, thiserror::Error)]
pub enum BrokerError {
    #[error("{0}")]
    Message(String),
}

pub struct EffectBroker {
    owner: EffectOwner,
    generation: u64,
    target: Option<Target>,
}

impl EffectBroker {
    pub fn new(owner: EffectOwner) -> Self {
        Self { owner, generation: 0, target: None }
    }

    pub fn ensure(
        &mut self,
        generation: u64,
        target: &Target,
        map: TitleMap,
        scope: EffectScope,
    ) -> Result<Value, String> {
        self.ensure_with_saved(generation, target, map, scope, &[])
    }

    pub fn ensure_with_saved(
        &mut self,
        generation: u64,
        target: &Target,
        map: TitleMap,
        scope: EffectScope,
        saved: &[TitleRecord],
    ) -> Result<Value, String> {
        self.check(generation, target)?;
        self.owner.apply_with_saved(target, generation, map, scope, saved)?;
        Ok(self.bound_receipt(generation, target))
    }

    pub fn restore_saved(
        &mut self,
        generation: u64,
        target: &Target,
        records: &[TitleRecord],
    ) -> Result<Value, String> {
        self.check(generation, target)?;
        self.owner.restore_saved(target, records)?;
        Ok(self.bound_receipt(generation, target))
    }

    pub fn export_records(&mut self) -> Result<Vec<TitleRecord>, String> {
        self.owner.export_records()
    }

    fn bound_receipt(&mut self, generation: u64, target: &Target) -> Value {
        self.generation = generation;
        if self.target.as_ref() != Some(target) { self.target = Some(target.clone()); }
        self.receipt()
    }

    fn receipt(&self) -> Value {
        json!({"ok": true, "phase": self.phase().as_str(), "stats": self.owner.stats()})
    }

    pub fn snapshot(&self) -> Value {
        self.owner.snapshot()
    }

    /// Poll an unchanged map without cloning the title table or restarting its hook.
    pub fn refresh_applied(&mut self, generation: u64, target: &Target) -> Result<(), String> {
        self.check(generation, target)?;
        if self.phase() != Phase::Applied || self.target.as_ref() != Some(target) {
            return Err("effect-broker:owner-not-applied".into());
        }
        self.owner.refresh_stats()?;
        self.owner.error.clear();
        self.owner.generation = generation;
        self.generation = generation;
        Ok(())
    }

    pub fn needs_restore(&self) -> bool {
        self.owner.needs_restore()
    }

    pub fn phase(&self) -> Phase {
        self.owner.phase()
    }

    pub fn observe(&mut self) -> Value {
        self.owner.observe()
    }

    pub fn close(&mut self) -> bool {
        self.owner.close()
    }

    pub fn pause(&mut self, generation: u64, target: &Target) -> Result<Value, String> {
        self.check(generation, target)?;
        self.owner.restore()?;
        self.generation = generation;
        Ok(self.receipt())
    }

    pub fn restore(&mut self, generation: u64, target: &Target) -> Result<Value, String> {
        self.pause(generation, target)
    }

    pub fn stop(&mut self, generation: u64, target: &Target) -> Result<Value, String> {
        self.check(generation, target)?;
        let ok = self.owner.close();
        self.generation = generation;
        Ok(json!({"stopped": ok, "phase": self.owner.phase().as_str()}))
    }

    pub fn ping(&self, target: &Target) -> Result<Value, String> {
        self.check_target(target)?;
        Ok(json!({
            "running": self.owner.phase() == Phase::Applied,
            "phase": self.owner.phase().as_str(),
            "pid": target.pid,
        }))
    }

    pub fn stats(&mut self, target: &Target) -> Result<Value, String> {
        self.check_target(target)?;
        Ok(json!({
            "ok": self.owner.phase() == Phase::Applied,
            "phase": self.owner.phase().as_str(),
            "stats": self.owner.observe(),
        }))
    }

    fn check_target(&self, target: &Target) -> Result<(), String> {
        if self.target.as_ref().is_some_and(|owned| owned != target) {
            return Err("effect-broker:host-owner-mismatch".into());
        }
        Ok(())
    }

    fn check(&self, generation: u64, target: &Target) -> Result<(), String> {
        if generation < self.generation {
            return Err("effect-broker:stale-generation".into());
        }
        if let Some(current) = &self.target
            && current != target && self.owner.needs_restore()
        {
            return Err(format!("effect-broker:host-owner-mismatch:{}", current.pid));
        }
        Ok(())
    }
}
