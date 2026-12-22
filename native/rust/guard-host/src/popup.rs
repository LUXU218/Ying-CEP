//! Optional native popup channel for the Rust guard.
//!
//! The Python managed guard remains the default popup owner. This module is
//! constructed only when `AELOC_POPUP_BACKEND=rust` (or the matching CLI
//! argument) is explicit, and it is owned by the same control loop that owns
//! the Frida language session.

use std::{
    path::PathBuf,
    sync::{Arc, atomic::{AtomicBool, Ordering}},
    thread::{self, JoinHandle},
    time::Instant,
};

use aelocalizer_guard_core::HostIdentity;
use aelocalizer_popup_scan::{DiscoveryOptions, DiscoveryResult, DiscoveryState, ParameterRow, ScanError};
use aelocalizer_popup_session::{Mapping, Phase, PopupRpcSlot, PopupSession, Target, Translator};
use serde_json::{Value, json};

use crate::host::{DiscoveryOutcome, HostConfig, PopupOutcome, PopupPort};

struct Search {
    stop: Arc<AtomicBool>,
    worker: JoinHandle<Result<(DiscoveryState, DiscoveryResult), ScanError>>,
}

pub struct NativePopupPort {
    data_root: PathBuf,
    dict_dir: PathBuf,
    rpc: Option<PopupRpcSlot>,
    session: Option<PopupSession>,
    discovery: DiscoveryState,
    search: Option<Search>,
    next_search: Option<Instant>,
    queued_mapping: Option<String>,
    discovered_rows: Vec<ParameterRow>,
    visible_streams: Vec<u64>,
    background_scan_due: bool,
    reconnecting: bool,
}

impl NativePopupPort {
    pub fn new(config: &HostConfig) -> Self {
        Self {
            data_root: config.paths.data_root.clone(),
            dict_dir: config.paths.engine_dict.clone(),
            rpc: None,
            session: None,
            discovery: DiscoveryState::new(),
            search: None,
            next_search: None,
            queued_mapping: None,
            discovered_rows: Vec::new(),
            visible_streams: Vec::new(),
            background_scan_due: false,
            reconnecting: false,
        }
    }

    /// Popup port that performs every real read/write through the guard's
    /// verified Frida script. Without a slot the backend fails closed instead
    /// of opening a writable process handle.
    pub fn with_rpc(config: &HostConfig, rpc: PopupRpcSlot) -> Self {
        Self { rpc: Some(rpc), ..Self::new(config) }
    }

    fn session_for(&mut self, host: &HostIdentity) -> Result<&mut PopupSession, String> {
        let same = self.session.as_ref().is_some_and(|s| {
            let t = s.target();
            t.pid == host.pid && t.creation_time == host.ctime && t.image == host.image
        });
        if self.session.is_some() && !same {
            // The guard accepts a replacement only after the old process exits.
            self.session = None;
            self.reset_discovery();
            self.reconnecting = false;
        }
        if self.reconnecting && self.agent_unavailable() {
            return Err("popup-agent-not-attached".into());
        }
        if let Some(session) = &mut self.session {
            if session.phase() == Phase::Closed {
                session.rebind(session.target().clone()).map_err(|e| format!("popup-rebind:{e}"))?;
            }
        } else {
            let target = Target { pid: host.pid, creation_time: host.ctime, image: host.image.clone() };
            self.session = Some(match &self.rpc {
                Some(rpc) => PopupSession::agent(target, &self.data_root, rpc.clone()),
                None => PopupSession::native(target, &self.data_root),
            });
        }
        Ok(self.session.as_mut().expect("popup session bound"))
    }

    fn agent_unavailable(&self) -> bool {
        self.rpc
            .as_ref()
            .is_some_and(|slot| slot.lock().map_or(true, |rpc| rpc.is_none()))
    }

    fn cancel_search(&mut self) {
        if let Some(search) = self.search.take() {
            search.stop.store(true, Ordering::Relaxed);
            match search.worker.join() {
                Ok(Ok(_) | Err(ScanError::Cancelled)) => {}
                Ok(Err(error)) => eprintln!("popup discovery during cancellation: {error}"),
                Err(_) => eprintln!("popup discovery worker panicked during cancellation"),
            }
        }
    }

    fn reset_discovery(&mut self) {
        self.cancel_search();
        self.next_search = None;
        self.queued_mapping = None;
        self.discovery.reset();
        self.discovered_rows.clear();
        self.background_scan_due = false;
    }

    fn discover_once(&mut self, host: &HostIdentity, streams: &[u64]) -> DiscoveryOutcome {
        if !self.session.as_ref().is_some_and(|s| s.phase() == Phase::Applied) {
            return DiscoveryOutcome::unsupported();
        }
        if self.next_search.is_some_and(|due| Instant::now() < due) {
            return DiscoveryOutcome::unsupported();
        }
        let pending = || DiscoveryOutcome {
            available: true, pending: true, rows_pending: self.background_scan_due,
            error: String::new(),
            diag: json!({"source": "read-only-discovery", "phase": "scanning", "pending": true}),
        };
        if self.search.as_ref().is_some_and(|search| !search.worker.is_finished()) {
            return pending();
        }
        let result = if let Some(search) = self.search.take() {
            search.worker.join().map_err(|_| "菜单扫描线程异常退出".to_owned())
                .and_then(|result| result.map_err(|error| error.to_string()))
        } else {
            let pid = host.pid;
            let root = self.data_root.clone();
            let options = DiscoveryOptions { visible_streams: streams.to_vec(), ..Default::default() };
            let index = self.discovery.checked_map()
                .or_else(|| self.session.as_ref().and_then(PopupSession::effect_index));
            let stop = Arc::new(AtomicBool::new(false));
            let cancelled = Arc::clone(&stop);
            match thread::Builder::new().name("popup-discovery".into()).spawn(move || {
                let mut state = DiscoveryState::with_effect_index(index);
                let found = aelocalizer_popup_scan::discover_until(
                    pid, &root, &mut state, &options, Some(&cancelled),
                )?;
                Ok((state, found))
            }) {
                Ok(worker) => { self.search = Some(Search { stop, worker }); return pending() }
                Err(error) => Err(error.to_string()),
            }
        };
        match result.and_then(|(state, result)| {
            if result.identity.pid != host.pid || result.identity.creation_time != host.ctime
                || !result.identity.image.eq_ignore_ascii_case(&host.image) {
                return Err("后台扫描目标已变更".into());
            }
            self.discovery = state;
            Ok(result)
        }) {
            Ok(result) => {
                self.next_search = Some(Instant::now() + DiscoveryOptions::default().rescan_interval);
                let changed = self.discovered_rows != result.rows;
                if self.rpc.is_some() && (changed || self.session.as_ref().is_some_and(PopupSession::background_discovery_pending)) {
                    self.background_scan_due = true;
                }
                self.discovered_rows = result.rows;
                DiscoveryOutcome {
                    available: true,
                    pending: result.pending,
                    rows_pending: self.background_scan_due,
                    error: String::new(),
                    diag: json!({
                        "backend": "rust-native",
                        "source": "read-only-discovery",
                        "phase": if result.pending { "scanning" } else { "ready" },
                        "identity": result.identity.key(),
                        "identity_changed": result.identity_changed,
                        "pending": result.pending,
                        "rows_pending": self.background_scan_due,
                        "discovery_pending": result.discovery_pending,
                        "regions_total": result.regions_total,
                        "regions_scanned": result.regions_scanned,
                        "parade_search": self.discovery.search_stats(),
                        "cache_hits": result.cache_hits,
                        "parades": result.parades_found,
                        "roots": result.roots_found,
                        "visible_roots": result.visible_roots.len(),
                        "rows": result.rows_found,
                        "visible_streams": streams.len(),
                    }),
                }
            }
            Err(error) => {
                eprintln!("popup discovery: {error}");
                let error = error.to_string();
                DiscoveryOutcome {
                    available: true,
                    pending: false,
                    rows_pending: false,
                    error: error.clone(),
                    diag: json!({
                        "backend": "rust-native",
                        "source": "read-only-discovery",
                        "phase": "failed",
                        "pending": false,
                        "visible_streams": streams.len(),
                        "error": error,
                    }),
                }
            }
        }
    }

    fn outcome(&self, mode: &str, error: Option<String>) -> PopupOutcome {
        if self.reconnecting {
            let diagnostics = self.diagnostics();
            return PopupOutcome {
                ready: false,
                error: error
                    .unwrap_or_else(|| diagnostics["error"].as_str().unwrap_or_default().into()),
                phase: "session-lost".into(),
                restore_unknown: true,
                diag: diagnostics,
            };
        }
        let Some(session) = self.session.as_ref() else {
            return PopupOutcome {
                ready: mode != "on",
                error: error.unwrap_or_else(|| "popup-session-not-started".into()),
                phase: "idle".into(),
                restore_unknown: false,
                diag: json!({"backend": "rust-native", "phase": "idle"}),
            };
        };
        let phase = session.phase();
        let ready = match mode {
            "on" => phase == Phase::Applied,
            "off" => matches!(phase, Phase::Off | Phase::Closed | Phase::FailedRestored),
            _ => true,
        } && error.is_none();
        PopupOutcome {
            ready,
            error: error
                .filter(|value| !value.is_empty())
                .unwrap_or_else(|| session.error().to_owned()),
            phase: phase.as_str().to_owned(),
            restore_unknown: phase != Phase::Applied && session.needs_restore(),
            diag: self.diagnostics(),
        }
    }

    fn apply_mode(&mut self, mode: &str, host: &HostIdentity) -> PopupOutcome {
        if mode != "on" && mode != "off" {
            return self.outcome(mode, None);
        }
        if mode == "off" {
            self.background_scan_due = false;
            self.queued_mapping = None;
        }
        if let Err(error) = self.session_for(host) {
            if self.reconnecting {
                return self.outcome(mode, Some(error));
            }
            return PopupOutcome {
                ready: false,
                error,
                phase: "failed".into(),
                restore_unknown: false,
                diag: json!({"backend": "rust-native", "phase": "failed"}),
            };
        }
        if self.reconnecting {
            // The replacement RPC uses this AE's existing verified records.
            // Keep retrying restoration even if the ON dictionary is unavailable.
            let session = self.session.as_mut().expect("session bound above");
            if let Err(error) = session.restore() {
                return self.outcome(mode, Some(format!("popup-restore:{error}")));
            }
            self.reconnecting = false;
            if mode == "off" {
                return self.outcome(mode, None);
            }
        }
        let session = self.session.as_mut().expect("popup session bound");
        let result = if mode == "on" {
            let mapping = match Mapping::load(&self.dict_dir) {
                Ok(mapping) => mapping,
                Err(error) => {
                    session.cancel_prepared_known_scan();
                    return self.outcome(mode, Some(format!("popup-mapping:{error}")));
                }
            };
            // Dictionary publishers can deliver multiple changes while AE is
            // duplicating a layer. Confirm the latest version on the normal
            // language heartbeat before rebuilding the menu journal.
            let key = mapping.key();
            if session.requires_remap(&mapping) && self.queued_mapping.as_ref() != Some(&key) {
                self.queued_mapping = Some(key);
                return PopupOutcome {
                    ready: false, error: String::new(), phase: "mapping-pending".into(),
                    restore_unknown: false, diag: self.diagnostics(),
                };
            }
            self.queued_mapping = None;
            session.apply_on_with_discovery(
                &mapping, &self.discovery, &self.visible_streams, self.background_scan_due,
            )
        } else {
            session.restore()
        };
        match result {
            Ok(_) => {
                // A click has already verified the current parameter rows.
                // Compare the next background observation with those rows,
                // not an empty list left over from a project switch.
                if let Some(rows) = session.take_verified_rows() && mode == "on" {
                    self.discovered_rows = rows;
                }
                self.background_scan_due = false;
                self.outcome(mode, None)
            }
            Err(error) => self.outcome(mode, Some(error.to_string())),
        }
    }
}

impl PopupPort for NativePopupPort {
    fn prepare_index(&mut self, host: &HostIdentity, index: &Value) {
        if self.session.is_some() || self.reconnecting { return; }
        let index = match serde_json::from_value(index.clone()) {
            Ok(index) => index,
            Err(error) => {
                eprintln!("invalid CEP menu index: {error}");
                return;
            }
        };
        match self.session_for(host) {
            Ok(session) => {
                session.prepare_index(index);
                self.next_search = Some(Instant::now() + DiscoveryOptions::default().rescan_interval);
            }
            Err(error) => eprintln!("CEP menu index ignored: {error}"),
        }
    }

    fn prepare_project(&mut self, unchanged: Option<bool>) {
        if !self.session.as_ref().is_some_and(|s| s.phase() == Phase::Off) { return; }
        match unchanged {
            Some(true) => {
                // Reopening the same project does not need another full scan
                // on the very next tick. Keep independent discovery for edits.
                self.next_search = Some(Instant::now() + DiscoveryOptions::default().rescan_interval);
            }
            Some(false) => {
                self.reset_discovery();
                if let Some(session) = self.session.as_mut() { session.invalidate_idle_index(); }
            }
            None => self.next_search = None,
        }
    }

    fn prepare_off(&mut self, host: &HostIdentity, unchanged: bool) {
        // Restoration after an edit rebuilds the live owner list. Do not
        // merge hints from the earlier project back into it on the next ON.
        // The session keeps its verified allocation index for the rescan.
        if unchanged {
            self.cancel_search();
        } else {
            self.reset_discovery();
        }
        if !self.reconnecting && let Some(session) = self.session.as_mut() {
            let target = session.target();
            if target.pid == host.pid && target.creation_time == host.ctime && target.image == host.image {
                session.prepare_restore(unchanged);
            }
        }
    }

    fn discard_prepared_off(&mut self) {
        if let Some(session) = self.session.as_mut() {
            session.discard_prepared_restore();
        }
    }

    fn prepare_on(&mut self, host: &HostIdentity) {
        if !self.reconnecting
            && let Ok(session) = self.session_for(host)
        {
            session.prepare_scan();
        }
    }

    fn prepare_known_on(&mut self, host: &HostIdentity, streams: &[u64]) {
        if !self.reconnecting
            && let Some(session) = self.session.as_mut()
            && session.target().pid == host.pid
            && session.target().creation_time == host.ctime
            && session.target().image.eq_ignore_ascii_case(&host.image)
        {
            session.prepare_known_scan(&self.discovery, streams);
        }
    }

    fn set_visible_streams(&mut self, streams: Vec<u64>) {
        if self.visible_streams != streams {
            self.background_scan_due |= self.rpc.is_some() && !streams.is_empty();
            self.visible_streams = streams;
        }
    }

    fn apply(&mut self, mode: &str, host: &HostIdentity, _generation: u64) -> PopupOutcome {
        self.apply_mode(mode, host)
    }

    fn refresh(&mut self, mode: &str, host: &HostIdentity, _generation: u64) -> PopupOutcome {
        self.apply_mode(mode, host)
    }

    fn status(&self, mode: &str) -> PopupOutcome {
        self.outcome(mode, None)
    }

    fn close(&mut self) -> bool {
        self.reset_discovery();
        self.visible_streams.clear();
        self.session.as_mut().is_none_or(|session| session.close())
    }

    fn session_lost(&mut self, host_alive: bool) -> bool {
        self.reset_discovery();
        self.visible_streams.clear();
        if !host_alive {
            if let Some(mut session) = self.session.take() {
                session.abandon();
            }
            self.reconnecting = false;
            return true;
        }
        let restored = self
            .session
            .as_mut()
            .is_none_or(|session| session.session_lost(true));
        if !restored && self.agent_unavailable() {
            // Restore the saved originals using the next agent before writing
            // any new translations to this AE process.
            self.reconnecting = true;
        }
        restored
    }

    fn needs_restore(&self) -> bool {
        self.reconnecting
            || self
                .session
                .as_ref()
                .is_some_and(PopupSession::needs_restore)
    }

    fn diagnostics(&self) -> Value {
        if self.reconnecting {
            return json!({
                "backend": "rust-frida-agent",
                "phase": "session-lost",
                "error": if self.agent_unavailable() {
                    "popup-agent-not-attached"
                } else {
                    "popup-restore-required"
                },
                "restore_unknown": true,
            });
        }
        let mut diagnostics = self
            .session
            .as_ref()
            .map(PopupSession::diagnostics)
            .unwrap_or_else(|| json!({"backend": "rust-native", "phase": "idle"}));
        diagnostics["rows_pending"] = json!(self.background_scan_due);
        diagnostics
    }

    fn capture_definitions(
        &self,
        host: &HostIdentity,
    ) -> Vec<aelocalizer_popup_session::CapturedPopupDefinition> {
        self.session
            .as_ref()
            .filter(|session| {
                let target = session.target();
                !self.reconnecting
                    && target.pid == host.pid
                    && target.creation_time == host.ctime
                    && target.image.eq_ignore_ascii_case(&host.image)
            })
            .map_or_else(Vec::new, PopupSession::capture_definitions)
    }

    fn discover(&mut self, host: &HostIdentity, streams: &[u64]) -> DiscoveryOutcome {
        self.discover_once(host, streams)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reconnect_stays_pending_on_restore_error_without_a_dictionary() {
        let data = tempfile::tempdir().unwrap();
        let mut baseline = aelocalizer_popup_session::BaselineStore::load(data.path());
        baseline.insert(
            "effect|parameter".into(),
            aelocalizer_popup_session::BaselineEntry {
                raw: "656e".into(),
                last: "7a68".into(),
                capacity: 3,
                address: 0x2000,
                guid: "00112233445566778899aabbccddeeff".into(),
                parent: 0x1000,
                pointer: 0x3000,
            },
        );
        baseline.save().unwrap();
        let host = HostIdentity {
            pid: 0,
            ctime: 1,
            image: "unavailable-qa-target".to_owned(),
        };
        let mut popup = NativePopupPort {
            data_root: data.path().to_path_buf(),
            dict_dir: data.path().to_path_buf(),
            rpc: None,
            session: None,
            discovery: DiscoveryState::new(),
            search: None,
            next_search: None,
            queued_mapping: None,
            discovered_rows: Vec::new(),
            visible_streams: Vec::new(),
            background_scan_due: false,
            reconnecting: true,
        };
        for _ in 0..2 {
            let outcome = popup.apply_mode("on", &host);
            assert!(outcome.error.starts_with("popup-restore:"), "{outcome:?}");
            assert_eq!(outcome.phase, "session-lost");
            assert!(outcome.restore_unknown);
            assert!(popup.reconnecting);
        }
    }
}
