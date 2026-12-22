//! Own translations until their original bytes are restored or the AE process exits.

#![cfg(windows)]

use std::{
    collections::{BTreeMap, HashMap},
    path::PathBuf,
    time::Instant,
};

use aelocalizer_popup_scan::DiscoveryState;
use aelocalizer_popup_write::{RecordIdentity, matches_interrupted_write};
use serde::Serialize;
use serde_json::{Value, json};

pub mod agent;
pub mod backend;
pub mod baseline;
mod definitions;

pub use aelocalizer_popup_write::Mapping;
pub use agent::{
    AgentPopupBackend, POPUP_AGENT_EXTENSION, POPUP_AGENT_PROTOCOL, POPUP_FIELD_OFFSET, PopupRpc,
    PopupRpcSlot, SharedPopupRpc, rpc_slot,
};
pub use backend::{
    BackendRecord, KnownScan, NativeBackend, PopupBackend, ScanMeta, SessionError, Target,
};
pub use baseline::{BASELINE_RELATIVE, BaselineEntry, BaselineStore};

pub type Result<T> = std::result::Result<T, SessionError>;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum Phase {
    Idle,
    Applied,
    Off,
    FailedRestored,
    FailedRestoreRequired,
    Closed,
}

impl Phase {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Idle => "idle",
            Self::Applied => "applied",
            Self::Off => "off",
            Self::FailedRestored => "failed-restored",
            Self::FailedRestoreRequired => "failed-restore-required",
            Self::Closed => "closed",
        }
    }

    pub fn blocks_on(self) -> bool {
        self == Self::FailedRestoreRequired
    }
}

#[derive(Clone, Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Summary {
    pub scanned: usize,
    pub translated: usize,
    pub changed: usize,
    pub already: usize,
    pub skipped: usize,
    pub written: usize,
    pub restored: usize,
    pub reasons: BTreeMap<String, u32>,
}

impl Summary {
    fn reason(&mut self, reason: &str) {
        if let Some(count) = self.reasons.get_mut(reason) {
            *count += 1;
        } else {
            self.reasons.insert(reason.into(), 1);
        }
    }
}

pub trait Translator {
    fn key(&self) -> String;
    fn translate(&self, original: &[u8], effect: &str, parameter: &str) -> Result<Vec<u8>>;
    fn translate_with_encoding(
        &self,
        original: &[u8],
        effect: &str,
        parameter: &str,
        _encoding: &str,
    ) -> Result<Vec<u8>> {
        self.translate(original, effect, parameter)
    }
}

impl Translator for Mapping {
    fn key(&self) -> String {
        format!("{}|{}", self.base_sha256, self.scoped_sha256.as_deref().unwrap_or(""))
    }

    fn translate(&self, original: &[u8], effect: &str, parameter: &str) -> Result<Vec<u8>> {
        Ok(self.translate_bytes(original, effect, parameter, "mbcs")?)
    }

    fn translate_with_encoding(
        &self,
        original: &[u8],
        effect: &str,
        parameter: &str,
        encoding: &str,
    ) -> Result<Vec<u8>> {
        definitions::fixed_width(original, self.translate_bytes(original, effect, parameter, encoding)?, encoding)
    }
}

struct Record {
    identity: RecordIdentity,
    original: Vec<u8>,
    original_capacity: Vec<u8>,
    target: Option<Vec<u8>>,
    written: bool,
    /// Recovery after a lost session requires known original or translated bytes.
    /// Cleared after the original is verified in the same owner's buffer.
    recovery: bool,
    baseline_key: String,
    baseline: BaselineEntry,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct CapturedPopupDefinition {
    pub effect: String,
    pub parameter: String,
    pub options: Vec<String>,
    pub encoding: String,
    pub capacity: u64,
    pub display_only: bool,
}

pub struct PopupSession {
    target: Target,
    backend: Box<dyn PopupBackend>,
    records: Vec<Record>,
    phase: Phase,
    error: String,
    mapping_key: String,
    summary: Summary,
    timings_us: BTreeMap<&'static str, u128>,
    store: Option<BaselineStore>,
    scan_meta: ScanMeta,
    baseline_error: String,
    recovered: bool,
    recovery_scan_pending: bool,
    reuse_on: bool,
    indexed_restore: bool,
    background_discovery_pending: bool,
    background_scan_error: String,
    retired_owners: usize,
}

impl PopupSession {
    pub fn native(target: Target, data_root: impl Into<PathBuf>) -> Self {
        let root = data_root.into();
        let backend = NativeBackend::new(target.clone(), root.clone());
        Self::with_backend_and_store(target, Box::new(backend), Some(root))
    }

    /// Reads and writes use the guard's verified agent. Scanning remains read-only.
    pub fn agent(target: Target, data_root: impl Into<PathBuf>, rpc: PopupRpcSlot) -> Self {
        let root = data_root.into();
        let backend = AgentPopupBackend::new(target.clone(), root.clone(), rpc);
        Self::with_backend_and_store(target, Box::new(backend), Some(root))
    }

    pub fn with_backend(target: Target, backend: Box<dyn PopupBackend>) -> Self {
        Self::with_backend_and_store(target, backend, None)
    }

    pub fn with_backend_and_store(
        target: Target,
        backend: Box<dyn PopupBackend>,
        data_root: Option<PathBuf>,
    ) -> Self {
        Self {
            target,
            backend,
            records: Vec::new(),
            phase: Phase::Idle,
            error: String::new(),
            mapping_key: String::new(),
            summary: Summary::default(),
            timings_us: BTreeMap::new(),
            store: data_root.map(|root| BaselineStore::load(&root)),
            scan_meta: ScanMeta::default(),
            baseline_error: String::new(),
            recovered: false,
            recovery_scan_pending: false,
            reuse_on: false,
            indexed_restore: false,
            background_discovery_pending: false,
            background_scan_error: String::new(),
            retired_owners: 0,
        }
    }

    pub fn target(&self) -> &Target {
        &self.target
    }

    pub fn effect_index(&self) -> Option<std::sync::Arc<aelocalizer_popup_scan::EffectIndex>> {
        self.backend.effect_index()
    }

    pub fn take_verified_rows(&mut self) -> Option<Vec<aelocalizer_popup_scan::ParameterRow>> {
        self.backend.take_verified_rows()
    }

    pub fn prepare_scan(&mut self) {
        self.backend.prepare_scan();
    }

    pub fn prepare_index(&mut self, index: aelocalizer_popup_scan::MenuIndex) {
        if self.phase == Phase::Idle { self.backend.prepare_index(index); }
    }

    pub fn invalidate_idle_index(&mut self) {
        if self.phase == Phase::Off { self.reset_cache(); }
    }

    pub fn prepare_restore(&mut self, unchanged: bool) {
        if self.phase != Phase::Applied || self.recovery_scan_pending { return }
        if !self.records.iter().any(|row| row.written) {
            // No restoration will enumerate new copies. A changed project
            // must not inherit the old owner list on its next activation.
            // Keep the allocation map for the subsequent regional search.
            if !unchanged { self.backend.invalidate_scan_cache(); }
            return;
        }
        self.indexed_restore = unchanged && self.backend.has_complete_index();
        if self.indexed_restore {
            self.backend.prepare_known_scan(&DiscoveryState::new(), &[]);
        } else {
            self.backend.prepare_restore();
        }
    }

    pub fn discard_prepared_restore(&mut self) {
        if std::mem::take(&mut self.indexed_restore) { self.cancel_prepared_known_scan(); }
        self.backend.discard_prepared_restore();
    }

    pub fn prepare_known_scan(&mut self, discovery: &DiscoveryState, visible_streams: &[u64]) {
        if self.phase == Phase::Off && self.reuse_on {
            self.backend.prepare_known_scan(discovery, visible_streams);
        }
    }

    pub fn cancel_prepared_known_scan(&mut self) {
        self.backend.cancel_prepared_known_scan();
    }

    pub fn phase(&self) -> Phase {
        self.phase
    }

    pub fn error(&self) -> &str {
        &self.error
    }

    pub fn needs_restore(&self) -> bool {
        self.pending_session() || self.records.iter().any(|r| r.written || r.recovery)
    }

    fn pending_session(&self) -> bool {
        self.phase == Phase::FailedRestoreRequired
            || self.recovery_scan_pending
            || (self.phase == Phase::Applied && self.records.is_empty() && !self.recovered)
    }

    pub fn background_discovery_pending(&self) -> bool {
        self.background_discovery_pending
    }

    pub fn scan(&mut self) -> Result<usize> {
        if matches!(self.phase, Phase::Applied | Phase::FailedRestoreRequired) {
            return Err(SessionError::Message(format!(
                "popup session phase={} 不允许重新扫描",
                self.phase.as_str()
            )));
        }
        let records = self.backend.scan(&self.target)?;
        self.adopt_scan(records)
    }

    fn adopt_scan(&mut self, records: Vec<BackendRecord>) -> Result<usize> {
        self.scan_meta = self.backend.scan_meta();
        self.records = self.build_records(records, &self.owner_index(), false)?;
        self.recovery_scan_pending = self.records.is_empty() && self.baseline_pending();
        self.phase = Phase::Off;
        self.error.clear();
        self.mapping_key.clear();
        self.summary = Summary {
            scanned: self.records.len(),
            ..Summary::default()
        };
        Ok(self.records.len())
    }

    fn baseline_pending(&mut self) -> bool {
        self.store.as_mut().is_some_and(|store| !store.confirms_empty_for(&self.target))
    }

    fn owner_index(&self) -> HashMap<u64, usize> {
        self.records.iter().enumerate().map(|(index, r)| (r.identity.pointer, index)).collect()
    }

    fn build_records(
        &mut self, records: Vec<BackendRecord>, previous: &HashMap<u64, usize>, extend: bool,
    ) -> Result<Vec<Record>> {
        let mut built = if extend { Vec::new() } else { Vec::with_capacity(records.len()) };
        let sources = definitions::CopySources::collect(self, &records, previous)?;
        for BackendRecord { mut identity, original: current, mut original_capacity } in records {
            let old = previous.get(&identity.pointer).map(|&index| &self.records[index]);
            if extend && old.is_some_and(|row| row.written || row.recovery
                || (row.baseline.matches_owner(&identity)
                    && row.identity.effect_match_name == identity.effect_match_name
                    && row.identity.match_name == identity.match_name && row.original == current)) {
                continue;
            }
            let legacy = baseline::baseline_key(&self.scan_meta.identity, &identity.effect_match_name, &identity.match_name);
            let key = format!("{legacy}|{}|{}|{:x}|{:x}",
                self.target.pid, self.target.creation_time, identity.address, identity.pointer);
            let mut baseline = BaselineEntry::from_identity(&identity, &current);
            baseline.capacity = identity.capacity;
            let matches = |entry: &&BaselineEntry| entry.matches_owner(&identity) && entry.covers_hex(&baseline.raw);
            let stored = |key: &str| self.store.as_ref().and_then(|store| store.get(key)).filter(matches);
            let same_process = old.map(|row| &row.baseline).filter(matches).or_else(|| stored(&key));
            let saved = same_process.or_else(|| stored(&legacy));
            let (original, target) = if let Some(entry) = saved.filter(|e| !e.raw.eq_ignore_ascii_case(&baseline.raw)) {
                if self.phase != Phase::Applied { self.recovery_scan_pending = true }
                let original = hex::decode(&entry.raw)?;
                // A shorter translation hides part of the allocation. Only an exact process
                // and owner match can authorize reading the saved capacity.
                if same_process.is_some() { identity.capacity = identity.capacity.max(entry.capacity) }
                if identity.capacity != original_capacity.len() as u64 {
                    original_capacity = self.backend.read(&identity)?;
                }
                if original.is_empty() || original.contains(&0) || original.len() >= original_capacity.len()
                    || original_capacity.len() as u64 != identity.capacity || !contains_raw(&original_capacity, &current) {
                    return Err(SessionError::Message(format!(
                        "{}@0x{:X} 无法验证原文恢复容量", identity.match_name, identity.address
                    )));
                }
                original_capacity[..original.len()].copy_from_slice(&original);
                original_capacity[original.len()] = 0;
                baseline.capacity = identity.capacity;
                baseline.last = std::mem::replace(&mut baseline.raw, entry.raw.clone());
                (original, Some(current))
            } else if saved.is_none() && let Some(bytes) = sources.original(&identity, &current)? {
                if original_capacity.len() != bytes.len() + 1 || !contains_raw(&original_capacity, &current) {
                    return Err(SessionError::Message("复制菜单的容量或内容已变化".into()));
                }
                original_capacity[..bytes.len()].copy_from_slice(bytes);
                baseline.last = std::mem::replace(&mut baseline.raw, hex::encode(bytes));
                (bytes.to_vec(), Some(current))
            } else {
                (current, None)
            };
            built.push(Record {
                identity, original, original_capacity, written: false, recovery: target.is_some(),
                target, baseline_key: key, baseline,
            });
        }
        Ok(built)
    }

    pub fn apply_on(&mut self, translator: &dyn Translator) -> Result<Summary> {
        self.apply_on_with_discovery(translator, &DiscoveryState::default(), &[], false)
    }

    pub fn apply_on_with_discovery(
        &mut self,
        translator: &dyn Translator,
        discovery: &DiscoveryState,
        visible_streams: &[u64],
        extend: bool,
    ) -> Result<Summary> {
        if self.phase.blocks_on() {
            return Err(SessionError::Message(format!(
                "popup session phase={}，禁止再次开启: {}",
                self.phase.as_str(),
                self.error
            )));
        }
        let mapping_key = translator.key();
        let mut scanned_on_restore = false;
        if self.phase == Phase::Applied {
            if !self.requires_remap(translator) {
                self.mapping_key = mapping_key.clone();
                if extend {
                    self.extend_on(translator, discovery, visible_streams)?;
                }
                match self.sync_targets(0, true) {
                    Ok(()) => return Ok(self.summary.clone()),
                    Err(SessionError::OwnerChanged(_)) => self.reset_cache(),
                    Err(error) => return Err(error),
                }
            }
            let was_empty = self.records.is_empty();
            self.restore()?;
            scanned_on_restore = was_empty && !self.records.is_empty();
        }
        if !matches!(self.phase, Phase::Idle | Phase::Off | Phase::FailedRestored) {
            return Err(SessionError::Message(format!(
                "popup session phase={} 不允许开启",
                self.phase.as_str()
            )));
        }
        self.timings_us.clear();
        let stage = Instant::now();
        self.background_discovery_pending = false;
        self.background_scan_error.clear();
        let known = if std::mem::take(&mut self.reuse_on) && !scanned_on_restore {
            // A stale snapshot is discarded before the full scan fallback.
            self.backend
                .scan_known(&self.target, discovery, visible_streams)
                .inspect_err(|error| eprintln!("popup cache scan failed: {error}")).ok().flatten()
                .filter(|scan| {
                    // An empty scan may coincide with another session publishing its journal.
                    if scan.records.is_empty() { return true }
                    // Reopening a project can reuse just a few addresses from the old layout.
                    let previous = self.owner_index();
                    let shared = scan.records.iter().filter(|row| previous.get(&row.identity.pointer)
                        .is_some_and(|&i| self.records[i].baseline.matches_owner(&row.identity))).count();
                    if shared == previous.len() { return true }
                    eprintln!("popup owner set changed ({shared}/{}), scanning again", previous.len());
                    false
                })
        } else {
            None
        };
        let full_scan = known.is_none();
        if scanned_on_restore {
            // A dictionary change can reuse the full scan just performed by restore.
            self.summary = Summary::default();
        } else if let Some(known) = known {
            self.adopt_scan(known.records)?;
            self.background_discovery_pending = true;
        } else {
            self.scan()?;
        }
        self.timings_us.insert("scan_us", stage.elapsed().as_micros());
        if self.records.iter().any(|record| record.recovery) {
            self.restore()?;
        } else {
            // A transient empty scan can miss live translations from a previous guard.
            self.recovered = full_scan
                && (!self.records.is_empty()
                    || (self.store.is_some() && !self.recovery_scan_pending));
        }
        self.mapping_key = mapping_key;
        self.summary.scanned = self.records.len();
        self.apply_records(translator, 0)?;
        Ok(self.summary.clone())
    }

    pub fn requires_remap(&self, translator: &dyn Translator) -> bool {
        self.phase == Phase::Applied && self.mapping_key != translator.key()
            && !self.same_menu_labels(translator)
    }

    // Automatic dictionary updates often add unrelated effect names. Recheck
    // owners as usual without tearing down identical live menu translations.
    fn same_menu_labels(&self, translator: &dyn Translator) -> bool {
        let encoding = self.scan_meta.diagnostics["encoding"].as_str().unwrap_or("");
        !self.records.is_empty() && self.records.iter().all(|row| {
            let id = &row.identity;
            let translated = translator.translate_with_encoding(
                &row.original, &id.effect_match_name, &id.match_name, encoding,
            );
            translated.is_ok_and(|text| if row.written {
                row.target.as_deref() == Some(text.as_slice())
            } else {
                !row.recovery && text == row.original
            })
        })
    }

    fn extend_on(
        &mut self,
        translator: &dyn Translator,
        discovery: &DiscoveryState,
        visible_streams: &[u64],
    ) -> Result<()> {
        let known = match self.backend.scan_known(&self.target, discovery, visible_streams) {
            Ok(Some(known)) => known,
            result => {
                // An incomplete discovery snapshot cannot supply new writes.
                // Existing translated owners still go through the regular verification.
                self.background_discovery_pending = true;
                self.background_scan_error = match result {
                    Err(error) => error.to_string(),
                    _ => "popup-discovery-cache-unavailable".to_owned(),
                };
                return Ok(());
            }
        };
        self.background_scan_error.clear();
        let mut previous = self.owner_index();
        let built = self.build_records(known.records, &previous, true)?;
        // A newly discovered alias blocks future writes. Restore our earlier write
        // only while its original owner and last translated bytes still match.
        let mut restored_alias = false;
        for pointer in known.conflicting_pointers {
            if let Some(&index) = previous.get(&pointer)
                && self.records[index].written
            {
                match self.restore_record(index, false) {
                    Ok(restored) => {
                        restored_alias = true;
                        self.summary.restored += usize::from(restored);
                    }
                    Err(error) => {
                        self.records[index].recovery = true;
                        self.phase = Phase::FailedRestoreRequired;
                        self.error = format!("popup alias 0x{pointer:X} 恢复失败: {error}");
                        return Err(SessionError::Message(self.error.clone()));
                    }
                }
            }
        }
        // Keep active rows in order. The existing index also identifies rows replaced by the scan.
        let old_count = previous.len();
        for row in &built { previous.remove(&row.identity.pointer); }
        if previous.len() != old_count {
            self.records.retain(|r| previous.contains_key(&r.identity.pointer));
        }
        let start = self.records.len();
        self.records.extend(built);
        if !self.records.is_empty() {
            self.recovery_scan_pending = false;
        }
        if start != self.records.len() {
            let previous_summary = self.summary.clone();
            self.summary.scanned = self.records.len();
            for index in start..self.records.len() {
                if self.records[index].recovery && let Err(error) = self.restore_record(index, false) {
                    return self.fail_and_recover(format!("popup 新记录恢复失败: {error}"));
                }
            }
            if let Err(error) = self.apply_records(translator, start) {
                // Rows that failed before the first write can be retried on the next refresh.
                if self.phase == Phase::Applied {
                    self.records.truncate(start);
                    self.summary = previous_summary;
                }
                return Err(error);
            }
        } else if restored_alias {
            self.persist_baseline()?;
        }
        self.scan_meta = self.backend.scan_meta();
        self.background_discovery_pending = discovery.is_pending();
        Ok(())
    }

    fn apply_records(&mut self, translator: &dyn Translator, start: usize) -> Result<()> {
        let encoding = self.scan_meta.diagnostics["encoding"].as_str().unwrap_or("");
        let stage = Instant::now();
        for record in &mut self.records[start..] {
            record.target = None;
            let id = &record.identity;
            let bytes = translator.translate_with_encoding(
                &record.original, &id.effect_match_name, &id.match_name, encoding,
            );
            let reason = match bytes {
                Err(error) if error.to_string().contains("ACP") => return Err(error),
                Err(error) => {
                    eprintln!("popup translation {}: {error}", id.match_name);
                    "translation"
                }
                Ok(text) if text == record.original => "unchanged-no-translation",
                Ok(text) if text.len() as u64 >= id.capacity => "capacity",
                Ok(text) if text.is_empty() || text.contains(&0) => "translation",
                Ok(text) => {
                    record.baseline.last = hex::encode(&text);
                    record.target = Some(text);
                    self.summary.translated += 1;
                    continue;
                }
            };
            self.summary.skipped += 1;
            self.summary.reason(reason);
        }
        self.timings_us.insert("mapping_us", stage.elapsed().as_micros());
        let stage = Instant::now();
        // Save intended bytes before writing. An empty scan cannot supersede a newer baseline.
        if !self.records.is_empty() { self.persist_baseline()? }
        self.timings_us.insert("save_baseline_us", stage.elapsed().as_micros());
        self.sync_targets(start, false)?;
        self.phase = Phase::Applied;
        self.error.clear();
        Ok(())
    }

    // A first scan may become stale before we write. A previously written owner
    // with unexpected bytes must instead block further work and trigger recovery.
    fn sync_targets(&mut self, start: usize, verifying: bool) -> Result<()> {
        let pending = |r: &Record| if verifying { r.written } else { r.target.is_some() };
        let ids: Vec<_> = self.records[start..].iter().filter(|r| pending(r)).map(|r| &r.identity).collect();
        let stage = Instant::now();
        let snapshots = if ids.is_empty() { Ok(Vec::new()) } else { self.backend.read_batch(&ids) };
        let snapshots = snapshots.and_then(|bytes| {
            if bytes.len() != ids.len() || bytes.iter().zip(&ids).any(|(b, id)| b.len() as u64 != id.capacity) {
                return Err(SessionError::Message("popup 批量回读数量或容量不符".into()));
            }
            Ok(bytes)
        });
        let snapshots = match snapshots {
            Ok(values) => values,
            Err(error @ SessionError::OwnerChanged(_)) if verifying => return Err(error),
            Err(error) if !self.records.iter().any(|r| r.written) => return Err(error),
            Err(error) => return self.fail_and_recover(format!("popup 回读失败: {error}")),
        };
        if !verifying {
            self.timings_us.insert("check_before_write_us", stage.elapsed().as_micros());
        }
        let stage = Instant::now();
        let targets = self.records[start..].iter_mut().filter(|r| pending(r));
        for (record, current) in targets.zip(snapshots) {
            let id = &record.identity;
            let Some(target) = record.target.as_deref() else {
                return self.fail_and_recover("已标记写入但没有目标字节".into());
            };
            if contains_raw(&current, target) {
                record.written = true;
                if !verifying { self.summary.already += 1 }
                continue;
            }
            if !contains_raw(&current, &record.original) {
                if verifying {
                    record.recovery = true;
                    let detail = format!("{}@0x{:X} 当前字节既不是目标也不是原文", id.match_name, id.address);
                    return self.fail_and_recover(detail);
                }
                self.summary.skipped += 1;
                self.summary.reason("external-change");
                continue;
            }
            // Include a partial write in recovery even if the backend never acknowledged it.
            record.written = true;
            if let Err(error) = self.backend.write(id, &record.original, target) {
                let detail = format!("{}@0x{:X} 写入失败: {error}", id.match_name, id.address);
                return self.fail_and_recover(detail);
            }
            self.summary.changed += 1;
            self.summary.written += 1;
        }
        if !verifying { self.timings_us.insert("apply_writes_us", stage.elapsed().as_micros()); }
        Ok(())
    }

    fn persist_baseline(&mut self) -> Result<()> {
        let Some(store) = self.store.as_mut() else {
            return Ok(());
        };
        for record in &self.records {
            let entry = &record.baseline;
            if entry.last.is_empty() || entry.raw == entry.last {
                store.remove(&record.baseline_key);
            } else if store.get(&record.baseline_key) != Some(entry) {
                store.insert(record.baseline_key.clone(), entry.clone());
            }
        }
        if let Err(error) = store.save() {
            self.baseline_error = format!("baseline-save:{error}");
            return Err(SessionError::Message(self.baseline_error.clone()));
        }
        self.baseline_error.clear();
        Ok(())
    }

    // Re-read every indexed tree. A partial result must never be used to
    // retire an owner, even if AE reports an unchanged project revision.
    fn indexed_owners(&mut self) -> Option<KnownScan> {
        let scan = self.backend.scan_known(&self.target, &DiscoveryState::new(), &[])
            .inspect_err(|error| eprintln!("popup index verification failed: {error}")).ok()??;
        if !self.backend.has_complete_index() || scan.records.len() != self.records.len() {
            return None;
        }
        let mut owners = self.owner_index();
        if scan.conflicting_pointers.iter().any(|pointer| owners.contains_key(pointer)) {
            return None;
        }
        for row in &scan.records {
            let old = &self.records[owners.remove(&row.identity.pointer)?];
            if !old.baseline.matches_owner(&row.identity)
                || old.identity.effect_match_name != row.identity.effect_match_name
                || old.identity.match_name != row.identity.match_name {
                return None;
            }
        }
        owners.is_empty().then_some(scan)
    }

    pub fn restore(&mut self) -> Result<Summary> {
        let stage = Instant::now();
        let indexed = std::mem::take(&mut self.indexed_restore) && self.phase == Phase::Applied
            && !self.recovery_scan_pending;
        if !indexed { self.cancel_prepared_known_scan(); }
        let reusable = self.phase == Phase::Applied || self.reuse_on;
        self.reuse_on = false;
        self.background_discovery_pending = false;
        self.background_scan_error.clear();
        if self.phase == Phase::Idle {
            self.backend.invalidate_scan_cache();
        }
        let unconfirmed = self.records.is_empty() && !self.recovered
            && (self.store.is_none() || self.baseline_pending());
        if self.recovery_scan_pending || unconfirmed {
            // Only an empty applied session can release its scan without
            // losing the original bytes needed to undo live writes.
            if self.phase == Phase::Applied && self.records.is_empty() {
                self.phase = Phase::Off;
                self.recovery_scan_pending = true;
            }
            // A guard restarted while mode=off still adopts text written by a
            // previous session, but only when the persisted owner+bytes prove
            // it is the same live definition. Live writes persist this file first.
            self.scan()?;
        }
        // An incomplete read-only pass has not touched any live menu. Keep
        // the current phase and journal so the next host tick can recheck it.
        let owners_started = Instant::now();
        let current = if self.records.iter().any(|row| row.written) {
            let checked = if indexed { self.indexed_owners() } else { None };
            let owners = match checked {
                Some(scan) => Some(scan),
                None => {
                    if indexed { eprintln!("popup index changed, checking all menu owners"); }
                    self.backend.rescan_owners(&self.target)?
                }
            };
            self.scan_meta = self.backend.scan_meta();
            owners
        } else { None };
        self.timings_us.insert("restore_owners_us", owners_started.elapsed().as_micros());
        if let Err(error) = self.restore_pending(false, current) {
            self.phase = Phase::FailedRestoreRequired;
            self.error = error;
            return Err(SessionError::Message(self.error.clone()));
        }
        self.timings_us.insert("restore_us", stage.elapsed().as_micros());
        self.recovered = !self.recovery_scan_pending;
        self.phase = Phase::Off;
        self.error.clear();
        self.mapping_key.clear();
        self.reuse_on = reusable;
        Ok(self.summary.clone())
    }

    // Explicit OFF stops at the first failure. Rollback after a write error
    // still tries every other owner and reports each failed recovery.
    fn restore_pending(&mut self, rollback: bool, current: Option<KnownScan>) -> std::result::Result<(), String> {
        let partial = rollback || self.phase == Phase::FailedRestoreRequired;
        let mut failures = Vec::new();
        let started = Instant::now();
        // A layer may have been duplicated immediately before the OFF request.
        // Remember copies before restoring their sources, even on dictionary changes.
        let live = current.as_ref().map(|scan| scan.records.iter()
            .map(|r| (r.identity.pointer, &r.identity)).collect::<HashMap<_, _>>());
        if let (Some(scan), Some(owners)) = (&current, &live) {
            let mut previous = self.owner_index();
            // AE can reuse either the menu object or its text allocation.
            // Only identities in this snapshot can identify a live source.
            previous.retain(|ptr, i| owners.get(ptr)
                .is_some_and(|id| self.records[*i].baseline.matches_owner(id)));
            let added = self.build_records(scan.records.clone(), &previous, true)
                .map_err(|error| error.to_string())?;
            if added.iter().any(|row| row.recovery) {
                self.records.extend(added.into_iter().filter(|row| row.recovery));
                self.persist_baseline().map_err(|error| error.to_string())?;
            }
        }
        if !rollback { self.timings_us.insert("recover_copies_us", started.elapsed().as_micros()); }
        let started = Instant::now();
        let mut retired = match (&current, &live) {
            (Some(snapshot), Some(owners)) if !rollback => {
                self.confirm_absent(snapshot, owners).map_err(|error| error.to_string())?
            }
            _ => HashMap::new(),
        };
        if !rollback { self.timings_us.insert("probe_absent_us", started.elapsed().as_micros()); }
        let started = Instant::now();
        let mut releases = Vec::with_capacity(retired.len());
        for index in 0..self.records.len() {
            if let Some(reason) = retired.remove(&index) {
                releases.push(self.retire_record(index, &reason));
                continue;
            }
            let record = &self.records[index];
            if !record.written && !record.recovery { continue }
            let committed = record.written && !record.recovery && !rollback;
            let result = match self.restore_record(index, partial) {
                Err(SessionError::OwnerChanged(reason)) if committed => {
                    self.check_retired_owner(index, current.as_ref(), reason)
                }
                other => other,
            };
            match result {
                Ok(did_restore) => self.summary.restored += usize::from(did_restore && !rollback),
                Err(error) => {
                    let id = &self.records[index].identity;
                    failures.push(format!("{}@0x{:X} 恢复失败: {error}", id.match_name, id.address));
                    if !rollback { break }
                }
            }
        }
        if !releases.is_empty() {
            eprintln!("popup retired {} owners: {}", releases.len(), releases.join(", "));
        }
        if !failures.is_empty() { return Err(failures.join("; ")) }
        if !rollback { self.timings_us.insert("restore_rows_us", started.elapsed().as_micros()); }
        if !rollback && !self.records.is_empty() {
            self.persist_baseline().map_err(|error| error.to_string())?;
        }
        if let Some(live) = live {
            // Drop old addresses only after the entire recovery journal is clear.
            self.records.retain(|r| live.get(&r.identity.pointer).is_some_and(|id| r.baseline.matches_owner(id)));
        }
        Ok(())
    }

    // Two independent reads must agree on a released owner. Any live,
    // reassigned or shared pointer keeps the normal per-record recovery.
    fn confirm_absent(
        &mut self, snapshot: &KnownScan, live: &HashMap<u64, &RecordIdentity>,
    ) -> Result<HashMap<usize, String>> {
        let candidates = self.records.iter().enumerate()
            .filter(|(_, row)| row.written && !row.recovery && row.target.is_some()
                && !live.contains_key(&row.identity.pointer)
                && !snapshot.conflicting_pointers.contains(&row.identity.pointer))
            .map(|(i, row)| (i, &row.identity)).collect::<Vec<_>>();
        let mut confirmed = HashMap::new();
        if candidates.len() < 2 { return Ok(confirmed) }
        for group in candidates.chunks(128) {
            let ids = group.iter().map(|&(_, id)| id).collect::<Vec<_>>();
            let first = self.backend.probe_owners(&ids)?;
            if first.len() != group.len() { return Err(SessionError::Message("菜单归属检查数量不符".into())); }
            let mut missing = Vec::new();
            for (&(i, id), result) in group.iter().zip(first) {
                match result {
                    Err(SessionError::OwnerChanged(reason)) => missing.push((i, id, reason)),
                    Err(error) => return Err(error),
                    Ok(_) => {}
                }
            }
            if missing.is_empty() { continue; }
            let ids = missing.iter().map(|&(_, id, _)| id).collect::<Vec<_>>();
            let second = self.backend.probe_owners(&ids)?;
            if second.len() != missing.len() { return Err(SessionError::Message("菜单归属复查数量不符".into())); }
            for ((i, _, reason), result) in missing.into_iter().zip(second) {
                match result {
                    Err(SessionError::OwnerChanged(_)) => { confirmed.insert(i, reason); }
                    Err(error) => return Err(error),
                    Ok(_) => return Err(SessionError::Message("旧菜单重新出现，保留恢复记录".into())),
                }
            }
        }
        Ok(confirmed)
    }

    fn retire_record(&mut self, index: usize, reason: &str) -> String {
        let row = &mut self.records[index];
        let id = &row.identity;
        row.written = false;
        row.baseline.last.clear();
        self.retired_owners += 1;
        format!("{}@0x{:X}: {reason}", id.match_name, id.address)
    }

    // A project swap destroys old AE objects. A read error or an empty scan
    // alone never authorizes dropping the journal or writing to a new owner.
    fn check_retired_owner(
        &mut self, index: usize, current: Option<&KnownScan>, reason: String,
    ) -> Result<bool> {
        let Some(snapshot) = current else { return Err(SessionError::OwnerChanged(reason)) };
        let row = &self.records[index];
        let id = &row.identity;
        if snapshot.conflicting_pointers.contains(&id.pointer) {
            return Err(SessionError::OwnerChanged(format!("{reason}，菜单指针存在多个归属")));
        }
        if let Some(new) = snapshot.records.iter().find(|r| r.identity.pointer == id.pointer) {
            if row.baseline.matches_owner(&new.identity)
                || self.backend.read(&new.identity)? != new.original_capacity {
                return Err(SessionError::OwnerChanged(format!("{reason}，菜单归属仍在变化")));
            }
            // If the replacement still contains our translation, it needs its
            // own verified recovery entry before the old one can be discarded.
            if row.target.as_ref() == Some(&new.original)
                && !self.records.iter().any(|r| r.recovery && r.baseline.matches_owner(&new.identity)
                    && r.target.as_ref() == Some(&new.original)) {
                return Err(SessionError::OwnerChanged(format!("{reason}，新菜单缺少独立的原文依据")));
            }
        }
        match self.backend.read(id) {
            Err(SessionError::OwnerChanged(_)) => {
                eprintln!("popup retired {}", self.retire_record(index, &reason));
                Ok(false)
            }
            Ok(_) => Err(SessionError::Message("旧菜单重新出现，保留恢复记录".into())),
            Err(error) => Err(error),
        }
    }

    fn restore_record(&mut self, index: usize, allow_partial: bool) -> Result<bool> {
        let record = &mut self.records[index];
        let target = record.target.as_deref()
            .ok_or_else(|| SessionError::Message("记录缺少目标字节".into()))?;
        let current = self.backend.read(&record.identity)?;
        let restore = current != record.original_capacity;
        if restore {
            let expected = if contains_raw(&current, target) {
                target
            } else if allow_partial && !record.recovery
                && matches_interrupted_write(&current, &record.original_capacity, target) {
                let end = current.iter().position(|&b| b == 0)
                    .ok_or_else(|| SessionError::Message("部分写入缺少结尾 NUL".into()))?;
                &current[..end]
            } else {
                return Err(SessionError::Message("当前字节既不是目标也不是原文，拒绝覆盖".into()));
            };
            self.backend.restore(&record.identity, Some(expected), &record.original, &record.original_capacity)?;
        }
        record.written = false;
        record.recovery = false;
        record.baseline.last.clear();
        Ok(restore)
    }

    fn fail_and_recover(&mut self, reason: String) -> Result<()> {
        (self.phase, self.error) = match self.restore_pending(true, None) {
            Ok(()) => (Phase::FailedRestored, format!("{reason}；已安全恢复原文")),
            Err(error) => (Phase::FailedRestoreRequired, format!("{reason}；安全恢复失败: {error}")),
        };
        Err(SessionError::Message(self.error.clone()))
    }

    // OFF permits re-enabling after a transient empty scan. Releasing the
    // target also requires confirmation that no recovery is still pending.
    fn restore_before_release(&mut self) -> Result<()> {
        if self.needs_restore() {
            self.restore()?;
            if self.needs_restore() {
                self.error = "popup 原文恢复尚未确认".into();
                return Err(SessionError::Message(self.error.clone()));
            }
        }
        Ok(())
    }

    fn reset_cache(&mut self) {
        self.backend.invalidate_scan_cache();
        self.indexed_restore = false;
        self.reuse_on = false;
        self.background_discovery_pending = false;
        self.background_scan_error.clear();
    }

    pub fn close(&mut self) -> bool {
        if self.phase == Phase::Closed && !self.needs_restore() {
            return true;
        }
        if self.restore_before_release().is_err() {
            return false;
        }
        self.phase = Phase::Closed;
        self.reset_cache();
        true
    }

    pub fn session_lost(&mut self, host_alive: bool) -> bool {
        if !host_alive {
            self.abandon();
            return true;
        }
        self.reset_cache();
        if !self.needs_restore() {
            self.phase = Phase::Off;
            return true;
        }
        // Once the connection is lost, any attempted write is recoverable
        // only while the verified owner holds its original or translated text.
        for record in &mut self.records {
            record.recovery |= record.written;
        }
        let restored = self.restore_before_release().is_ok();
        self.reuse_on = false;
        restored
    }

    pub fn abandon(&mut self) {
        // A confirmed process exit releases the live buffers and only its
        // PID/creation-time records. Legacy and other owners remain recoverable.
        if let Some(store) = self.store.as_mut()
            && let Err(error) = store.discard_exited(self.target.pid, self.target.creation_time)
        {
            self.baseline_error = format!("baseline-discard-exited:{error}");
            eprintln!("{}", self.baseline_error);
        }
        self.release_records();
        self.phase = Phase::Closed;
        self.error = "target-exited".into();
    }

    fn release_records(&mut self) {
        self.records.clear();
        self.mapping_key.clear();
        self.recovered = false;
        self.recovery_scan_pending = false;
        self.reset_cache();
    }

    pub fn rebind(&mut self, target: Target) -> Result<()> {
        if target == self.target {
            if self.phase == Phase::Closed && !self.needs_restore() {
                self.phase = Phase::Idle;
                self.error.clear();
            }
            return Ok(());
        }
        self.restore_before_release()?;
        self.release_records();
        self.target = target;
        self.phase = Phase::Idle;
        self.error.clear();
        self.summary = Summary::default();
        Ok(())
    }

    pub fn diagnostics(&self) -> Value {
        let (mut written, mut recovery) = (0usize, 0usize);
        for record in &self.records {
            written += usize::from(record.written);
            recovery += usize::from(record.recovery);
        }
        json!({
            "backend": self.backend.kind(),
            "phase": self.phase.as_str(),
            "target": self.target,
            "records": self.records.len(),
            "written": written,
            "recovery": recovery,
            "retired_owners": self.retired_owners,
            "changed": self.summary.changed,
            "already": self.summary.already,
            "skipped": self.summary.skipped,
            "reasons": self.summary.reasons,
            "restore_pending": self.pending_session() || written != 0 || recovery != 0,
            "background_discovery_pending": self.background_discovery_pending,
            "background_scan_error": self.background_scan_error,
            "baseline": {
                "entries": self.store.as_ref().map_or(0, BaselineStore::len),
                "error": self.baseline_error,
            },
            "scan": self.scan_meta.diagnostics,
            "timings_us": self.timings_us,
            "error": self.error,
        })
    }

    /// Publish copies of the original definitions retained by the verified scan.
    pub fn capture_definitions(&self) -> Vec<CapturedPopupDefinition> {
        let Some(encoding) = self.scan_meta.diagnostics["encoding"].as_str() else {
            return Vec::new();
        };
        let mut definitions = BTreeMap::new();
        for record in &self.records {
            let owner = &record.identity;
            if owner.effect_match_name.is_empty() || owner.match_name.is_empty() {
                continue;
            }
            let decoded = match encoding {
                "gbk" | "mbcs" => encoding_rs::GBK
                    .decode_without_bom_handling_and_without_replacement(&record.original),
                "utf8" | "utf-8" => std::str::from_utf8(&record.original).ok().map(Into::into),
                _ => None,
            };
            let Some(decoded) = decoded.filter(|text| text.contains('|')) else {
                continue;
            };
            let key = (&owner.effect_match_name, &owner.match_name, decoded);
            if let Some(capacity) = definitions.get_mut(&key) {
                *capacity = owner.capacity.min(*capacity);
            } else if definitions.len() < 1024 {
                definitions.insert(key, owner.capacity);
            }
        }
        definitions.into_iter().map(|((effect, parameter, decoded), capacity)| {
            CapturedPopupDefinition {
                effect: effect.clone(), parameter: parameter.clone(),
                options: decoded.split('|').map(str::to_owned).collect(),
                encoding: encoding.to_owned(), capacity, display_only: false,
            }
        }).collect()
    }
}

fn contains_raw(capacity: &[u8], raw: &[u8]) -> bool {
    !raw.is_empty() && capacity.starts_with(raw) && capacity.get(raw.len()) == Some(&0)
}
