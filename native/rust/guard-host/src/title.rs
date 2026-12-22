//! Opt-in Rust effect-title owner for the production guard.
//!
//! Every read and write goes through the one verified Frida script that also
//! carries the language and popup extensions; this port never opens AE for
//! writing. Panes translated by a previous guard session are persisted as a
//! `TitleRecord` baseline before the agent writes them, so the next session
//! can restore the original captions after an unexpected exit.

use std::{
    collections::BTreeMap,
    path::PathBuf,
    sync::Arc,
    thread::{self, JoinHandle},
    time::{Duration, Instant},
};

use aelocalizer_effect_owner::{
    AgentTitleBackend, EffectBroker, EffectOwner, EffectRecord, EffectScope, Phase, Target,
    TitleMap, TitleRecord, TitleRpc, read_effects,
};
use aelocalizer_guard_core::{
    HostIdentity,
    identity::process_identity,
    mapping::{Mapping, TITLE_KEY},
};
use aelocalizer_guard_profile::{effect_title_owner_profile, known_version, pe::sha256_file};
use aelocalizer_popup_scan::{Profile, load_adopted_profile};
use aelocalizer_popup_session::{PopupRpcSlot, SharedPopupRpc};
use serde_json::{Value, json};

use crate::{
    adaptation::{ae_module, ae_process},
    host::{HostConfig, TitleOutcome, TitlePort},
    io::{MAX_CONTROL_BYTES, atomic_write, read_json, remove_if_exists},
};

const BASELINE_RELATIVE: &str = "guard_runtime/title_baseline.json";

struct GuardTitleRpc(SharedPopupRpc);

impl TitleRpc for GuardTitleRpc {
    fn call(&self, method: &str, args: &[Value], timeout: Duration) -> Result<Value, String> {
        self.0.call(method, args, timeout)
    }
}

struct TitleCatalog {
    effects: Vec<EffectRecord>,
    flt_sha: String,
    tdb_sha: String,
    version: String,
}

struct TitleBaseline {
    path: PathBuf,
    target: String,
    records: Vec<TitleRecord>,
    error: String,
}

impl TitleBaseline {
    fn load(path: PathBuf) -> Self {
        let mut baseline = Self {
            path,
            target: String::new(),
            records: Vec::new(),
            error: String::new(),
        };
        match read_json(&baseline.path) {
            Ok(Some(mut value)) => {
                if let Some(target) = value["target"].as_str().filter(|s| !s.is_empty()) {
                    baseline.target = target.to_owned();
                    match serde_json::from_value(value["records"].take()) {
                        Ok(records) => baseline.records = records,
                        Err(error) => {
                            baseline.target.clear();
                            baseline.error = format!("baseline-records:{error}");
                        }
                    }
                } else {
                    baseline.error = "baseline-target-missing".into();
                }
            }
            Ok(None) => {}
            Err(error) => baseline.error = format!("baseline-read:{error}"),
        }
        baseline
    }

    fn switch_target(&mut self, target: &str) {
        if self.target == target {
            return;
        }
        self.target = target.to_owned();
        self.clear();
    }

    fn owner_has_exited(&self) -> Result<bool, String> {
        if self.records.is_empty() {
            return Ok(true);
        }
        let pid = self.target.split('|').next()
            .and_then(|value| value.parse::<u32>().ok())
            .filter(|pid| *pid != 0)
            .ok_or("title-baseline-invalid-target")?;
        match process_identity(pid) {
            Ok(Some(owner)) => Ok(NativeTitlePort::target_key(&owner) != self.target),
            Ok(None) => Err("title-baseline-previous-target-unverified".into()),
            Err(_) => Ok(true),
        }
    }

    fn store(&mut self, records: &[TitleRecord]) -> Result<(), String> {
        if records.is_empty() {
            self.clear();
            return Ok(());
        }
        if records == self.records && self.error.is_empty() && self.path.is_file() {
            return Ok(());
        }
        let document = json!({
            "schema": "aeloc-rust-title-baseline/1",
            "target": self.target,
            "records": records,
        });
        let bytes = serde_json::to_vec(&document).map_err(|error| error.to_string())?;
        if bytes.len() as u64 > MAX_CONTROL_BYTES {
            self.error = "baseline-write:too-large".into();
            return Err(self.error.clone());
        }
        if let Err(error) = atomic_write(&self.path, &bytes) {
            self.error = format!("baseline-write:{error}");
            return Err(self.error.clone());
        }
        self.records = records.to_vec();
        self.error.clear();
        Ok(())
    }

    fn clear(&mut self) {
        self.records.clear();
        self.error.clear();
        remove_if_exists(&self.path);
    }
}

struct TitleBinding {
    rpc: SharedPopupRpc,
    target: Target,
    catalog: TitleCatalog,
    broker: EffectBroker,
    current_mapping: Option<Mapping>,
    empty_map: bool,
}

struct OwnerProfileTask {
    target: String,
    draw: PathBuf,
    tdb: PathBuf,
    worker: JoinHandle<Result<Value, String>>,
}

impl OwnerProfileTask {
    fn start(host: &HostIdentity) -> Result<Self, String> {
        let process = ae_process(host.pid, host.ctime, &host.image)?;
        let modules = process.modules().map_err(|e| e.to_string())?;
        let path = |name: &str| {
            ae_module(&modules, process.image(), name)?.map(|module| module.path.clone())
                .ok_or_else(|| format!("title-catalog-module-missing:{name}"))
        };
        let draw = path("afterfxlib.dll")?;
        let tdb = path("tdb.dll")?;
        let paths = (draw.clone(), tdb.clone());
        let worker = thread::Builder::new().name("title-owner-profile".into())
            .spawn(move || effect_title_owner_profile(&paths.0, Some(&paths.1))
                .map_err(|error| format!("title-catalog-owner-profile:{error}")))
            .map_err(|error| error.to_string())?;
        Ok(Self { target: NativeTitlePort::target_key(host), draw, tdb, worker })
    }

    fn finish(self) -> Result<Value, String> {
        self.worker.join().map_err(|_| "title-catalog-owner-profile:worker-panicked".to_owned())?
    }
}

pub struct NativeTitlePort {
    data_root: PathBuf,
    rpc_slot: PopupRpcSlot,
    binding: Option<TitleBinding>,
    prepared: Option<OwnerProfileTask>,
    baseline: TitleBaseline,
    last: TitleOutcome,
    restore_unknown: bool,
    timings_us: BTreeMap<&'static str, u128>,
}

impl NativeTitlePort {
    pub fn with_rpc(config: &HostConfig, rpc_slot: PopupRpcSlot) -> Self {
        Self {
            data_root: config.paths.data_root.clone(),
            rpc_slot,
            binding: None,
            prepared: None,
            baseline: TitleBaseline::load(config.paths.data_root.join(BASELINE_RELATIVE)),
            last: TitleOutcome::disabled(),
            restore_unknown: false,
            timings_us: BTreeMap::new(),
        }
    }

    fn target_key(host: &HostIdentity) -> String {
        format!(
            "{}|{}|{}",
            host.pid,
            host.ctime,
            host.image.to_ascii_lowercase()
        )
    }

    fn title_map(
        effects: &[EffectRecord], mapping: &Mapping,
    ) -> Result<(TitleMap, EffectScope), String> {
        let titles = mapping.get(TITLE_KEY);
        let scope = match titles.and_then(|v| v["scope"].as_array()) {
            Some(names) => EffectScope::only(names.iter().filter_map(Value::as_str).map(str::to_owned)),
            None => EffectScope::all(),
        };
        let translations = titles.and_then(|v| v["translations"].as_object());
        let map = TitleMap::from_lookup(effects, &scope, |key| {
            match translations {
                Some(table) => table.get(key),
                None => mapping.get(key),
            }?.as_str()
        }).map_err(|e| format!("title-map:{e}"))?;
        Ok((map, scope))
    }

    fn build_catalog(&mut self, host: &HostIdentity) -> Result<(TitleCatalog, Value), String> {
        let started = Instant::now();
        let process = ae_process(host.pid, host.ctime, &host.image)
            .map_err(|error| format!("title-catalog-attach:{error}"))?;
        let modules = process.modules().map_err(|error| format!("title-catalog-modules:{error}"))?;
        let module = |name: &str| {
            ae_module(&modules, process.image(), name)?
                .ok_or_else(|| format!("title-catalog-module-missing:{name}"))
        };
        let flt = module("flt.dll")?;
        let tdb = module("tdb.dll")?;
        let afterfxlib = module("afterfxlib.dll")?;
        let flt_sha =
            sha256_file(&flt.path).map_err(|error| format!("title-catalog-flt-digest:{error}"))?;
        let tdb_sha =
            sha256_file(&tdb.path).map_err(|error| format!("title-catalog-tdb-digest:{error}"))?;
        let legacy = (!known_version("flt", &flt_sha).is_empty())
            .then(|| Profile::load(&self.data_root, &flt_sha));
        let profile = if let Some(Ok(profile)) = legacy {
            profile
        } else {
            let draw_sha = sha256_file(&afterfxlib.path)
                .map_err(|error| format!("title-catalog-draw-digest:{error}"))?;
            load_adopted_profile(&self.data_root, &flt_sha, &tdb_sha, &draw_sha)
                .map_err(|error| format!("title-catalog-profile:{error}"))?
                .map(|adopted| adopted.layout)
                .ok_or_else(|| {
                    legacy.and_then(Result::err).map_or_else(
                        || "title-catalog-adopted-profile-missing".to_owned(),
                        |error| format!("title-catalog-profile:{error}"),
                    )
                })?
        };
        if !profile.tdb_sha.eq_ignore_ascii_case(&tdb_sha) {
            return Err(format!("title-catalog-tdb-mismatch:{}", profile.tdb_sha));
        }
        // Only file analysis runs in parallel. Read live effects below, after
        // verifying the target, loaded modules, and dictionary layout again.
        let title_profile = if self.prepared.as_ref().is_some_and(|task| {
            task.target == Self::target_key(host) && task.draw == afterfxlib.path && task.tdb == tdb.path
        }) {
            self.prepared.take().expect("matching profile task").finish()?
        } else {
            effect_title_owner_profile(&afterfxlib.path, Some(&tdb.path))
                .map_err(|error| format!("title-catalog-owner-profile:{error}"))?
        };
        self.timings_us
            .insert("profile_us", started.elapsed().as_micros());
        let started = Instant::now();
        let effects = read_effects(&process, &profile, flt.base)
            .map_err(|error| format!("title-catalog-effects:{error}"))?;
        self.timings_us
            .insert("effect_registry_us", started.elapsed().as_micros());
        let catalog = TitleCatalog { effects, flt_sha, tdb_sha, version: profile.version };
        Ok((catalog, title_profile))
    }

    fn bind(&mut self, host: &HostIdentity) -> Result<(), String> {
        let shared = self.rpc_slot.lock().map_err(|_| "title-rpc-slot-poisoned")?
            .clone().ok_or("title-rpc-not-attached")?;
        if let Some(bound) = &self.binding
            && Arc::ptr_eq(&bound.rpc, &shared)
            && bound.target.pid == host.pid && bound.target.creation_time == host.ctime
            && bound.target.image == host.image
        {
            return Ok(());
        }
        let key = Self::target_key(host);
        if self.baseline.target.is_empty() && !self.baseline.error.is_empty() {
            return Err(self.baseline.error.clone());
        }
        if self.baseline.target != key && !self.baseline.owner_has_exited()? {
            return Err("title-baseline-previous-target-still-alive".into());
        }
        let (catalog, profile) = self.build_catalog(host)?;
        let backend = AgentTitleBackend::new(Arc::new(GuardTitleRpc(shared.clone())), profile);
        self.binding = Some(TitleBinding {
            rpc: shared,
            target: Target::new(host.pid, host.ctime, &host.image),
            catalog,
            broker: EffectBroker::new(EffectOwner::new(Box::new(backend))),
            current_mapping: None,
            empty_map: false,
        });
        self.baseline.switch_target(&key);
        self.restore_unknown = !self.baseline.records.is_empty();
        Ok(())
    }

    fn sync_journal(rpc: &SharedPopupRpc, baseline: &mut TitleBaseline) -> Result<(), String> {
        let timeout = Duration::from_secs(5);
        let mut journal = rpc.call("aelocTitleJournal", &[], timeout)?;
        if journal["ok"] != true {
            return Err("title-journal:invalid-response".into());
        }
        let records: Vec<TitleRecord> = serde_json::from_value(journal["records"].take())
            .map_err(|error| format!("title-journal:{error}"))?;
        baseline.store(&records)?;
        if journal["pending"] == true {
            let response = rpc.call("aelocTitleApprove", &[json!(records)], timeout)?;
            if response["ok"] != true {
                return Err("title-journal:approval-failed".into());
            }
        }
        Ok(())
    }

    fn field_outcome(&self, mode: &str, error: Option<String>) -> TitleOutcome {
        let observe = self.binding.as_ref().map(|b| b.broker.snapshot())
            .unwrap_or_else(|| json!({"phase": "idle", "enabled": false}));
        let phase = observe["phase"].as_str().unwrap_or("idle").to_owned();
        let error = error.filter(|s| !s.is_empty())
            .unwrap_or_else(|| observe["error"].as_str().unwrap_or_default().to_owned());
        let restore_unknown = self.restore_unknown
            || phase == "failed-restore-required"
            || (!self.baseline.records.is_empty() && self.binding.is_none());
        let ready = match mode {
            "on" => phase == "applied"
                || (phase == "off" && self.binding.as_ref().is_some_and(|b| b.empty_map)),
            "off" => matches!(phase.as_str(), "off" | "closed"),
            _ => true,
        } && error.is_empty()
            && !restore_unknown;
        let mut diag = json!({
            "backend": "rust-frida-title",
            "source": "production-agent-extension",
            "phase": phase,
            "enabled": observe["enabled"] == true,
            "baseline_records": self.baseline.records.len(),
            "baseline_path": self.baseline.path.display().to_string(),
            "baseline_error": self.baseline.error,
            "restore_unknown": restore_unknown,
            "timings_us": self.timings_us,
        });
        diag["owner"] = observe;
        if let Some(TitleBinding { catalog, .. }) = &self.binding {
            diag["ae_version"] = json!(catalog.version);
            diag["flt_sha"] = json!(catalog.flt_sha);
            diag["tdb_sha"] = json!(catalog.tdb_sha);
        }
        TitleOutcome {
            ready,
            error,
            phase,
            restore_unknown,
            diag,
        }
    }

    fn advance(
        &mut self, mode: &str, host: &HostIdentity, generation: u64, mapping: &Mapping,
    ) -> Result<(), String> {
        self.timings_us.clear();
        if !matches!(mode, "on" | "off") {
            return Ok(());
        }
        self.bind(host)?;
        let binding = self.binding.as_mut().expect("title binding established");
        let target = &binding.target;
        let broker = &mut binding.broker;
        let saved = if self.restore_unknown { self.baseline.records.as_slice() } else { &[] };
        let start = Instant::now();
        if mode == "off" {
            let result = if saved.is_empty() {
                broker.pause(generation, target)
            } else {
                broker.restore_saved(generation, target, saved)
            };
            self.timings_us.insert("restore_us", start.elapsed().as_micros());
            result?;
        } else {
            let dedicated = mapping.get(TITLE_KEY).filter(|titles| titles["translations"].is_object());
            let unchanged = binding.current_mapping.as_ref().is_some_and(|current| {
                match dedicated {
                    Some(titles) => current.get(TITLE_KEY) == Some(titles),
                    None => current == mapping,
                }
            });
            if unchanged && !self.restore_unknown && broker.phase() == Phase::Applied {
                broker.refresh_applied(generation, target)?;
            } else {
                let effects = &binding.catalog.effects;
                let (map, scope) = Self::title_map(effects, mapping)?;
                self.timings_us.insert("effect_owner_match_us", start.elapsed().as_micros());
                binding.current_mapping = None;
                binding.empty_map = map.is_empty();
                broker.ensure_with_saved(generation, target, map, scope, saved)?;
                binding.current_mapping = Some(match dedicated {
                    Some(titles) => Mapping::from([(TITLE_KEY.to_owned(), titles.clone())]),
                    None => mapping.clone(),
                });
            }
            self.timings_us.insert("effect_broker_us", start.elapsed().as_micros());
        }
        self.restore_unknown = false;
        if broker.phase() == Phase::Applied {
            Self::sync_journal(&binding.rpc, &mut self.baseline)
        } else {
            self.baseline.clear();
            Ok(())
        }
    }
}

impl TitlePort for NativeTitlePort {
    fn prepare_on(&mut self, host: &HostIdentity) {
        if self.binding.is_none() {
            self.prepared = OwnerProfileTask::start(host)
                .inspect_err(|e| eprintln!("title profile will run synchronously: {e}")).ok();
        }
    }

    fn discard_prepared_on(&mut self) {
        if let Some(task) = self.prepared.take() && let Err(error) = task.finish() {
            eprintln!("unused title profile: {error}");
        }
    }

    fn apply(
        &mut self,
        mode: &str,
        host: &HostIdentity,
        generation: u64,
        mapping: &Mapping,
    ) -> TitleOutcome {
        let error = self.advance(mode, host, generation, mapping).err();
        self.last = self.field_outcome(mode, error);
        self.last.clone()
    }

    fn refresh(
        &mut self,
        mode: &str,
        host: &HostIdentity,
        generation: u64,
        mapping: &Mapping,
    ) -> TitleOutcome {
        self.apply(mode, host, generation, mapping)
    }

    fn status(&self, _mode: &str) -> TitleOutcome {
        self.last.clone()
    }

    fn close(&mut self) -> bool {
        if (self.restore_unknown || self.binding.is_none())
            && self.baseline.owner_has_exited() != Ok(true)
        {
            self.restore_unknown = true;
            self.last = self.field_outcome("off", Some("title-baseline-awaiting-recovery".into()));
            return false;
        }
        if self.binding.as_mut().is_some_and(|b| !b.broker.close()) {
            self.last = self.field_outcome("off", None);
            return false;
        }
        self.binding = None;
        self.baseline.clear();
        self.restore_unknown = false;
        self.last = TitleOutcome::disabled();
        true
    }

    fn session_lost(&mut self, host_alive: bool) -> bool {
        let pending = self.needs_restore();
        self.binding = None;
        if host_alive {
            self.restore_unknown = pending;
            self.last = TitleOutcome {
                ready: false,
                error: "title-session-lost".into(),
                phase: "session-lost".into(),
                restore_unknown: pending,
                diag: json!({
                    "backend": "rust-frida-title",
                    "phase": "session-lost",
                    "baseline_records": self.baseline.records.len(),
                    "restore_unknown": pending,
                }),
            };
        } else if self.baseline.owner_has_exited() == Ok(true) {
            self.baseline.clear();
            self.restore_unknown = false;
            self.last = TitleOutcome::disabled();
        } else {
            self.restore_unknown = true;
            self.last = self.field_outcome("off", Some("title-baseline-awaiting-recovery".into()));
        }
        true
    }

    fn needs_restore(&self) -> bool {
        self.binding.as_ref().is_some_and(|b| b.broker.needs_restore())
            || !self.baseline.records.is_empty()
    }

    fn diagnostics(&self) -> Value {
        json!({
            "backend": "rust-frida-title",
            "phase": self.last.phase,
            "error": self.last.error,
            "restore_unknown": self.last.restore_unknown,
            "baseline_records": self.baseline.records.len(),
            "baseline_path": self.baseline.path,
            "baseline_error": self.baseline.error,
            "diag": self.last.diag,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    fn record() -> TitleRecord {
        TitleRecord {
            pane: "0x1000".into(),
            topic: "0x2000".into(),
            topic_table: Some("0x3000".into()),
            original: "Burst".into(),
            translation: "爆裂".into(),
        }
    }

    #[test]
    fn baseline_roundtrips_and_is_discarded_for_a_new_target() {
        let folder = tempdir().unwrap();
        let path = folder.path().join("guard_runtime/title_baseline.json");
        let mut baseline = TitleBaseline::load(path.clone());
        baseline.switch_target("10|20|afterfx.exe");
        baseline.store(&[record()]).unwrap();
        assert!(path.exists());

        let loaded = TitleBaseline::load(path.clone());
        assert_eq!(loaded.target, "10|20|afterfx.exe");
        assert_eq!(loaded.records, vec![record()]);
        assert!(loaded.error.is_empty());

        let mut loaded = loaded;
        loaded.switch_target("11|21|afterfx.exe");
        assert!(loaded.records.is_empty());
        assert!(!path.exists());
    }

    #[test]
    fn empty_store_removes_the_baseline_and_malformed_input_reports_an_error() {
        let folder = tempdir().unwrap();
        let path = folder.path().join("title_baseline.json");
        let mut baseline = TitleBaseline::load(path.clone());
        baseline.switch_target("10|20|afterfx.exe");
        baseline.store(&[record()]).unwrap();
        baseline.store(&[]).unwrap();
        assert!(!path.exists());

        std::fs::write(&path, b"{ broken").unwrap();
        let loaded = TitleBaseline::load(path.clone());
        assert!(loaded.records.is_empty());
        assert!(loaded.error.contains("baseline-read"));
    }

    #[test]
    fn title_baseline_does_not_accept_records_it_failed_to_persist() {
        let folder = tempdir().unwrap();
        let path = folder.path().join("title_baseline.json");
        std::fs::create_dir(&path).unwrap();
        let mut baseline = TitleBaseline::load(path);
        baseline.switch_target("10|20|afterfx.exe");
        let _ = baseline.store(&[record()]);
        assert!(baseline.records.is_empty());
        assert!(baseline.error.contains("baseline-write"));
    }

    #[test]
    fn another_session_loss_preserves_a_live_baseline_owner() {
        let folder = tempdir().unwrap();
        let config = HostConfig::new(folder.path(), None);
        let mut title = NativeTitlePort::with_rpc(&config, aelocalizer_popup_session::rpc_slot());
        let own = process_identity(std::process::id()).unwrap().unwrap();
        title
            .baseline
            .switch_target(&NativeTitlePort::target_key(&own));
        title.baseline.store(&[record()]).unwrap();

        assert!(title.session_lost(false));
        assert_eq!(title.baseline.records, vec![record()]);
        assert!(!title.close());
        assert!(title.baseline.path.is_file());
    }
}
