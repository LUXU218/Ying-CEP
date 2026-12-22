//! Popup dictionary and checked single-record write/restore.

#![cfg(windows)]

use std::{
    borrow::Cow,
    collections::HashMap,
    fs,
    path::{Path, PathBuf},
    time::{SystemTime, UNIX_EPOCH},
};

use aelocalizer_popup_scan::{
    PopupRecord, ScanResult, scan, POPUP_FIELD_OFFSET, POPUP_RECORD_MAX_BYTES as MAX_CAPACITY,
};
use encoding_rs::GBK;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use thiserror::Error;

pub mod host;

use host::{Process, Region, WriteAttempt, WriteResult};

pub const STATE_SCHEMA: &str = "aeloc-e37b-popup-write-state/1";
const PLAN_SCHEMA: &str = "aeloc-e37b-translation-plan/1";
const SUPPORTED_ACP: u32 = 936;

#[derive(Debug, Error)]
pub enum Error {
    #[error("{0}")]
    Message(String),
    #[error(transparent)]
    Scan(#[from] aelocalizer_popup_scan::ScanError),
    #[error(transparent)]
    Io(#[from] std::io::Error),
    #[error(transparent)]
    Json(#[from] serde_json::Error),
    #[error(transparent)]
    Hex(#[from] hex::FromHexError),
}

pub type Result<T> = std::result::Result<T, Error>;

/// The fault harness and the native writer use the same write and restore transitions.
pub trait MemoryBackend {
    fn read(&self, address: u64, size: usize) -> Result<Vec<u8>>;
    fn read_into(&self, address: u64, out: &mut [u8]) -> Result<()> {
        let bytes = self.read(address, out.len())?;
        if bytes.len() != out.len() { return Err(Error::Message("读取结构字段越界".into())) }
        out.copy_from_slice(&bytes);
        Ok(())
    }
    fn region_at(&self, address: u64) -> Option<Region>;
    fn write(&self, address: u64, data: &[u8]) -> WriteAttempt;
}

impl MemoryBackend for Process {
    fn read(&self, address: u64, size: usize) -> Result<Vec<u8>> {
        Process::read(self, address, size).map_err(Error::Io)
    }

    fn read_into(&self, address: u64, out: &mut [u8]) -> Result<()> {
        Process::read_into(self, address, out).map_err(Error::Io)
    }

    fn region_at(&self, address: u64) -> Option<Region> {
        Process::region_at(self, address)
    }

    fn write(&self, address: u64, data: &[u8]) -> WriteAttempt {
        self.write_attempt(address, data)
    }
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CheckReport {
    pub action: &'static str,
    pub pid: u32,
    pub creation_time: u64,
    pub image: String,
    pub ae_version: String,
    pub flt_sha256: String,
    pub tdb_sha256: String,
    pub effect_match_name: String,
    pub match_name: String,
    pub address: u64,
    pub guid: String,
    pub parent: u64,
    pub pointer: u64,
    pub offset: u64,
    pub capacity: u64,
    pub original_raw: String,
    pub original_text: String,
    pub target_raw: String,
    pub target_text: String,
    pub target_fits: bool,
    pub current_raw: String,
    pub current_capacity_sha256: String,
    pub mapping_sha256: String,
    pub plan_sha256: Option<String>,
    pub plan_match: bool,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OnReport {
    pub action: &'static str,
    pub state: WriteState,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OffReport {
    pub action: &'static str,
    pub state: WriteState,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CycleReport {
    pub action: &'static str,
    pub cycles: u32,
    pub state: WriteState,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TranslationPlan {
    pub schema: String,
    pub acp: u32,
    pub mapping_sha256: String,
    pub scoped_sha256: Option<String>,
    pub effect_match_name: String,
    pub match_name: String,
    pub original: String,
    pub capacity: u64,
    pub parts: Vec<String>,
    pub target_text: String,
    pub target_hex: String,
}

pub struct Mapping {
    values: HashMap<String, String>,
    pub base_sha256: String,
    pub scoped_sha256: Option<String>,
    pub base_path: PathBuf,
    pub scoped_path: Option<PathBuf>,
}

impl Mapping {
    pub fn load(dict_dir: &Path) -> Result<Self> {
        let base_path = dict_dir.join("extra_overrides.json");
        let base_bytes = fs::read(&base_path)?;
        let base_sha256 = sha256_hex(&base_bytes);
        let base: serde_json::Map<String, serde_json::Value> = serde_json::from_slice(&base_bytes)?;
        let embedded = base.get("\x1fscoped_popup_in_payload").and_then(|v| v.as_bool()) == Some(true);
        let mut values = HashMap::with_capacity(base.len());
        let mut insert = |key: String, value: serde_json::Value, scoped: bool| {
            let serde_json::Value::String(text) = value else { return };
            if key.is_empty() || text.is_empty() { return }
            let mut parts = key.split('\x1f');
            let first = parts.next().unwrap();
            let count = 1 + parts.clone().count();
            let valid = match count {
                1 => !scoped,
                3 | 4 => (count == 3 || (!scoped && first == "param"))
                    && !first.is_empty() && parts.all(|p| !p.is_empty()) && scoped_value_is_valid(&text),
                _ => false,
            };
            if valid { values.insert(key, text); }
        };
        for (key, value) in base { insert(key, value, false) }
        let path = dict_dir.join("scoped_popup.json");
        let scoped_path = path.try_exists()?.then_some(path);
        let mut scoped_sha256 = None;
        if !embedded && let Some(path) = &scoped_path {
            let bytes = fs::read(path)?;
            scoped_sha256 = Some(sha256_hex(&bytes));
            let scoped: serde_json::Map<String, serde_json::Value> = serde_json::from_slice(&bytes)?;
            for (key, value) in scoped.into_iter().take(3000) { insert(key, value, true) }
        }
        Ok(Self { values, base_sha256, scoped_sha256, base_path, scoped_path })
    }

    pub fn translate(&self, original: &[u8], effect: &str, parameter: &str) -> Result<Translation> {
        self.translate_with_encoding(original, effect, parameter, "mbcs")
    }

    pub fn translate_with_encoding(
        &self,
        original: &[u8],
        effect: &str,
        parameter: &str,
        encoding: &str,
    ) -> Result<Translation> {
        let mut parts = Vec::new();
        let text = self.render(original, effect, parameter, encoding, Some(&mut parts))?;
        let bytes = encode(text.as_str().into(), encoding)?;
        Ok(Translation { bytes, text, parts })
    }

    /// Session writes need only the encoded definition, without per-option strings.
    pub fn translate_bytes(
        &self, original: &[u8], effect: &str, parameter: &str, encoding: &str,
    ) -> Result<Vec<u8>> {
        let text = self.render(original, effect, parameter, encoding, None)?;
        encode(Cow::Owned(text), encoding)
    }

    fn render(
        &self, original: &[u8], effect: &str, parameter: &str, encoding: &str,
        mut parts: Option<&mut Vec<String>>,
    ) -> Result<String> {
        let decoded = match encoding {
            "utf8" | "utf-8" => Cow::Borrowed(std::str::from_utf8(original)
                .map_err(|_| Error::Message("原始 definition 不是有效 UTF-8".into()))?),
            "mbcs" | "gbk" => {
                let acp = host::system_acp();
                if acp != SUPPORTED_ACP {
                    return Err(Error::Message(format!("系统 ACP 不是 936，无法复刻 Python mbcs: {acp}")));
                }
                GBK.decode_without_bom_handling_and_without_replacement(original)
                    .ok_or_else(|| Error::Message("原始 definition 不是有效 GBK/MBCS".into()))?
            }
            _ => return Err(Error::Message(format!("未核验下拉词典编码: {encoding}"))),
        };
        let mut scoped = if effect.is_empty() || parameter.is_empty() { String::new() }
            else { format!("{effect}\x1f{parameter}\x1f") };
        let prefix = scoped.len();
        let mut text = String::with_capacity(decoded.len());
        for (i, part) in decoded.split('|').enumerate() {
            let key = part.trim();
            let local = if prefix > 0 && !part.is_empty() {
                scoped.truncate(prefix);
                scoped.push_str(key);
                self.values.get(&scoped)
            } else { None };
            let value = local.or_else(|| {
                if part.chars().any(|ch| ('\u{3400}'..='\u{9fff}').contains(&ch)) { None }
                else { self.values.get(key) }
            }).map_or(part, String::as_str);
            if value.contains(['|', '\0']) {
                return Err(Error::Message("译文含有选项分隔符或 NUL".into()));
            }
            if i != 0 { text.push('|') }
            text.push_str(value);
            if let Some(parts) = &mut parts { parts.push(value.to_owned()) }
        }
        Ok(text)
    }
}

fn encode(text: Cow<'_, str>, encoding: &str) -> Result<Vec<u8>> {
    if matches!(encoding, "utf8" | "utf-8") { return Ok(text.into_owned().into_bytes()) }
    let (bytes, _, errors) = GBK.encode(&text);
    if errors { return Err(Error::Message("译文无法按 GBK/MBCS 编码".into())) }
    Ok(bytes.into_owned())
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Translation {
    pub text: String,
    pub bytes: Vec<u8>,
    pub parts: Vec<String>,
}

fn scoped_value_is_valid(value: &str) -> bool {
    value.chars().count() <= 120
        && !value
            .chars()
            .any(|ch| matches!(ch, '|' | '\n' | '\r' | '\0' | '\x1f'))
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RecordIdentity {
    pub effect_match_name: String,
    pub match_name: String,
    pub address: u64,
    pub guid: String,
    pub parent: u64,
    pub pointer: u64,
    pub offset: u64,
    pub capacity: u64,
    pub popup_vt: u64,
}

impl RecordIdentity {
    pub fn from_record(record: PopupRecord, popup_vt: u64) -> Self {
        Self {
            effect_match_name: record.effect_match_name, match_name: record.match_name,
            address: record.address, guid: record.guid, parent: record.parent, pointer: record.pointer,
            offset: record.offset, capacity: record.capacity, popup_vt,
        }
    }
}

fn select_target(result: &mut ScanResult, options: &CommonOptions) -> Result<PopupRecord> {
    let address = options.address;
    let effect = &options.effect;
    let parameter = &options.parameter;
    let matching = result.records.iter().enumerate().filter(|(_, record)| {
        record.effect_match_name == *effect && record.match_name == *parameter
    });
    let Some((index, record)) = matching.clone().find(|(_, r)| r.address == address) else {
        let candidates = matching.map(|(_, r)| format!("0x{:X}", r.address)).collect::<Vec<_>>().join(", ");
        return Err(Error::Message(format!(
            "地址 0x{address:X} 不是 {effect}/{parameter} 的 popup 记录；候选: [{candidates}]"
        )));
    };
    if record.raw != record.original {
        return Err(Error::Message(format!("记录原文已变化: raw={} original={}", record.raw, record.original)));
    }
    if let Some(expected) = &options.expect_text && record.text != *expected {
        return Err(Error::Message(format!("记录原文 {:?} 不是预期 {expected:?}", record.text)));
    }
    if !record.text.contains('|') {
        return Err(Error::Message("记录不是 | 分隔的 popup 定义".into()));
    }
    // read_verified checks the field, owner, capacity and bytes on the actual process handle.
    Ok(result.records.swap_remove(index))
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Snapshot {
    pub raw: String,
    pub capacity: u64,
    pub capacity_bytes: String,
    pub capacity_sha256: String,
    pub region_base: u64,
    pub region_size: usize,
    pub region_protect: u32,
}

pub fn validate_live_identity<B: MemoryBackend>(
    backend: &B,
    identity: &RecordIdentity,
    require_raw: Option<&[u8]>,
) -> Result<Snapshot> {
    let (bytes, region) = read_verified(backend, identity, require_raw)?;
    Ok(snapshot(&bytes, region, require_raw))
}

fn snapshot(bytes: &[u8], region: Region, raw: Option<&[u8]>) -> Snapshot {
    Snapshot {
        raw: raw.map(hex::encode).unwrap_or_default(),
        capacity: bytes.len() as u64,
        capacity_bytes: hex::encode(bytes),
        capacity_sha256: sha256_hex(bytes),
        region_base: region.base,
        region_size: region.size,
        region_protect: region.protect,
    }
}

pub fn read_capacity<B: MemoryBackend>(
    backend: &B, identity: &RecordIdentity, expected: Option<&[u8]>,
) -> Result<Vec<u8>> {
    Ok(read_verified(backend, identity, expected)?.0)
}

fn read_verified<B: MemoryBackend>(
    backend: &B, id: &RecordIdentity, expected: Option<&[u8]>,
) -> Result<(Vec<u8>, Region)> {
    if id.offset != POPUP_FIELD_OFFSET || id.address == 0 || id.address % 8 != 0 {
        return Err(Error::Message("记录未对齐或字段偏移不是 +0x70".into()));
    }
    if id.parent == 0 || id.popup_vt == 0 || !(1..=MAX_CAPACITY as u64).contains(&id.capacity) {
        return Err(Error::Message("记录归属或 capacity 异常".into()));
    }
    let mut head = [0; POPUP_FIELD_OFFSET as usize + 8];
    backend.read_into(id.address, &mut head)?;
    let mut guid = [0; 16];
    hex::decode_to_slice(&id.guid, &mut guid)?;
    if head[..8] != id.popup_vt.to_le_bytes() { return Err(Error::Message("vtable 不匹配".into())) }
    if head[8..24] != guid { return Err(Error::Message("GUID 不匹配".into())) }
    if head[32..40] != id.parent.to_le_bytes() { return Err(Error::Message("parent 不匹配".into())) }
    if head[POPUP_FIELD_OFFSET as usize..] != id.pointer.to_le_bytes() {
        return Err(Error::Message("+0x70 pointer 不匹配".into()));
    }
    let region = backend.region_at(id.pointer)
        .ok_or_else(|| Error::Message("definition 指针未映射".into()))?;
    let capacity = id.capacity as usize;
    check_region(&region, id.pointer, capacity)?;
    let bytes = backend.read(id.pointer, capacity)?;
    if bytes.len() != capacity { return Err(Error::Message("definition 回读长度不匹配".into())) }
    if let Some(raw) = expected {
        if raw.len() >= capacity { return Err(Error::Message("预期字符串加 NUL 超过 capacity".into())) }
        if !bytes.starts_with(raw) {
            return Err(Error::Message(format!("当前 definition 不是预期字节: expected={} actual={}",
                hex::encode(raw), hex::encode(&bytes[..raw.len()]))));
        }
        if bytes[raw.len()] != 0 { return Err(Error::Message("definition 缺少结尾 NUL".into())) }
    }
    Ok((bytes, region))
}

fn check_region(region: &Region, pointer: u64, capacity: usize) -> Result<()> {
    if !region.is_popup_storage() {
        return Err(Error::Message("definition 不在已提交的私有 PAGE_READWRITE 页".into()));
    }
    let end = region.end().min(host::MAX_USER_ADDRESS);
    if pointer == 0 || pointer < region.base || pointer.saturating_add(capacity as u64) > end {
        return Err(Error::Message("definition 跨页或地址越界，拒绝写入".into()));
    }
    Ok(())
}

fn read_plan(path: &Path) -> Result<(TranslationPlan, String)> {
    let bytes = fs::read(path)?;
    let plan: TranslationPlan = serde_json::from_slice(&bytes)?;
    if plan.schema != PLAN_SCHEMA {
        return Err(Error::Message(format!("plan schema 不匹配: {}", plan.schema)));
    }
    Ok((plan, sha256_hex(&bytes)))
}

fn verify_plan(
    plan: &TranslationPlan, mapping: &Mapping, translation: &Translation, id: &RecordIdentity, original: &str,
) -> Result<()> {
    let acp = host::system_acp();
    if plan.acp != SUPPORTED_ACP || acp != SUPPORTED_ACP {
        return Err(Error::Message(format!("plan/system ACP 不匹配: plan={} system={acp}", plan.acp)));
    }
    if !plan.mapping_sha256.eq_ignore_ascii_case(&mapping.base_sha256)
        || plan.scoped_sha256 != mapping.scoped_sha256 {
        return Err(Error::Message("plan 的词典 SHA-256 与当前文件不匹配".into()));
    }
    if plan.effect_match_name != id.effect_match_name || plan.match_name != id.match_name
        || !plan.original.eq_ignore_ascii_case(original) || plan.capacity != id.capacity {
        return Err(Error::Message("plan 的效果、参数、原文或容量与目标不一致".into()));
    }
    if plan.parts != translation.parts || plan.target_text != translation.text
        || !plan.target_hex.eq_ignore_ascii_case(&hex::encode(&translation.bytes)) {
        return Err(Error::Message("plan 的译文与 Rust 词典结果不匹配".into()));
    }
    Ok(())
}

pub fn ensure_capacity(target: &[u8], capacity: u64) -> Result<()> {
    if target.is_empty() || target.contains(&0) {
        return Err(Error::Message("译文为空或含有 NUL".into()));
    }
    if target.len() as u64 >= capacity || capacity > MAX_CAPACITY as u64 {
        return Err(Error::Message(format!(
            "译文 {} 字节 + NUL 超过 capacity {}；拒绝截断或扩容",
            target.len(),
            capacity
        )));
    }
    Ok(())
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HistoryEntry {
    pub action: String,
    pub result: String,
    pub unix_ms: u64,
    pub detail: String,
    pub current_raw: String,
    pub capacity_sha256: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WriteState {
    pub schema: String,
    pub pid: u32,
    pub creation_time: u64,
    pub image: String,
    pub ae_version: String,
    pub flt_sha256: String,
    pub tdb_sha256: String,
    pub identity: RecordIdentity,
    pub original_raw: String,
    pub original_text: String,
    pub original_capacity: String,
    pub original_capacity_sha256: String,
    pub target_raw: String,
    pub target_text: String,
    pub target_sha256: String,
    pub mapping_sha256: String,
    pub scoped_sha256: Option<String>,
    pub plan_sha256: Option<String>,
    pub phase: String,
    pub cycles_completed: u32,
    pub last_capacity_sha256: String,
    pub created_unix_ms: u64,
    pub updated_unix_ms: u64,
    pub history: Vec<HistoryEntry>,
}

impl WriteState {
    pub fn load(path: &Path) -> Result<Self> {
        let bytes = fs::read(path)?;
        let state: Self = serde_json::from_slice(&bytes)?;
        if state.schema != STATE_SCHEMA {
            return Err(Error::Message(format!(
                "state schema 不匹配: {}",
                state.schema
            )));
        }
        Ok(state)
    }

    pub fn save(&mut self, path: &Path) -> Result<()> {
        self.updated_unix_ms = now_ms();
        let text = serde_json::to_vec_pretty(&self)?;
        let tmp = path.with_extension(format!("tmp-{}", std::process::id()));
        fs::write(&tmp, &text)?;
        fs::rename(&tmp, path)?;
        Ok(())
    }
}

#[derive(Clone, Debug)]
pub struct CommonOptions {
    pub pid: u32,
    pub data_root: PathBuf,
    pub dict_dir: PathBuf,
    pub address: u64,
    pub effect: String,
    pub parameter: String,
    pub expect_text: Option<String>,
    pub plan: Option<PathBuf>,
    pub state_path: PathBuf,
    pub out: Option<PathBuf>,
}

// Check and first write share the same scan, plan and live snapshot.
fn prepare(options: &CommonOptions, writable: bool) -> Result<(Process, WriteState, Vec<u8>)> {
    let mapping = Mapping::load(&options.dict_dir)?;
    let (plan, plan_sha256) = options.plan.as_deref().map(read_plan).transpose()?.unzip();
    let mut result = scan(options.pid, &options.data_root)?;
    let mut record = select_target(&mut result, options)?;
    let original_raw = std::mem::take(&mut record.original);
    let original_text = std::mem::take(&mut record.text);
    let identity = RecordIdentity::from_record(record, result.popup_vt);
    let original = hex::decode(&original_raw)?;
    let translation = mapping.translate(&original, &identity.effect_match_name, &identity.match_name)?;
    if let Some(plan) = &plan { verify_plan(plan, &mapping, &translation, &identity, &original_raw)? }
    ensure_capacity(&translation.bytes, identity.capacity)?;
    let process = if writable { Process::attach_ae_write(options.pid)? } else { Process::attach_ae_read(options.pid)? };
    check_process(&process, result.pid, result.creation_time, &result.image)?;
    let snapshot = validate_live_identity(&process, &identity, Some(&original))?;
    let now = now_ms();
    let state = WriteState {
        schema: STATE_SCHEMA.into(),
        pid: result.pid,
        creation_time: result.creation_time,
        image: result.image,
        ae_version: result.ae_version,
        flt_sha256: result.flt_sha256,
        tdb_sha256: result.tdb_sha256,
        identity,
        original_raw,
        original_text,
        original_capacity: snapshot.capacity_bytes,
        original_capacity_sha256: snapshot.capacity_sha256.clone(),
        target_raw: hex::encode(&translation.bytes),
        target_text: translation.text,
        target_sha256: sha256_hex(&translation.bytes),
        mapping_sha256: mapping.base_sha256,
        scoped_sha256: mapping.scoped_sha256,
        plan_sha256,
        phase: "armed".into(),
        cycles_completed: 0,
        last_capacity_sha256: snapshot.capacity_sha256,
        created_unix_ms: now,
        updated_unix_ms: now,
        history: Vec::new(),
    };
    Ok((process, state, translation.bytes))
}

pub fn run_check(options: &CommonOptions) -> Result<CheckReport> {
    let (_, state, _) = prepare(options, false)?;
    let id = state.identity;
    Ok(CheckReport {
        action: "check", pid: state.pid, creation_time: state.creation_time, image: state.image,
        ae_version: state.ae_version, flt_sha256: state.flt_sha256, tdb_sha256: state.tdb_sha256,
        effect_match_name: id.effect_match_name, match_name: id.match_name,
        address: id.address, guid: id.guid, parent: id.parent, pointer: id.pointer,
        offset: id.offset, capacity: id.capacity,
        current_raw: state.original_raw.clone(), current_capacity_sha256: state.original_capacity_sha256,
        original_raw: state.original_raw, original_text: state.original_text,
        target_raw: state.target_raw, target_text: state.target_text, target_fits: true,
        mapping_sha256: state.mapping_sha256, plan_match: state.plan_sha256.is_some(),
        plan_sha256: state.plan_sha256,
    })
}

fn resume(options: &CommonOptions) -> Result<(Process, WriteState, Vec<u8>)> {
    let state = WriteState::load(&options.state_path)?;
    if !matches!(state.phase.as_str(), "off" | "failed-restored") {
        return Err(Error::Message(format!("state phase={} 不安全，拒绝再次写入", state.phase)));
    }
    let id = &state.identity;
    if id.address != options.address || id.effect_match_name != options.effect || id.match_name != options.parameter
        || options.expect_text.as_ref().is_some_and(|value| value != &state.original_text) {
        return Err(Error::Message("state 与指定的目标不一致".into()));
    }
    let mapping = Mapping::load(&options.dict_dir)?;
    if !state.mapping_sha256.eq_ignore_ascii_case(&mapping.base_sha256) || state.scoped_sha256 != mapping.scoped_sha256 {
        return Err(Error::Message("词典已变化，拒绝沿用旧 state 写入".into()));
    }
    let (plan, hash) = options.plan.as_deref().map(read_plan).transpose()?.unzip();
    if state.plan_sha256.is_some() && state.plan_sha256 != hash {
        return Err(Error::Message("plan 文件已变化，拒绝沿用旧 state 写入".into()));
    }
    let original = hex::decode(&state.original_raw)?;
    let translation = mapping.translate(&original, &id.effect_match_name, &id.match_name)?;
    if let Some(plan) = &plan {
        verify_plan(plan, &mapping, &translation, id, &state.original_raw)?;
    }
    if translation.bytes != hex::decode(&state.target_raw)? {
        return Err(Error::Message("按当前词典重算的译文与 state 不一致".into()));
    }
    let process = Process::attach_ae_write(options.pid)?;
    check_process(&process, state.pid, state.creation_time, &state.image)?;
    let snapshot = validate_live_identity(&process, id, Some(&original))?;
    if snapshot.capacity_bytes != state.original_capacity {
        return Err(Error::Message("当前完整缓冲区与 state 原始快照不一致，拒绝覆盖".into()));
    }
    Ok((process, state, translation.bytes))
}

pub fn run_on(options: &CommonOptions) -> Result<OnReport> {
    let reuse = options.state_path.try_exists()?;
    let (process, mut state, target) = if reuse { resume(options)? } else { prepare(options, true)? };
    let detail = if reuse { "复用已验证 state" } else { "首次保存完整原始缓冲区" };
    let mut armed = HistoryEntry::new("on", "armed", detail, None);
    armed.current_raw = state.original_raw.clone();
    armed.capacity_sha256 = state.original_capacity_sha256.clone();
    state.record(armed);
    state.phase = "armed".into();
    state.save(&options.state_path)?;
    apply_target_with_backend(&process, &options.state_path, &mut state, &target)?;
    Ok(OnReport { action: "on", state })
}

pub fn run_off(options: &CommonOptions) -> Result<OffReport> {
    let mut state = WriteState::load(&options.state_path)?;
    let process = Process::attach_ae_write(options.pid)?;
    check_process(&process, state.pid, state.creation_time, &state.image)?;
    restore_with_backend(&process, &options.state_path, &mut state)?;
    Ok(OffReport { action: "off", state })
}

pub fn run_cycles(options: &CommonOptions, cycles: u32) -> Result<CycleReport> {
    if cycles == 0 || cycles > 10 {
        return Err(Error::Message("cycles 必须在 1..=10".into()));
    }
    for _ in 1..cycles {
        run_on(options)?;
        run_off(options)?;
    }
    run_on(options)?;
    Ok(CycleReport { action: "cycle", cycles, state: run_off(options)?.state })
}

/// Process identity is checked by the caller. The buffer must still belong
/// to this record and match the complete saved original at the write boundary.
pub fn apply_target_with_backend<B: MemoryBackend>(
    backend: &B, state_path: &Path, state: &mut WriteState, target: &[u8],
) -> Result<()> {
    if !matches!(state.phase.as_str(), "armed" | "off" | "failed-restored") {
        return Err(Error::Message(format!("state phase={} 不安全，拒绝写入", state.phase)));
    }
    let (saved, length) = state.original()?;
    let original = &saved[..length];
    if !state.target_raw.eq_ignore_ascii_case(&hex::encode(target)) || sha256_hex(target) != state.target_sha256 {
        return Err(Error::Message("目标字节与已保存译文不一致".into()));
    }
    ensure_capacity(target, state.identity.capacity)?;
    if read_capacity(backend, &state.identity, Some(original))? != saved {
        return Err(Error::Message("完整缓冲区与原始快照不一致，拒绝写入".into()));
    }
    let result = write_and_verify(backend, &state.identity, target, "目标").and_then(|snapshot| {
        state.phase = "on".into();
        state.last_capacity_sha256 = snapshot.capacity_sha256.clone();
        state.log("on", "written", "单记录写入并回读成功", Some(snapshot));
        state.save(state_path)
    });
    let Err(error) = result else { return Ok(()) };
    let mut detail = error.to_string();
    state.phase = "failed-restore-required".into();
    state.log("on", "write-error", &detail, None);
    if let Err(save) = state.save(state_path) {
        detail.push_str(&format!("，保存失败状态出错: {save}"));
    }
    let recovery = restore_record(backend, state_path, state, &saved, length, true);
    Err(Error::Message(match recovery {
        Ok(()) => format!("{detail}；已安全恢复原文"),
        Err(error) => format!("{detail}；安全恢复失败: {error}"),
    }))
}

fn write_and_verify<B: MemoryBackend>(
    backend: &B, id: &RecordIdentity, bytes: &[u8], label: &str,
) -> Result<Snapshot> {
    let mut payload = Vec::with_capacity(bytes.len() + 1);
    payload.extend_from_slice(bytes);
    payload.push(0);
    let attempt = backend.write(id.pointer, &payload);
    if attempt.result != WriteResult::Complete || attempt.written != payload.len() {
        return Err(Error::Message(format!("{label}写入失败({}): {}", attempt.result.label(), attempt.detail)));
    }
    validate_live_identity(backend, id, Some(bytes))
        .map_err(|e| Error::Message(format!("{label}写入结果 complete 但校验失败: {e}")))
}

pub fn restore_with_backend<B: MemoryBackend>(
    backend: &B, state_path: &Path, state: &mut WriteState,
) -> Result<()> {
    let (saved, length) = state.original()?;
    let original = &saved[..length];
    match state.phase.as_str() {
        "off" => {
            if read_capacity(backend, &state.identity, Some(original))? != saved {
                return Err(Error::Message("state=off 但完整缓冲区与原始快照不一致".into()));
            }
            Ok(())
        }
        "on" | "restore-failed" | "restored-capacity-mismatch" | "failed-restore-required" =>
            restore_record(backend, state_path, state, &saved, length, false),
        _ => Err(Error::Message(format!("state phase={} 不允许 off", state.phase))),
    }
}

/// A partial write changes a prefix. A partial rollback can shorten that
/// prefix from the left. All other bytes must still match the saved snapshot.
pub fn matches_interrupted_write(current: &[u8], saved: &[u8], target: &[u8]) -> bool {
    if current.len() != saved.len() || target.len() >= saved.len() { return false }
    let mut diff = current.iter().zip(saved).enumerate().filter(|(_, (a, b))| a != b);
    let Some((first, _)) = diff.next() else { return true };
    let last = diff.next_back().map_or(first, |(index, _)| index);
    last <= target.len() && (first..=last).all(|i| current[i] == target.get(i).copied().unwrap_or(0))
}

fn restore_record<B: MemoryBackend>(
    backend: &B, path: &Path, state: &mut WriteState, saved: &[u8], length: usize, auto: bool,
) -> Result<()> {
    let original = &saved[..length];
    let action = if auto { "auto-restore" } else { "off" };
    let strict = state.phase == "on";
    let target = hex::decode(&state.target_raw)?;
    ensure_capacity(&target, state.identity.capacity)?;
    if sha256_hex(&target) != state.target_sha256 {
        return Err(Error::Message("保存的译文校验失败".into()));
    }
    let verified = read_verified(backend, &state.identity, strict.then_some(target.as_slice()));
    let before = match verified.and_then(|(current, region)| {
        // Immediate recovery can also follow a corrupt terminator. In that case
        // the entire translation and the untouched suffix must be intact.
        let end = target.len() + 1;
        let corrupt_nul = auto && current.starts_with(&target) && current[end..] == saved[end..];
        if !corrupt_nul && !matches_interrupted_write(&current, saved, &target) {
            return Err(Error::Message("当前缓冲区与原文及写入内容不符，拒绝恢复".into()));
        }
        Ok(snapshot(&current, region, strict.then_some(target.as_slice())))
    }) {
        Ok(snapshot) => snapshot,
        Err(error) => {
            state.log(action, if auto { "blocked" } else { "fail-closed" }, &error.to_string(), None);
            return state.save_error(path, error);
        }
    };
    if !auto {
        let detail = if strict { "确认当前为目标译文后恢复" } else { "重试恢复上次未完成的 off" };
        state.log(action, "restoring", detail, Some(before));
        state.phase = "restoring".into();
        state.save(path)?;
    }
    let snapshot = match write_and_verify(backend, &state.identity, original, "恢复") {
        Ok(snapshot) => snapshot,
        Err(error) => {
            state.phase = if auto { "failed-restore-required" } else { "restore-failed" }.into();
            state.log(action, "restore-failed", &error.to_string(), None);
            return state.save_error(path, error);
        }
    };
    let exact = snapshot.capacity_bytes == state.original_capacity;
    state.last_capacity_sha256 = snapshot.capacity_sha256.clone();
    let result = if exact { "restored" } else { "restored-capacity-mismatch" };
    let detail = if auto { "写入失败后的安全恢复" } else { "写回原始英文并逐字节核对" };
    state.log(action, result, detail, Some(snapshot));
    if !exact {
        state.phase = result.into();
        return state.save_error(path, Error::Message("恢复后完整 capacity 缓冲区与原始快照不一致".into()));
    }
    state.phase = if auto { "failed-restored" } else { "off" }.into();
    if !auto { state.cycles_completed = state.cycles_completed.saturating_add(1) }
    state.save(path)
}

fn check_process(process: &Process, pid: u32, created: u64, image: &str) -> Result<()> {
    if process.pid() != pid || process.creation_time() != created
        || !process.image().to_string_lossy().eq_ignore_ascii_case(image) {
        return Err(Error::Message("AE 进程身份不一致（可能已重启），拒绝写入".into()));
    }
    Ok(())
}

impl HistoryEntry {
    fn new(action: &str, result: &str, detail: &str, snapshot: Option<Snapshot>) -> Self {
        let (current_raw, capacity_sha256) = snapshot.map(|s| (s.raw, s.capacity_sha256)).unwrap_or_default();
        Self {
            action: action.into(), result: result.into(), unix_ms: now_ms(),
            detail: detail.chars().take(500).collect(), current_raw, capacity_sha256,
        }
    }
}

impl WriteState {
    fn original(&self) -> Result<(Vec<u8>, usize)> {
        let raw = hex::decode(&self.original_raw)?;
        ensure_capacity(&raw, self.identity.capacity)?;
        let bytes = hex::decode(&self.original_capacity)?;
        if bytes.len() as u64 != self.identity.capacity || !bytes.starts_with(&raw)
            || bytes[raw.len()] != 0 || sha256_hex(&bytes) != self.original_capacity_sha256 {
            return Err(Error::Message("原始缓冲区快照与保存的原文不一致".into()));
        }
        Ok((bytes, raw.len()))
    }

    fn log(&mut self, action: &str, result: &str, detail: &str, snapshot: Option<Snapshot>) {
        self.record(HistoryEntry::new(action, result, detail, snapshot));
    }

    fn record(&mut self, entry: HistoryEntry) {
        self.history.push(entry);
        self.history.drain(..self.history.len().saturating_sub(200));
    }

    fn save_error(&mut self, path: &Path, error: Error) -> Result<()> {
        self.save(path).map_err(|save| Error::Message(format!("{error}，保存状态失败: {save}")))?;
        Err(error)
    }
}

pub fn sha256_hex(data: &[u8]) -> String {
    hex::encode(Sha256::digest(data))
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_millis().min(u64::MAX as u128) as u64)
        .unwrap_or(0)
}
