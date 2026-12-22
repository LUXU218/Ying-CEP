//! Shared scan verification and native popup I/O.

use std::{collections::HashSet, io, path::PathBuf};

use aelocalizer_popup_scan::{DiscoveryState, PopupRecord, ScanError, ScanResult, scan};
use aelocalizer_popup_write::{
    Error as WriteError, RecordIdentity, host::Process, ensure_capacity, read_capacity,
};
use thiserror::Error;

#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize)]
pub struct Target {
    pub pid: u32,
    pub creation_time: u64,
    pub image: String,
}

#[derive(Debug, Error)]
pub enum SessionError {
    #[error("popup owner changed: {0}")]
    OwnerChanged(String),
    #[error("{0}")]
    Message(String),
    #[error(transparent)]
    Write(#[from] WriteError),
    #[error(transparent)]
    Scan(#[from] ScanError),
    #[error(transparent)]
    Io(#[from] io::Error),
    #[error(transparent)]
    Hex(#[from] hex::FromHexError),
}

pub type Result<T> = std::result::Result<T, SessionError>;

#[derive(Clone, Debug)]
pub struct BackendRecord {
    pub identity: RecordIdentity,
    pub original: Vec<u8>,
    pub original_capacity: Vec<u8>,
}

impl Target {
    pub(crate) fn scan_identity(&self, result: &ScanResult) -> Result<String> {
        if result.pid != self.pid || result.creation_time != self.creation_time
            || !result.image.eq_ignore_ascii_case(&self.image) {
            return Err(SessionError::Message("popup scan 的 AE 身份与 session 不一致".into()));
        }
        Ok(format!("{}|{}|{}|{}", result.ae_version, result.flt_sha256,
            result.tdb_sha256, result.diagnostics.encoding))
    }
}

// Move names and GUIDs out of the scan. Both backends recheck the original
// bytes and terminator against the same live capacity before adopting rows.
pub(crate) fn verified_records(
    rows: Vec<PopupRecord>, vt: u64, backend: &mut dyn PopupBackend,
) -> Result<Vec<BackendRecord>> {
    let (ids, raw): (Vec<_>, Vec<_>) = rows.into_iter().map(|mut row| {
        let raw = std::mem::take(&mut row.raw);
        (RecordIdentity::from_record(row, vt), raw)
    }).unzip();
    let snapshots = backend.read_many(&ids)?;
    if snapshots.len() != ids.len() { return Err(SessionError::Message("popup 批量回读数量不符".into())) }
    ids.into_iter().zip(raw).zip(snapshots).map(|((identity, raw), original_capacity)| {
        let original = hex::decode(raw)?;
        if original_capacity.len() as u64 != identity.capacity || !crate::contains_raw(&original_capacity, &original) {
            return Err(SessionError::Message(format!(
                "{}@0x{:X} 的 capacity 快照与扫描结果不一致", identity.match_name, identity.address
            )));
        }
        Ok(BackendRecord { identity, original, original_capacity })
    }).collect()
}

/// A fresh snapshot of the rows reachable from validated, previously seen parades.
pub struct KnownScan {
    pub records: Vec<BackendRecord>,
    pub conflicting_pointers: HashSet<u64>,
}

/// Read-only scan provenance used by baseline keys and diagnostics.
#[derive(Clone, Debug, Default)]
pub struct ScanMeta {
    pub identity: String,
    pub diagnostics: serde_json::Value,
}

/// Byte-level operations used by `PopupSession`.
///
/// `expected` is the exact string currently believed to be in memory. The
/// backend validates it immediately before writing so a stale scan cannot
/// overwrite an unrelated definition.
pub trait PopupBackend: Send {
    fn take_verified_rows(&mut self) -> Option<Vec<aelocalizer_popup_scan::ParameterRow>> { None }

    fn effect_index(&self) -> Option<std::sync::Arc<aelocalizer_popup_scan::EffectIndex>> { None }

    fn prepare_index(&mut self, _index: aelocalizer_popup_scan::MenuIndex) {}
    fn prepare_scan(&mut self) {}

    fn prepare_restore(&mut self) {}
    fn discard_prepared_restore(&mut self) {}

    fn prepare_known_scan(&mut self, _discovery: &DiscoveryState, _visible_streams: &[u64]) {}

    fn cancel_prepared_known_scan(&mut self) {}

    fn invalidate_scan_cache(&mut self) {}
    fn has_complete_index(&self) -> bool { false }

    fn scan_known(
        &mut self,
        _target: &Target,
        _discovery: &DiscoveryState,
        _visible_streams: &[u64],
    ) -> Result<Option<KnownScan>> {
        Ok(None)
    }

    fn scan(&mut self, target: &Target) -> Result<Vec<BackendRecord>>;

    /// Live backends can discover copies created between the last refresh and OFF.
    /// A backend without a complete snapshot cannot retire any owner.
    fn rescan_owners(&mut self, _target: &Target) -> Result<Option<KnownScan>> {
        Ok(None)
    }

    fn read(&mut self, identity: &RecordIdentity) -> Result<Vec<u8>>;

    /// Read several capacity snapshots in one backend round trip. The default
    /// preserves per-record semantics; the Frida agent batches a single RPC.
    fn read_many(&mut self, identities: &[RecordIdentity]) -> Result<Vec<Vec<u8>>> {
        identities.iter().map(|id| self.read(id)).collect()
    }

    fn read_batch(&mut self, identities: &[&RecordIdentity]) -> Result<Vec<Vec<u8>>> {
        let ids: Vec<_> = identities.iter().copied().cloned().collect();
        self.read_many(&ids)
    }

    /// A project switch can invalidate many owners together. Keep each
    /// owner result distinct from both transport failures and other rows.
    fn probe_owners(&mut self, identities: &[&RecordIdentity]) -> Result<Vec<Result<Vec<u8>>>> {
        Ok(identities.iter().map(|id| self.read(id)).collect())
    }

    fn write(&mut self, identity: &RecordIdentity, expected: &[u8], target: &[u8]) -> Result<()>;
    fn restore(
        &mut self,
        identity: &RecordIdentity,
        expected: Option<&[u8]>,
        original: &[u8],
        original_capacity: &[u8],
    ) -> Result<()>;

    /// Provenance of the last scan. Defaults to unknown for scripted backends.
    fn scan_meta(&self) -> ScanMeta {
        ScanMeta::default()
    }

    fn kind(&self) -> &'static str {
        "rust-native"
    }
}

pub struct NativeBackend {
    target: Target,
    data_root: PathBuf,
    meta: ScanMeta,
}

impl NativeBackend {
    pub fn new(target: Target, data_root: impl Into<PathBuf>) -> Self {
        Self {
            target,
            data_root: data_root.into(),
            meta: ScanMeta::default(),
        }
    }

    fn process(&self, write: bool) -> Result<Process> {
        let pid = self.target.pid;
        let process = if write { Process::attach_ae_write(pid)? } else { Process::attach_ae_read(pid)? };
        if process.pid() != pid || process.creation_time() != self.target.creation_time
            || !process.image().to_string_lossy().eq_ignore_ascii_case(&self.target.image) {
            return Err(SessionError::Message("AE 进程身份与 popup session 不一致".into()));
        }
        Ok(process)
    }

    fn replace(&self, id: &RecordIdentity, expected: Option<&[u8]>, text: &[u8]) -> Result<Vec<u8>> {
        ensure_capacity(text, id.capacity)?;
        let expected = expected.ok_or_else(|| SessionError::Message("写入缺少预期字节".into()))?;
        let process = self.process(true)?;
        let mut payload = Vec::with_capacity(text.len() + 1);
        payload.extend_from_slice(text);
        payload.push(0);
        read_capacity(&process, id, Some(expected))?;
        process.write_exact(id.pointer, &payload)?;
        Ok(read_capacity(&process, id, Some(text))?)
    }

    fn batch<'a>(&self, ids: impl Iterator<Item = &'a RecordIdentity>) -> Result<Vec<Vec<u8>>> {
        let process = self.process(false)?;
        ids.map(|id| Ok(read_capacity(&process, id, None)?)).collect()
    }
}

impl PopupBackend for NativeBackend {
    fn rescan_owners(&mut self, target: &Target) -> Result<Option<KnownScan>> {
        if target != &self.target { return Err(SessionError::Message("下拉扫描目标已变化".into())) }
        let result = scan(target.pid, &self.data_root)?;
        if !result.diagnostics.timings.parade_search.as_ref().is_some_and(|s| s.complete())
            || target.scan_identity(&result)? != self.meta.identity {
            return Err(SessionError::Message("无法核对最新菜单归属".into()));
        }
        Ok(Some(KnownScan {
            records: verified_records(result.records, result.popup_vt, self)?,
            conflicting_pointers: result.conflicting_pointers,
        }))
    }

    fn scan(&mut self, target: &Target) -> Result<Vec<BackendRecord>> {
        if target != &self.target {
            return Err(SessionError::Message("popup scan 目标与 native backend 不一致".into()));
        }
        let result = scan(target.pid, &self.data_root)?;
        self.meta = ScanMeta {
            identity: target.scan_identity(&result)?,
            diagnostics: serde_json::to_value(&result.diagnostics).map_err(io::Error::other)?,
        };
        verified_records(result.records, result.popup_vt, self)
    }

    fn read(&mut self, identity: &RecordIdentity) -> Result<Vec<u8>> {
        Ok(read_capacity(&self.process(false)?, identity, None)?)
    }

    fn read_many(&mut self, identities: &[RecordIdentity]) -> Result<Vec<Vec<u8>>> {
        self.batch(identities.iter())
    }

    fn read_batch(&mut self, identities: &[&RecordIdentity]) -> Result<Vec<Vec<u8>>> {
        self.batch(identities.iter().copied())
    }

    fn write(&mut self, id: &RecordIdentity, expected: &[u8], target: &[u8]) -> Result<()> {
        self.replace(id, Some(expected), target).map(drop)
    }

    fn restore(
        &mut self, id: &RecordIdentity, expected: Option<&[u8]>, original: &[u8], original_capacity: &[u8],
    ) -> Result<()> {
        if self.replace(id, expected, original)? != original_capacity {
            return Err(SessionError::Message("原始字符串已写回，但 capacity 缓冲区与基线不一致".into()));
        }
        Ok(())
    }

    fn scan_meta(&self) -> ScanMeta {
        self.meta.clone()
    }
}
