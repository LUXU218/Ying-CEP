//! Read-only scans supply candidates. The attached agent verifies live owners and performs all writes.

use std::{
    path::PathBuf,
    sync::{
        Arc, Mutex,
        atomic::{AtomicU64, Ordering},
    },
    thread::{self, JoinHandle},
    time::Duration,
};

use aelocalizer_popup_scan::{
    DiscoveryIdentity, DiscoveryState, EffectIndex, MenuIndex, ParadeCache, ScanResult, scan_builtin, scan_cached,
    scan_changes, scan_prepared,
};
use aelocalizer_popup_write::RecordIdentity;
use serde_json::{Value, json};

use crate::backend::{
    BackendRecord, KnownScan, PopupBackend, Result, ScanMeta, SessionError, Target, verified_records,
};

/// Extension appended to the production language agent. It installs no hooks
/// and is inert until the guard calls its RPCs.
pub const POPUP_AGENT_EXTENSION: &str = include_str!("popup_agent.js");
pub const POPUP_AGENT_PROTOCOL: u64 = 1;
pub use aelocalizer_popup_scan::POPUP_FIELD_OFFSET;

const RPC_TIMEOUT: Duration = Duration::from_secs(5);
const BATCH_TIMEOUT: Duration = Duration::from_secs(120);

/// RPC channel to the guard's loaded production agent.
pub trait PopupRpc: Send + Sync {
    fn call(
        &self,
        method: &str,
        args: &[Value],
        timeout: Duration,
    ) -> std::result::Result<Value, String>;
}

pub type SharedPopupRpc = Arc<dyn PopupRpc>;
pub type PopupRpcSlot = Arc<Mutex<Option<SharedPopupRpc>>>;

pub fn rpc_slot() -> PopupRpcSlot {
    Arc::new(Mutex::new(None))
}

pub struct AgentPopupBackend {
    target: Target,
    data_root: PathBuf,
    rpc: PopupRpcSlot,
    meta: ScanMeta,
    batch_ms: AtomicU64,
    early_scan: Option<JoinHandle<Option<ScanResult>>>,
    restore_scan: Option<JoinHandle<aelocalizer_popup_scan::Result<ScanResult>>>,
    early_known_scan: Option<PreparedKnownScan>,
    parade_cache: Option<Arc<ParadeCache>>,
    effect_index: Option<Arc<EffectIndex>>,
    verified_rows: Option<Vec<aelocalizer_popup_scan::ParameterRow>>,
}

struct PreparedKnownScan {
    discovery_identity: Option<DiscoveryIdentity>,
    visible_streams: Arc<[u64]>,
    worker: JoinHandle<Option<ScanResult>>,
}

#[derive(Clone, Copy)]
enum ScanOverlap {
    None,
    Attach,
    Title,
}

impl AgentPopupBackend {
    pub fn new(target: Target, data_root: impl Into<PathBuf>, rpc: PopupRpcSlot) -> Self {
        Self {
            target,
            data_root: data_root.into(),
            rpc,
            meta: ScanMeta::default(),
            batch_ms: AtomicU64::new(0),
            early_scan: None,
            restore_scan: None,
            early_known_scan: None,
            parade_cache: None,
            effect_index: None,
            verified_rows: None,
        }
    }

    pub fn batch_ms(&self) -> u64 {
        self.batch_ms.load(Ordering::Relaxed)
    }

    fn ping(&self) -> Result<()> {
        let value = self.call("aelocPopupPing", &[], RPC_TIMEOUT)?;
        if value["protocol"] != POPUP_AGENT_PROTOCOL || value["fieldOffset"] != POPUP_FIELD_OFFSET {
            return Err(SessionError::Message("popup-agent-protocol-mismatch".into()));
        }
        Ok(())
    }

    fn call(&self, method: &str, args: &[Value], timeout: Duration) -> Result<Value> {
        let channel = self.rpc.lock()
            .map_err(|_| SessionError::Message("popup-agent-lock-poisoned".into()))?
            .clone().ok_or_else(|| SessionError::Message("popup-agent-not-attached".into()))?;
        let value = channel.call(method, args, timeout).map_err(SessionError::Message)?;
        if value["ok"] != true {
            let error = value["error"].as_str().unwrap_or("invalid response");
            if method == "aelocPopupRead" && value["ownerChanged"] == true {
                return Err(SessionError::OwnerChanged(error.to_owned()));
            }
            return Err(SessionError::Message(format!("{method}:{error}")));
        }
        Ok(value)
    }

    fn args(id: &RecordIdentity) -> Vec<Value> {
        let addr = |address: u64| Value::String(format!("0x{address:X}"));
        vec![
            addr(id.address), Value::String(id.guid.clone()), addr(id.parent), addr(id.pointer),
            addr(id.offset), addr(id.popup_vt), Value::from(id.capacity),
        ]
    }

    fn decode(id: &RecordIdentity, result: &Value) -> Result<Vec<u8>> {
        if result["ok"] != true {
            let error = result["error"].as_str().unwrap_or("invalid response");
            if result["ownerChanged"] == true {
                return Err(SessionError::OwnerChanged(error.to_owned()));
            }
            return Err(SessionError::Message(format!("{}@0x{:X}:{error}", id.match_name, id.address)));
        }
        let data = result["bytes"].as_str()
            .ok_or_else(|| SessionError::Message("popup-agent-read:bytes".into()))?;
        if data.len() as u64 != id.capacity.saturating_mul(2) {
            return Err(SessionError::Message(format!(
                "{}@0x{:X} agent 读取长度与 capacity 不一致", id.match_name, id.address
            )));
        }
        Ok(hex::decode(data)?)
    }

    fn batch<'a>(&self, ids: impl ExactSizeIterator<Item = &'a RecordIdentity> + Clone) -> Result<Vec<Vec<u8>>> {
        self.batch_results(ids)?.into_iter().collect()
    }

    fn batch_results<'a>(&self, ids: impl ExactSizeIterator<Item = &'a RecordIdentity> + Clone) -> Result<Vec<Result<Vec<u8>>>> {
        if ids.len() == 0 { return Ok(Vec::new()) }
        let items = ids.clone().map(|id| Value::Array(Self::args(id))).collect();
        let value = self.call("aelocPopupReadMany", &[Value::Array(items)], BATCH_TIMEOUT)?;
        if let Some(ms) = value["ms"].as_u64() { self.batch_ms.store(ms, Ordering::Relaxed); }
        let results = value["results"].as_array()
            .ok_or_else(|| SessionError::Message("popup-agent-read-many:results".into()))?;
        if results.len() != ids.len() { return Err(SessionError::Message("popup-agent-read-many:length".into())) }
        Ok(ids.zip(results).map(|(id, item)| Self::decode(id, item)).collect())
    }

    fn write_bytes(&self, id: &RecordIdentity, expected: Option<&[u8]>, target: &[u8]) -> Result<()> {
        aelocalizer_popup_write::ensure_capacity(target, id.capacity)?;
        let mut args = Self::args(id);
        let expected = expected.ok_or_else(|| SessionError::Message("写入缺少预期字节".into()))?;
        args.push(Value::String(hex::encode(expected)));
        args.push(Value::String(hex::encode(target)));
        self.call("aelocPopupWrite", &args, RPC_TIMEOUT).map(drop)
    }

    fn verify_scan(&mut self, result: ScanResult, overlap: ScanOverlap) -> Result<KnownScan> {
        let identity = self.target.scan_identity(&result)?;
        let mut diagnostics = json!({
            "backend": "rust-frida-agent",
            "source": "read-only-scan/agent-verified",
            "identity": identity,
            "encoding": result.diagnostics.encoding,
            "rows": result.diagnostics.rows,
            "records": result.diagnostics.records,
            "vt_mismatch": result.diagnostics.vt_mismatch,
            "ptr_invalid": result.diagnostics.ptr_invalid,
            "alias_conflicts": result.diagnostics.alias_conflicts,
            "scan_millis": result.diagnostics.scan_millis,
            "scan_overlapped_attach": matches!(overlap, ScanOverlap::Attach),
            "scan_overlapped_title": matches!(overlap, ScanOverlap::Title),
            "scope": if result.reused_parades && matches!(overlap, ScanOverlap::Attach) {
                "prepared-parades"
            } else if result.reused_parades { "known-parades" }
            else if result.diagnostics.timings.parade_search.as_ref().is_some_and(|s| s.is_incremental()) {
                "effect-regions"
            } else { "full" },
            "complete_index": result.parade_cache.complete_index(),
            "visible_roots": result.visible_roots,
            "timings": result.diagnostics.timings,
            "popup_vt": format!("0x{:X}", result.popup_vt),
            "field_offset": POPUP_FIELD_OFFSET,
        });
        let records = verified_records(result.records, result.popup_vt, self)?;
        diagnostics["batch_ms"] = json!(self.batch_ms());
        self.meta = ScanMeta { identity, diagnostics };
        if !result.reused_parades || result.effect_index.is_some() {
            self.effect_index = result.effect_index.map(Arc::new);
        }
        self.verified_rows = result.parade_cache.complete_index().then_some(result.parameter_rows);
        self.parade_cache = Some(Arc::new(result.parade_cache));
        Ok(KnownScan {
            records,
            conflicting_pointers: result.conflicting_pointers,
        })
    }

    fn check_target(&self, target: &Target) -> Result<()> {
        if target != &self.target {
            return Err(SessionError::Message("popup scan 目标与 agent backend 不一致".into()));
        }
        Ok(())
    }
}

fn prefetch<T, E: std::fmt::Display>(result: std::result::Result<T, E>) -> Option<T> {
    result.inspect_err(|error| eprintln!("popup prefetch unavailable: {error}")).ok()
}

fn joined(worker: JoinHandle<Option<ScanResult>>) -> Option<ScanResult> {
    prefetch(worker.join().map_err(|_| "scan worker panicked")).flatten()
}

impl PopupBackend for AgentPopupBackend {
    fn effect_index(&self) -> Option<Arc<EffectIndex>> {
        self.effect_index.clone()
    }

    fn take_verified_rows(&mut self) -> Option<Vec<aelocalizer_popup_scan::ParameterRow>> {
        self.verified_rows.take()
    }

    fn prepare_index(&mut self, index: MenuIndex) {
        if self.early_scan.is_some() || self.parade_cache.is_some() { return; }
        let pid = self.target.pid;
        let root = self.data_root.clone();
        self.early_scan = thread::Builder::new()
            .name("popup-index-verification".into())
            .spawn(move || {
                if let Some(scan) = prefetch(scan_prepared(pid, &root, &index)).flatten() {
                    return Some(scan);
                }
                eprintln!("CEP menu index changed, rediscovering current effects");
                prefetch(scan_builtin(pid, &root))
            })
            .inspect_err(|error| eprintln!("popup verification thread: {error}")).ok();
    }

    fn prepare_scan(&mut self) {
        if self.early_scan.is_some() || self.parade_cache.is_some() {
            return;
        }
        let pid = self.target.pid;
        let root = self.data_root.clone();
        let index = self.effect_index.clone();
        self.early_scan = thread::Builder::new()
            .name("popup-read-only-scan".into())
            .spawn(move || match index {
                Some(index) => prefetch(scan_changes(pid, &root, Some(&index))),
                None => prefetch(scan_builtin(pid, &root)),
            })
            .inspect_err(|e| eprintln!("popup scan thread: {e}")).ok();
    }

    fn scan(&mut self, target: &Target) -> Result<Vec<BackendRecord>> {
        self.check_target(target)?;
        self.ping()?;
        if let Some(result) = self.early_scan.take().and_then(joined)
            && let Some(records) = prefetch(self.verify_scan(result, ScanOverlap::Attach))
        {
            return Ok(records.records);
        }
        let result = scan_changes(self.target.pid, &self.data_root, self.effect_index.as_deref())?;
        Ok(self.verify_scan(result, ScanOverlap::None)?.records)
    }

    fn prepare_restore(&mut self) {
        // With no matching project revision, include possible layer copies,
        // even when they are no longer visible in the current composition.
        let pid = self.target.pid;
        let root = self.data_root.clone();
        let index = self.effect_index.clone();
        self.restore_scan = thread::Builder::new()
            .name("popup-restore-scan".into())
            .spawn(move || scan_changes(pid, &root, index.as_deref()))
            .inspect_err(|e| eprintln!("popup restore scan will run synchronously: {e}")).ok();
    }

    fn discard_prepared_restore(&mut self) {
        if let Some(worker) = self.restore_scan.take() {
            match worker.join() {
                Ok(Ok(_)) => {}
                Ok(Err(error)) => eprintln!("unused popup restore scan: {error}"),
                Err(_) => eprintln!("unused popup restore scan panicked"),
            }
        }
    }

    fn rescan_owners(&mut self, target: &Target) -> Result<Option<KnownScan>> {
        self.check_target(target)?;
        self.ping()?;
        let result = match self.restore_scan.take() {
            Some(worker) => worker.join()
                .map_err(|_| SessionError::Message("菜单恢复扫描线程异常退出".into()))??,
            None => scan_changes(self.target.pid, &self.data_root, self.effect_index.as_deref())?,
        };
        if self.target.scan_identity(&result)? != self.meta.identity {
            return Err(SessionError::Message("完整扫描未能核对旧菜单归属".into()));
        }
        let stats = &result.diagnostics.timings.parade_search;
        if !stats.as_ref().is_some_and(|s| s.complete()) {
            eprintln!("popup owner scan incomplete: {stats:?}");
            return Err(SessionError::Message("菜单扫描未完整读取，已保留恢复记录".into()));
        }
        self.verify_scan(result, ScanOverlap::None).map(Some)
    }

    fn prepare_known_scan(&mut self, discovery: &DiscoveryState, visible_streams: &[u64]) {
        let Some(cache) = self.parade_cache.clone() else { return };
        let pid = self.target.pid;
        let data_root = self.data_root.clone();
        let discovery = discovery.clone();
        let discovery_identity = discovery.identity().cloned();
        let visible_streams = Arc::<[u64]>::from(visible_streams);
        let streams = Arc::clone(&visible_streams);
        let worker = thread::Builder::new()
            .name("popup-known-scan".into())
            .spawn(move || {
                prefetch(scan_cached(pid, &data_root, &cache, &discovery, &streams)).flatten()
            }).inspect_err(|e| eprintln!("popup scan thread: {e}"));
        if let Ok(worker) = worker {
            self.early_known_scan = Some(PreparedKnownScan { discovery_identity, visible_streams, worker });
        }
    }

    fn cancel_prepared_known_scan(&mut self) {
        self.early_known_scan = None;
    }

    fn invalidate_scan_cache(&mut self) {
        self.early_scan = None;
        self.cancel_prepared_known_scan();
        self.parade_cache = None;
        self.verified_rows = None;
    }

    fn has_complete_index(&self) -> bool {
        self.parade_cache.as_ref().is_some_and(|cache| cache.complete_index())
    }

    fn scan_known(
        &mut self,
        target: &Target,
        discovery: &DiscoveryState,
        visible_streams: &[u64],
    ) -> Result<Option<KnownScan>> {
        self.check_target(target)?;
        let prepared = self.early_known_scan.take();
        let Some(cache) = self.parade_cache.clone() else { return Ok(None) };
        self.ping()?;
        if let Some(prepared) = prepared
            && prepared.discovery_identity.as_ref() == discovery.identity()
            && prepared.visible_streams.as_ref() == visible_streams
            && let Some(result) = joined(prepared.worker)
            && let Some(records) = prefetch(self.verify_scan(result, ScanOverlap::Title))
        {
            return Ok(Some(records));
        }
        scan_cached(self.target.pid, &self.data_root, &cache, discovery, visible_streams)?
            .map(|result| self.verify_scan(result, ScanOverlap::None)).transpose()
    }

    fn read(&mut self, identity: &RecordIdentity) -> Result<Vec<u8>> {
        let value = self.call("aelocPopupRead", &Self::args(identity), RPC_TIMEOUT)?;
        Self::decode(identity, &value)
    }

    fn read_many(&mut self, identities: &[RecordIdentity]) -> Result<Vec<Vec<u8>>> {
        self.batch(identities.iter())
    }

    fn read_batch(&mut self, identities: &[&RecordIdentity]) -> Result<Vec<Vec<u8>>> {
        self.batch(identities.iter().copied())
    }

    fn probe_owners(&mut self, identities: &[&RecordIdentity]) -> Result<Vec<Result<Vec<u8>>>> {
        self.batch_results(identities.iter().copied())
    }

    fn write(&mut self, identity: &RecordIdentity, expected: &[u8], target: &[u8]) -> Result<()> {
        self.write_bytes(identity, Some(expected), target)
    }

    fn restore(
        &mut self,
        identity: &RecordIdentity,
        expected: Option<&[u8]>,
        original: &[u8],
        original_capacity: &[u8],
    ) -> Result<()> {
        self.write_bytes(identity, expected, original)?;
        if self.read(identity)? != original_capacity {
            return Err(SessionError::Message("agent 已写回原文但回读不一致".into()));
        }
        Ok(())
    }

    fn scan_meta(&self) -> ScanMeta {
        self.meta.clone()
    }

    fn kind(&self) -> &'static str {
        "rust-frida-agent"
    }
}

#[cfg(test)]
mod tests {
    use std::sync::Mutex;

    use super::*;

    struct FakeRpc {
        calls: Mutex<Vec<(String, Vec<Value>)>>,
        read_bytes: Vec<u8>,
        protocol: u64,
    }

    impl PopupRpc for FakeRpc {
        fn call(
            &self,
            method: &str,
            args: &[Value],
            _timeout: Duration,
        ) -> std::result::Result<Value, String> {
            self.calls
                .lock()
                .unwrap()
                .push((method.to_owned(), args.to_vec()));
            Ok(match method {
                "aelocPopupPing" => json!({
                    "ok": true,
                    "protocol": self.protocol,
                    "fieldOffset": POPUP_FIELD_OFFSET,
                }),
                "aelocPopupRead" => json!({"ok": true, "bytes": hex::encode(&self.read_bytes)}),
                "aelocPopupReadMany" => {
                    let count = args.first().and_then(Value::as_array).map_or(0, Vec::len);
                    json!({
                        "ok": true,
                        "results": (0..count)
                            .map(|_| json!({"ok": true, "bytes": hex::encode(&self.read_bytes)}))
                            .collect::<Vec<_>>(),
                    })
                }
                "aelocPopupWrite" => json!({"ok": true, "bytes": ""}),
                _ => json!({"ok": false, "error": "unknown"}),
            })
        }
    }

    fn identity(capacity: u64) -> RecordIdentity {
        RecordIdentity {
            effect_match_name: "Effect".into(),
            match_name: "Effect/Popup".into(),
            address: 0x2000,
            guid: "00112233445566778899aabbccddeeff".into(),
            parent: 0x100,
            pointer: 0x3000,
            offset: POPUP_FIELD_OFFSET,
            capacity,
            popup_vt: 0x9000,
        }
    }

    fn backend(rpc: Arc<FakeRpc>) -> AgentPopupBackend {
        let slot = rpc_slot();
        *slot.lock().unwrap() = Some(rpc);
        AgentPopupBackend::new(
            Target {
                pid: 4,
                creation_time: 5,
                image: "AfterFX.exe".into(),
            },
            ".",
            slot,
        )
    }

    #[test]
    fn write_uses_hex_arguments_and_requires_agent_ack() {
        let rpc = Arc::new(FakeRpc {
            calls: Mutex::new(Vec::new()),
            read_bytes: b"Red|Green\0".to_vec(),
            protocol: POPUP_AGENT_PROTOCOL,
        });
        let mut backend = backend(Arc::clone(&rpc));
        let id = identity(10);
        backend.write(&id, b"Red|Green", b"Red|Blu").unwrap();
        let calls = rpc.calls.lock().unwrap();
        let (method, args) = calls.last().unwrap();
        assert_eq!(method, "aelocPopupWrite");
        assert_eq!(args[0], json!("0x2000"));
        assert_eq!(args[3], json!("0x3000"));
        assert_eq!(args[7], json!(hex::encode(b"Red|Green")));
        assert_eq!(args[8], json!(hex::encode(b"Red|Blu")));
    }

    #[test]
    fn read_rejects_a_capacity_mismatch() {
        let rpc = Arc::new(FakeRpc {
            calls: Mutex::new(Vec::new()),
            read_bytes: b"short".to_vec(),
            protocol: POPUP_AGENT_PROTOCOL,
        });
        let mut backend = backend(rpc);
        let error = backend.read(&identity(10)).unwrap_err();
        assert!(error.to_string().contains("长度"));
    }

    #[test]
    fn missing_or_incompatible_extension_fails_closed() {
        let rpc = Arc::new(FakeRpc {
            calls: Mutex::new(Vec::new()),
            read_bytes: Vec::new(),
            protocol: POPUP_AGENT_PROTOCOL + 1,
        });
        let backend = backend(rpc);
        assert!(backend.ping().is_err());

        let empty = rpc_slot();
        let backend = AgentPopupBackend::new(
            Target {
                pid: 4,
                creation_time: 5,
                image: "AfterFX.exe".into(),
            },
            ".",
            empty,
        );
        assert!(backend.ping().is_err());
    }
}
