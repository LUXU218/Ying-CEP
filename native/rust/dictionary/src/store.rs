use std::{
    borrow::Cow,
    collections::{BTreeMap, BTreeSet},
    fs::File,
    path::{Path, PathBuf},
    sync::OnceLock,
    time::{SystemTime, UNIX_EPOCH},
};

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};
use uuid::Uuid;

use crate::{
    DictPack, Error, LayerEntries, PackBuildOptions, Result, atomic_write, build_pack,
    lock_file, parent_directory, read_optional, read_pack, sha256,
};

const SCHEMA: &str = "aeloc-store/1";
const STATE_SCHEMA: &str = "aeloc-store-state/1";
const PROJECTION_REVISION: &str = "_aeloc_state_revision";
const LEGACY_FIELDS: [&str; 4] = ["builtin", "user", "user_locked", "packs"];
const EXTENDED_FIELDS: [&str; 4] = [
    "include_packaged_effect_names",
    "auto_batches",
    "locked_auto_terms",
    "scoped_popup_overrides",
];
const AUTO_SEPARATOR: char = '\u{1f}';
const PARAM_PREFIX: &str = "param\u{1f}";
const TITLE_PREFIX: &str = "title\u{1f}";

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Layer {
    Builtin,
    Pack,
    User,
    UserLocked,
}

impl Layer {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Builtin => "builtin",
            Self::Pack => "pack",
            Self::User => "user",
            Self::UserLocked => "user_locked",
        }
    }
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
pub struct Resolution {
    pub key: String,
    pub zh: String,
    pub layer: Layer,
    pub priority: i64,
    pub locked: bool,
    pub note: String,
}

#[derive(Clone, Debug, Default, Eq, PartialEq, Serialize)]
pub struct PackInfo {
    #[serde(rename = "id")]
    pub pack_id: String,
    pub name: String,
    pub version: String,
    pub author: String,
    pub license: String,
    pub entries: usize,
    pub glossary: usize,
    pub signed: bool,
    pub verify_msg: String,
    pub enabled: bool,
    pub order: i64,
}

#[derive(Clone, Debug, Serialize)]
pub struct ImportPreview {
    #[serde(skip)]
    pub pack: DictPack,
    pub verify_ok: bool,
    pub verify_msg: String,
    pub new: Vec<String>,
    /// Each item contains the key, current resolved translation, and pack translation.
    pub overwrite_user: Vec<(String, String, String)>,
    pub identical: Vec<String>,
    pub blocked: Vec<String>,
}

impl ImportPreview {
    pub fn summary(&self) -> String {
        format!(
            "新增 {} 条，译名不同 {} 条，相同 {} 条，被你的锁定词条挡住 {} 条",
            self.new.len(),
            self.overwrite_user.len(),
            self.identical.len(),
            self.blocked.len()
        )
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum AutoKind {
    Param,
    Checkbox,
    Enum,
    Effect,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
pub struct AutoRow {
    pub kind: AutoKind,
    pub effect: String,
    pub parameter: String,
    pub en: String,
    pub zh: String,
}

impl AutoKind {
    fn prefix(self) -> &'static str {
        match self {
            Self::Param | Self::Checkbox => PARAM_PREFIX,
            Self::Enum => "",
            Self::Effect => TITLE_PREFIX,
        }
    }

    pub fn scope_key(self, effect: &str, parameter: &str, en: &str) -> String {
        [self.prefix(), effect, "\x1f", parameter, "\x1f", en].concat()
    }
}

impl AutoRow {
    pub fn new(kind: AutoKind, effect: &str, parameter: &str, en: &str, zh: &str) -> Self {
        Self { kind, effect: effect.into(), parameter: parameter.into(), en: en.into(), zh: zh.into() }
    }

    pub fn scope_key(&self) -> String {
        self.kind.scope_key(&self.effect, &self.parameter, &self.en)
    }

    fn matches_scope(&self, key: &str) -> bool {
        key.strip_prefix(self.kind.prefix()).is_some_and(|rest| {
            rest.split(AUTO_SEPARATOR).eq([self.effect.as_str(), &self.parameter, &self.en])
        })
    }

    fn normalized(mut self) -> Option<Self> {
        for (field, maximum) in [
            (&mut self.effect, 256),
            (&mut self.parameter, 256),
            (&mut self.en, 256),
            (&mut self.zh, 120),
        ] {
            let text = field.trim();
            if !valid_auto_text(text, maximum) {
                return None;
            }
            if text.len() != field.len() {
                *field = text.into();
            }
        }
        Some(self)
    }
}

fn valid_auto_text(text: &str, maximum: usize) -> bool {
    !text.is_empty()
        && text.chars().count() <= maximum
        && !text.contains(['\0', AUTO_SEPARATOR, '\r', '\n', '|'])
}

fn valid_locked_auto_key(key: &str, zh: &str) -> bool {
    let mut fields = key.rsplit(AUTO_SEPARATOR);
    (0..3).all(|_| fields.next().is_some_and(|s| valid_auto_text(s.trim(), 256)))
        && matches!(fields.next(), None | Some("param" | "title"))
        && fields.next().is_none() && valid_auto_text(zh.trim(), 120)
}

#[derive(Clone, Debug, Serialize)]
pub struct AutoBatch {
    pub id: String,
    pub origin: String,
    pub created: Value,
    pub count: usize,
    pub rows: Vec<AutoHistoryRow>,
}

#[derive(Clone, Debug, Serialize)]
pub struct AutoHistoryRow {
    #[serde(flatten)]
    pub row: AutoRow,
    pub locked: bool,
}

#[derive(Clone, Serialize)]
struct SavedBatch {
    id: String,
    origin: String,
    created: Value,
    rows: Vec<AutoRow>,
}

#[derive(Clone, Serialize)]
struct PackRecord {
    #[serde(flatten)]
    info: PackInfo,
    data: Map<String, Value>,
}

#[derive(Serialize)]
struct Snapshot {
    schema: &'static str,
    builtin: LayerEntries,
    user: LayerEntries,
    user_locked: LayerEntries,
    include_packaged_effect_names: bool,
    auto_batches: Vec<SavedBatch>,
    locked_auto_terms: LayerEntries,
    scoped_popup_overrides: Option<LayerEntries>,
    packs: Vec<PackRecord>,
}

impl Default for Snapshot {
    fn default() -> Self {
        Self {
            schema: SCHEMA,
            builtin: LayerEntries::new(), user: LayerEntries::new(), user_locked: LayerEntries::new(),
            include_packaged_effect_names: true,
            auto_batches: Vec::new(), locked_auto_terms: LayerEntries::new(),
            scoped_popup_overrides: None,
            packs: Vec::new(),
        }
    }
}

impl Snapshot {
    fn user_layers(&mut self, locked: bool) -> (&mut LayerEntries, &mut LayerEntries) {
        if locked { (&mut self.user_locked, &mut self.user) } else { (&mut self.user, &mut self.user_locked) }
    }
}

#[derive(Default)]
enum ClearUndo {
    #[default]
    Legacy,
    Unavailable,
    Snapshot(Value),
}

#[derive(Debug, Eq, PartialEq)]
struct DiskStamp {
    state: Option<String>,
    projection: Option<String>,
}

impl DiskStamp {
    fn from_bytes(state: Option<&[u8]>, projection: Option<&[u8]>) -> Self {
        Self { state: state.map(sha256), projection: projection.map(sha256) }
    }
}

/// The active layered dictionary. Scoped automatic terms stay separate from global resolution.
#[derive(Default)]
pub struct DictStore {
    snapshot: Snapshot,
    clear_undo: ClearUndo,
    cache: OnceLock<BTreeMap<String, Resolution>>,
    disk_stamp: Option<(PathBuf, DiskStamp)>,
    revision: u64,
}

impl DictStore {
    pub fn revision(&self) -> u64 { self.revision }

    fn changed(&mut self) {
        self.cache.take();
        self.bump_revision();
    }

    fn bump_revision(&mut self) {
        self.revision = self.revision.wrapping_add(1);
    }

    pub fn include_packaged_effect_names(&self) -> bool {
        self.snapshot.include_packaged_effect_names
    }

    pub fn set_include_packaged_effect_names(&mut self, include: bool) {
        self.snapshot.include_packaged_effect_names = include;
        self.bump_revision();
    }

    pub fn scoped_popup_overrides(&self) -> Option<&LayerEntries> {
        self.snapshot.scoped_popup_overrides.as_ref()
    }

    pub fn set_scoped_popup_overrides(&mut self, entries: Option<LayerEntries>) {
        self.snapshot.scoped_popup_overrides = entries;
        self.bump_revision();
    }

    pub fn save_scoped_popup_overrides(&mut self, path: &Path, entries: LayerEntries) -> Result<bool> {
        let previous = self.snapshot.scoped_popup_overrides.replace(entries);
        self.commit_change(path, |s| s.scoped_popup_overrides = previous)
    }

    pub fn set_builtin(&mut self, mut entries: LayerEntries) {
        entries.retain(|_, zh| !zh.is_empty());
        self.snapshot.builtin = entries;
        self.changed();
    }

    pub fn merge_builtin(&mut self, entries: LayerEntries) -> usize {
        let added = merge_missing(&mut self.snapshot.builtin, entries.into_iter().filter(|(_, zh)| !zh.is_empty()));
        if added > 0 {
            self.changed();
        }
        added
    }

    pub fn set_user(&mut self, mut entries: LayerEntries, locked: bool) {
        entries.retain(|_, zh| !zh.is_empty());
        *self.snapshot.user_layers(locked).0 = entries;
        self.changed();
    }

    /// Pass `None` to retain the key's current lock state.
    pub fn upsert_user(&mut self, key: &str, zh: &str, locked: Option<bool>) {
        let locked = locked.unwrap_or_else(|| self.is_user_locked(key));
        let (selected, other) = self.snapshot.user_layers(locked);
        other.remove(key);
        selected.insert(key.to_owned(), zh.to_owned());
        self.changed();
    }

    pub fn is_user_locked(&self, key: &str) -> bool {
        self.snapshot.user_locked.contains_key(key)
    }

    pub fn remove_user(&mut self, key: &str) -> bool {
        let user = self.snapshot.user.remove(key).is_some();
        let locked = self.snapshot.user_locked.remove(key).is_some();
        if user || locked {
            self.changed();
        }
        user || locked
    }

    /// Commit accepted draft words while keeping the lock state of existing words.
    pub fn save_user_entries(&mut self, path: &Path, entries: LayerEntries) -> Result<bool> {
        // 只记下本次修改的旧值。保存失败时恢复原层，未触及的词条无需复制。
        let mut undo = Vec::with_capacity(entries.len());
        for (key, zh) in entries {
            let locked = self.is_user_locked(&key);
            let previous = self.snapshot.user_layers(locked).0.insert(key.clone(), zh);
            undo.push((locked, key, previous));
        }
        self.cache.take();
        self.commit_change(path, |s| {
            for (locked, key, previous) in undo {
                restore_entry(s.user_layers(locked).0, key, previous);
            }
        })
    }

    fn commit_change(&mut self, path: &Path, rollback: impl FnOnce(&mut Snapshot)) -> Result<bool> {
        let synced = self.save(path).inspect_err(|_| rollback(&mut self.snapshot))?;
        self.bump_revision();
        Ok(synced)
    }

    pub fn packs(&self) -> impl Iterator<Item = &PackInfo> {
        self.snapshot.packs.iter().map(|pack| &pack.info)
    }

    pub fn preview_import(&self, data: &[u8]) -> Result<ImportPreview> {
        let pack = read_pack(data)?;
        let verification = pack.verification();
        let mut preview = ImportPreview {
            pack,
            verify_ok: verification.is_ok(),
            verify_msg: verification.map(str::to_owned).unwrap_or_else(|error| error.to_string()),
            new: Vec::new(),
            overwrite_user: Vec::new(),
            identical: Vec::new(),
            blocked: Vec::new(),
        };
        if !preview.verify_ok { return Ok(preview); }
        for (key, entry) in &preview.pack.entries {
            let zh = entry["zh"].as_str().expect("validated dictionary entry");
            match self.lookup(key) {
                None => preview.new.push(key.clone()),
                Some(current) if current.locked => preview.blocked.push(key.clone()),
                Some(current) if current.zh == zh => preview.identical.push(key.clone()),
                Some(current) => preview.overwrite_user.push((key.clone(), current.zh.clone(), zh.into())),
            }
        }
        Ok(preview)
    }

    /// Verify, then install or replace the pack and move it to the end of import order.
    pub fn import_pack(&mut self, data: &[u8], enabled: bool) -> Result<PackInfo> {
        let pack = read_pack(data)?;
        let verify_msg = pack.verification()?.to_owned();
        let id = string_field(&pack.manifest, "id");
        let mut info = pack_info(&pack.manifest, id);
        if !pack.manifest.contains_key("name") {
            info.name = if info.pack_id.is_empty() { "未命名词典".into() } else { info.pack_id.clone() };
        }
        if !pack.manifest.contains_key("version") { info.version = "0.0.0".into() }
        info.entries = pack.entries.len();
        info.glossary = pack.glossary.as_ref().map_or(0, Map::len);
        info.signed = pack.signed();
        info.verify_msg = verify_msg;
        info.enabled = enabled;
        info.order = self.snapshot.packs.len() as i64;
        self.snapshot.packs.retain(|record| record.info.pack_id != info.pack_id);
        self.snapshot.packs.push(PackRecord { info: info.clone(), data: pack.entries });
        self.changed();
        Ok(info)
    }

    pub fn set_pack_enabled(&mut self, id: &str, enabled: bool) {
        for record in &mut self.snapshot.packs {
            if record.info.pack_id == id {
                record.info.enabled = enabled;
            }
        }
        self.changed();
    }

    pub fn remove_pack(&mut self, id: &str) -> bool {
        let before = self.snapshot.packs.len();
        self.snapshot.packs.retain(|record| record.info.pack_id != id);
        self.changed();
        self.snapshot.packs.len() < before
    }

    pub fn export_resolved(&self, version: &str) -> Result<Vec<u8>> {
        let entries: Map<String, Value> = self.resolve().values()
            .filter(|entry| !entry.zh.is_empty())
            .map(|entry| {
                let note = format!("来源:{}", entry.layer.as_str());
                (entry.key.clone(), json!({"zh": entry.zh, "priority": 50, "note": note}))
            }).collect();
        if entries.is_empty() {
            return Err(Error::State("词典为空，没有可导出的内容"));
        }
        build_pack(
            &PackBuildOptions {
                pack_id: "com.aelocalizer.user-backup".into(),
                name: "AeLocalizer 词典备份".into(),
                version: version.into(),
                author: "AeLocalizer".into(),
                applies_to: Some(json!({
                    "aeVersions": ["2021", "2022", "2023", "2024", "2025", "2026"],
                    "plugins": [], "encoding": "auto"
                })),
                description: format!("当前生效词条的完整备份（{} 条）", entries.len()),
                ..PackBuildOptions::default()
            },
            &entries,
        )
    }

    pub fn clear_resolution_cache(&mut self) {
        self.cache.take();
    }

    pub fn resolve(&self) -> &BTreeMap<String, Resolution> {
        self.cache.get_or_init(|| {
            let s = &self.snapshot;
            let mut resolved = BTreeMap::new();
            // 从高到低取第一个命中项，避免构造随后会被覆盖的译名和来源。
            let mut insert = |key: &String, zh: &str, layer: Layer, priority, note: &str| {
                resolved.entry(key.clone()).or_insert_with(|| Resolution {
                    key: key.clone(), zh: zh.into(), layer, priority,
                    locked: layer == Layer::UserLocked, note: note.into(),
                });
            };
            for (entries, layer, priority) in [
                (&s.user_locked, Layer::UserLocked, 999), (&s.user, Layer::User, 100),
            ] {
                for (key, zh) in entries {
                    insert(key, zh, layer, priority, "");
                }
            }
            for pack in s.packs.iter().rev().filter(|p| p.info.enabled) {
                for (key, entry) in &pack.data {
                    if let Some(zh) = entry.get("zh").and_then(Value::as_str) {
                        let priority = entry.get("priority").and_then(integer_value).unwrap_or(50);
                        insert(key, zh, Layer::Pack, priority, &pack.info.name);
                    }
                }
            }
            for (key, zh) in &s.builtin {
                insert(key, zh, Layer::Builtin, 0, "");
            }
            resolved
        })
    }

    pub fn lookup(&self, key: &str) -> Option<&Resolution> {
        self.resolve().get(key)
    }

    pub fn stats(&self) -> BTreeMap<String, usize> {
        let resolved = self.resolve();
        let mut counts = BTreeMap::new();
        for entry in resolved.values() {
            *counts.entry(entry.layer.as_str()).or_insert(0) += 1;
        }
        let mut stats = BTreeMap::from([("total".into(), resolved.len())]);
        stats.extend(counts.into_iter().map(|(layer, n)| (format!("layer:{layer}"), n)));
        stats
    }

    /// Save unseen effect-scoped terms as one batch after the dictionary commit succeeds.
    pub fn save_auto_batch(
        &mut self,
        path: &Path,
        rows: impl IntoIterator<Item = AutoRow>,
        origin: &str,
    ) -> Result<Option<AutoBatch>> {
        self.save_auto_batch_with_context(path, rows, origin, &BTreeSet::new())
    }

    pub fn save_auto_batch_with_context(
        &mut self,
        path: &Path,
        rows: impl IntoIterator<Item = AutoRow>,
        origin: &str,
        contextual_enum_keys: &BTreeSet<String>,
    ) -> Result<Option<AutoBatch>> {
        let mut used: BTreeSet<_> = self.scoped_terms(None).map(|(key, _, _)| key).collect();
        let rows: Vec<_> = rows.into_iter().filter_map(AutoRow::normalized).filter(|row| {
            if row.en == row.zh { return false; }
            let key = row.scope_key();
            let contextual = row.kind == AutoKind::Enum && contextual_enum_keys.contains(&key);
            (contextual || self.lookup(&row.en).is_none_or(|entry| entry.zh.is_empty()))
                && used.insert(Cow::Owned(key))
        }).collect();
        if rows.is_empty() {
            return Ok(None);
        }
        let batch = SavedBatch {
            id: Uuid::new_v4().simple().to_string(),
            origin: origin.chars().take(120).collect(),
            created: json!(SystemTime::now().duration_since(UNIX_EPOCH)
                .map_err(|_| Error::State("系统时间早于 Unix 纪元"))?.as_secs_f64()),
            rows,
        };
        self.snapshot.auto_batches.push(batch);
        self.commit_change(path, |s| { s.auto_batches.pop(); })?;
        Ok(self.snapshot.auto_batches.last().map(|batch| self.auto_summary(batch)))
    }

    pub fn undo_auto_batch(&mut self, path: &Path, batch_id: &str) -> Result<usize> {
        let batches = &mut self.snapshot.auto_batches;
        let Some(index) = batches.iter().position(|batch| batch.id == batch_id) else {
            return Ok(0);
        };
        let batch = batches.remove(index);
        let locked = &self.snapshot.locked_auto_terms;
        let removed = batch.rows.iter().filter(|r| !locked.contains_key(&r.scope_key())).count();
        self.commit_change(path, |s| s.auto_batches.insert(index, batch))?;
        Ok(removed)
    }

    pub fn edit_auto_term(&mut self, path: &Path, batch_id: &str, row: AutoRow) -> Result<bool> {
        let Some(row) = row.normalized() else {
            return Ok(false);
        };
        let key = row.scope_key();
        let rows = self.snapshot.auto_batches.iter().find(|batch| batch.id == batch_id);
        if !rows.is_some_and(|batch| batch.rows.iter().any(|item| item.matches_scope(&key))) {
            return Ok(false);
        }
        self.lock_auto_scope(path, key, &row.zh)
    }

    pub fn edit_auto_scope(&mut self, path: &Path, key: &str, zh: &str) -> Result<bool> {
        let zh = zh.trim();
        if !valid_auto_text(zh, 120)
            || !(self.snapshot.locked_auto_terms.contains_key(key)
                || self.auto_rows().any(|row| row.matches_scope(key))) {
            return Ok(false);
        }
        self.lock_auto_scope(path, key.into(), zh)
    }

    /// 随包效果名没有自动翻译批次，首次编辑仅允许锁定已发布的专属键。
    pub fn edit_packaged_title(
        &mut self, path: &Path, key: &str, zh: &str, titles: &LayerEntries,
    ) -> Result<bool> {
        let zh = zh.trim();
        if !self.include_packaged_effect_names() || !titles.contains_key(key)
            || !key.starts_with(TITLE_PREFIX) || !valid_locked_auto_key(key, zh) {
            return Ok(false);
        }
        self.lock_auto_scope(path, key.into(), zh)
    }

    fn lock_auto_scope(&mut self, path: &Path, key: String, zh: &str) -> Result<bool> {
        let original = self.snapshot.locked_auto_terms.insert(key.clone(), zh.into());
        self.commit_change(path, |s| restore_entry(&mut s.locked_auto_terms, key, original))?;
        Ok(true)
    }

    /// All history, or the terms published for one channel. Locked edits always come last.
    pub fn scoped_terms(&self, kind: Option<AutoKind>) -> impl Iterator<Item = (Cow<'_, str>, &str, bool)> {
        let rows = self.auto_rows().filter(move |row| kind.is_none_or(|kind| {
            row.kind.prefix() == kind.prefix() && (kind.prefix() != PARAM_PREFIX || self.lookup(&row.en).is_none())
        })).map(|row| (Cow::Owned(row.scope_key()), row.zh.as_str(), false));
        let edits = self.snapshot.locked_auto_terms.iter().filter(move |(key, _)| match kind {
            None => true,
            Some(AutoKind::Enum) => key.matches(AUTO_SEPARATOR).count() == 2,
            Some(kind) => key.starts_with(kind.prefix()),
        }).map(|(key, zh)| (Cow::Borrowed(key.as_str()), zh.as_str(), true));
        rows.chain(edits)
    }

    pub fn auto_scope_entries(&self) -> BTreeMap<String, (String, bool)> {
        self.scoped_terms(None).map(|(key, zh, locked)| (key.into_owned(), (zh.into(), locked))).collect()
    }

    pub fn auto_history(&self) -> Vec<AutoBatch> {
        self.snapshot.auto_batches.iter().rev().map(|batch| self.auto_summary(batch)).collect()
    }

    fn auto_entries(&self, kind: AutoKind) -> LayerEntries {
        self.scoped_terms(Some(kind)).map(|(key, zh, _)| (key.into_owned(), zh.into())).collect()
    }

    pub fn auto_popup_entries(&self) -> LayerEntries { self.auto_entries(AutoKind::Enum) }

    pub fn auto_param_entries(&self) -> LayerEntries { self.auto_entries(AutoKind::Param) }

    pub fn auto_title_entries(&self) -> LayerEntries { self.auto_entries(AutoKind::Effect) }

    fn auto_rows(&self) -> impl Iterator<Item = &AutoRow> {
        self.snapshot.auto_batches.iter().flat_map(|batch| batch.rows.iter())
    }

    fn auto_summary(&self, batch: &SavedBatch) -> AutoBatch {
        let edits = &self.snapshot.locked_auto_terms;
        let rows = batch.rows.iter().map(|row| {
            let zh = if edits.is_empty() { None } else { edits.get(&row.scope_key()) };
            let text = zh.unwrap_or(&row.zh);
            let row = AutoRow::new(row.kind, &row.effect, &row.parameter, &row.en, text);
            AutoHistoryRow { row, locked: zh.is_some() }
        }).collect();
        AutoBatch {
            id: batch.id.clone(), origin: batch.origin.clone(), created: batch.created.clone(),
            count: batch.rows.len(), rows,
        }
    }

    pub fn snapshot(&self) -> Result<Value> {
        Ok(serde_json::to_value(&self.snapshot)?)
    }

    pub fn from_snapshot(obj: Value) -> Result<Self> {
        let Value::Object(mut obj) = obj else { return Err(Error::State("词典格式不正确")) };
        let mut locked = string_entries(obj.shift_remove("locked_auto_terms"));
        locked.retain(|key, zh| valid_locked_auto_key(key, zh));
        let auto_batches = array(obj.shift_remove("auto_batches")).filter_map(parse_auto_batch).collect();
        let packs = array(obj.shift_remove("packs")).map(parse_pack_record).collect::<Result<_>>()?;
        let snapshot = Snapshot {
            schema: SCHEMA,
            builtin: string_entries(obj.shift_remove("builtin")),
            user: string_entries(obj.shift_remove("user")),
            user_locked: string_entries(obj.shift_remove("user_locked")),
            include_packaged_effect_names: obj.get("include_packaged_effect_names") != Some(&Value::Bool(false)),
            scoped_popup_overrides: obj.shift_remove("scoped_popup_overrides")
                .filter(Value::is_object).map(|v| string_entries(Some(v))),
            locked_auto_terms: locked,
            auto_batches,
            packs,
        };
        Ok(Self { snapshot, revision: 1, ..Self::default() })
    }

    /// Merge dictionary entries from a profile backup while keeping local edits.
    pub fn merge_backup(&mut self, source: Self) {
        let source = source.snapshot;
        let local = &mut self.snapshot;
        for (locked, entries) in [(true, source.user_locked), (false, source.user)] {
            let (target, other) = local.user_layers(locked);
            merge_missing(target, entries.into_iter().filter(|(key, _)| !other.contains_key(key)));
        }
        merge_missing(&mut local.builtin, source.builtin);
        merge_missing(&mut local.locked_auto_terms, source.locked_auto_terms);
        if let Some(popups) = source.scoped_popup_overrides {
            merge_missing(local.scoped_popup_overrides.get_or_insert_default(), popups);
        }
        // 本地包放在尾部，同名词条优先使用本地译名。
        prepend_missing(&mut local.packs, source.packs, |p| &p.info.pack_id);
        for (order, pack) in local.packs.iter_mut().enumerate() {
            pack.info.order = order as i64;
        }
        prepend_missing(&mut local.auto_batches, source.auto_batches, |b| &b.id);
        self.changed();
    }

    /// Load the authoritative state and reconcile the projection written for older builds.
    pub fn load(path: &Path) -> Result<Self> {
        let absolute = std::path::absolute(path)?;
        let path = absolute.as_path();
        let state_path = state_path(path)?;
        if !state_path.try_exists()? && !path.try_exists()? {
            return Ok(Self {
                disk_stamp: Some((absolute, DiskStamp::from_bytes(None, None))),
                ..Self::default()
            });
        }
        let _lock = store_lock(path)?;
        let Some(state_bytes) = read_optional(&state_path)? else {
            let projection = read_optional(path)?;
            let stamp = DiskStamp::from_bytes(None, projection.as_deref());
            let mut store = Self::default();
            if let Some(bytes) = projection {
                let obj: Value = serde_json::from_slice(&bytes)?;
                let extended = EXTENDED_FIELDS.iter().any(|key| obj.get(key).is_some());
                store = Self::from_snapshot(obj)?;
                if extended {
                    store.commit_unlocked(path, &state_path, stamp.projection)?;
                    return Ok(store);
                }
            }
            store.disk_stamp = Some((absolute, stamp));
            return Ok(store);
        };

        let mut state: Value = serde_json::from_slice(&state_bytes)?;
        let invalid = Error::State("词典状态文件格式不正确");
        let mut dictionary = state.get_mut("dictionary").ok_or(Error::State("词典状态文件格式不正确"))?.take();
        if state["schema"] != STATE_SCHEMA || state.get("legacy_before").is_none() || !complete_legacy(&dictionary)
            || !EXTENDED_FIELDS.iter().all(|key| dictionary.get(key).is_some()) {
            return Err(invalid);
        }
        let revision = state["revision"].as_str().ok_or(invalid)?;
        let projection = read_optional(path);
        let projected = projection.as_ref().ok().and_then(Option::as_deref);
        let mut stamp = DiskStamp::from_bytes(Some(&state_bytes), projected);
        let repair = match projection {
            Ok(None) => true,
            Ok(Some(_)) if state["legacy_before"].as_str() == stamp.projection.as_deref() => true,
            Ok(Some(bytes)) => reconcile_projection(&bytes, revision, &mut dictionary),
            Err(error) => {
                eprintln!("读取词典兼容副本失败，使用已提交的主文件：{error}");
                false
            }
        };
        if repair && let Some(hash) = write_projection(path, &dictionary, revision) {
            stamp.projection = Some(hash);
        }
        let mut store = Self::from_snapshot(dictionary)?;
        store.clear_undo = match state.get_mut("clear_undo") {
            None => ClearUndo::Legacy,
            Some(Value::Null) => ClearUndo::Unavailable,
            Some(obj) => ClearUndo::Snapshot(obj.take()),
        };
        store.disk_stamp = Some((absolute, stamp));
        Ok(store)
    }

    /// Check both files after a concurrent startup. A replacement can have
    /// the same size and timestamp as the previous dictionary.
    pub fn source_unchanged(&self, path: &Path) -> Result<bool> {
        let Some((loaded, stamp)) = &self.disk_stamp else { return Ok(false) };
        let absolute = std::path::absolute(path)?;
        if loaded != &absolute { return Ok(false) }
        let _lock = store_lock(&absolute)?;
        Ok(*stamp == DiskStamp {
            state: crate::content_hash::file_sha256(&state_path(&absolute)?, u64::MAX)?,
            projection: crate::content_hash::file_sha256(&absolute, u64::MAX)?,
        })
    }

    /// Atomically commit the dictionary and clear-undo state. `false` means the compatibility
    /// copy was temporarily unavailable and will be rebuilt when the dictionary is next loaded.
    pub fn save(&mut self, path: &Path) -> Result<bool> {
        let absolute = std::path::absolute(path)?;
        let path = absolute.as_path();
        let state_path = state_path(path)?;
        let _lock = store_lock(path)?;
        let current = DiskStamp {
            state: crate::content_hash::file_sha256(&state_path, u64::MAX)?,
            projection: crate::content_hash::file_sha256(path, u64::MAX)?,
        };
        if let Some((loaded_path, stamp)) = &self.disk_stamp
            && loaded_path == path
            && *stamp != current {
            return Err(Error::ConcurrentUpdate);
        }
        self.commit_unlocked(path, &state_path, current.projection)
    }

    fn commit_unlocked(
        &mut self,
        path: &Path,
        state_path: &Path,
        legacy_before: Option<String>,
    ) -> Result<bool> {
        #[derive(Serialize)]
        struct State<'a> {
            schema: &'static str,
            revision: &'a str,
            legacy_before: &'a Option<String>,
            dictionary: &'a Snapshot,
            #[serde(skip_serializing_if = "Option::is_none")]
            clear_undo: Option<&'a Value>,
        }
        let revision = Uuid::new_v4().simple().to_string();
        let clear_undo = match &self.clear_undo {
            ClearUndo::Legacy => None,
            ClearUndo::Unavailable => Some(&Value::Null),
            ClearUndo::Snapshot(obj) => Some(obj),
        };
        let state = serde_json::to_vec(&State {
            schema: STATE_SCHEMA,
            revision: &revision,
            legacy_before: &legacy_before,
            dictionary: &self.snapshot,
            clear_undo,
        })?;
        atomic_write(state_path, &state)?;
        let projection = write_projection(path, &self.snapshot, &revision);
        let synced = projection.is_some();
        self.disk_stamp = Some((
            path.to_owned(),
            DiskStamp { state: Some(sha256(&state)), projection: projection.or(legacy_before) },
        ));
        Ok(synced)
    }

    pub fn clear_undo_available(&self, legacy_path: &Path) -> bool {
        match self.clear_undo {
            ClearUndo::Legacy => legacy_path.is_file(),
            ClearUndo::Unavailable => false,
            ClearUndo::Snapshot(_) => true,
        }
    }

    pub fn clear_undo_snapshot(&self, legacy_path: &Path) -> Result<Value> {
        let undo = match &self.clear_undo {
            ClearUndo::Legacy => crate::files::read_json(legacy_path)?
                .ok_or(Error::State("没有可恢复的词典备份"))?,
            ClearUndo::Unavailable => return Err(Error::State("没有可恢复的词典备份")),
            ClearUndo::Snapshot(obj) => obj.clone(),
        };
        if !complete_legacy(&undo) {
            return Err(Error::State("备份格式不正确"));
        }
        Ok(undo)
    }

    /// Clear dictionary data after the caller has confirmed native restoration.
    /// Supply managed popup entries read from a legacy sidecar when the snapshot has none.
    pub fn clear(&mut self, path: &Path, legacy_popup: Option<LayerEntries>) -> Result<bool> {
        let mut old = self.snapshot()?;
        if old["scoped_popup_overrides"].is_null()
            && let Some(popup) = legacy_popup {
            old["scoped_popup_overrides"] = json!(popup);
        }
        let empty = Snapshot {
            include_packaged_effect_names: false,
            scoped_popup_overrides: Some(LayerEntries::new()),
            ..Snapshot::default()
        };
        self.replace_and_save(path, empty, ClearUndo::Snapshot(old))
    }

    /// Recover the last clear, keeping edits made to the live dictionary after clearing.
    pub fn undo_clear(
        &mut self,
        path: &Path,
        legacy_undo: &Path,
        legacy_popup: Option<LayerEntries>,
    ) -> Result<bool> {
        let mut restored = Self::from_snapshot(self.clear_undo_snapshot(legacy_undo)?)?.snapshot;
        let live = &self.snapshot;
        restored.user.retain(|k, _| !live.user_locked.contains_key(k));
        restored.user_locked.retain(|k, _| !live.user.contains_key(k));
        for (target, entries) in [
            (&mut restored.builtin, &live.builtin), (&mut restored.user, &live.user),
            (&mut restored.user_locked, &live.user_locked), (&mut restored.locked_auto_terms, &live.locked_auto_terms),
        ] {
            target.extend(entries.iter().map(|(k, v)| (k.clone(), v.clone())));
        }
        let popup = live.scoped_popup_overrides.as_ref().or(legacy_popup.as_ref());
        // 清空时写入的空表只用于暂时屏蔽旧文件，撤销后仍需保留未迁入的 None。
        if let Some(popup) = popup.filter(|entries| !entries.is_empty()) {
            let entries = restored.scoped_popup_overrides.get_or_insert_default();
            entries.extend(popup.iter().map(|(k, v)| (k.clone(), v.clone())));
        }
        for pack in &live.packs {
            merge_by_id(&mut restored.packs, pack.clone(), |p| &p.info.pack_id);
        }
        for batch in &live.auto_batches {
            merge_by_id(&mut restored.auto_batches, batch.clone(), |b| &b.id);
        }
        self.replace_and_save(path, restored, ClearUndo::Unavailable)
    }

    fn replace_and_save(&mut self, path: &Path, snapshot: Snapshot, undo: ClearUndo) -> Result<bool> {
        let original = std::mem::replace(&mut self.snapshot, snapshot);
        let original_undo = std::mem::replace(&mut self.clear_undo, undo);
        self.cache.take();
        self.commit_change(path, |s| *s = original).inspect_err(|_| self.clear_undo = original_undo)
    }
}

fn merge_missing(target: &mut LayerEntries, source: impl IntoIterator<Item = (String, String)>) -> usize {
    let before = target.len();
    for (key, zh) in source {
        target.entry(key).or_insert(zh);
    }
    target.len() - before
}

fn prepend_missing<T>(local: &mut Vec<T>, mut source: Vec<T>, id: impl Fn(&T) -> &str) {
    let existing: BTreeSet<_> = local.iter().map(&id).collect();
    source.retain(|item| !existing.contains(id(item)));
    source.append(local);
    *local = source;
}

fn restore_entry(entries: &mut LayerEntries, key: String, old: Option<String>) {
    if let Some(zh) = old {
        entries.insert(key, zh);
    } else {
        entries.remove(&key);
    }
}

fn state_path(path: &Path) -> Result<PathBuf> {
    let mut name = path.file_stem().ok_or(Error::State("未指定词典文件名"))?.to_os_string();
    name.push("-state.json");
    Ok(path.with_file_name(name))
}

fn store_lock(path: &Path) -> Result<File> {
    let mut name = path.file_name().ok_or(Error::State("未指定词典文件名"))?.to_os_string();
    name.push(".lock");
    Ok(lock_file(parent_directory(path), name)?)
}

// 当前版本的兼容副本只需读取版本号，旧版无版本号时才合并其四个全局字段。
fn reconcile_projection(bytes: &[u8], revision: &str, dictionary: &mut Value) -> bool {
    #[derive(Deserialize)]
    struct Revision<'a> {
        #[serde(rename = "_aeloc_state_revision")]
        id: &'a str,
    }
    if serde_json::from_slice::<Revision>(bytes).is_ok_and(|r| r.id == revision) {
        return false;
    }
    let mut legacy = match serde_json::from_slice(bytes) {
        Ok(v) if complete_legacy(&v) => v,
        _ => {
            eprintln!("词典兼容副本格式不正确，使用已提交的主文件");
            return false;
        }
    };
    if !legacy[PROJECTION_REVISION].is_null() {
        return legacy[PROJECTION_REVISION].as_str() != Some(revision);
    }
    for key in LEGACY_FIELDS {
        dictionary[key] = legacy[key].take();
    }
    false
}

fn write_projection(path: &Path, dictionary: &impl Serialize, revision: &str) -> Option<String> {
    #[derive(Serialize)]
    struct Projection<'a, T> {
        #[serde(flatten)]
        dictionary: &'a T,
        #[serde(rename = "_aeloc_state_revision")]
        revision: &'a str,
    }
    let bytes = serde_json::to_vec(&Projection { dictionary, revision }).map_err(std::io::Error::from);
    match bytes.and_then(|data| atomic_write(path, &data).map(|_| sha256(&data))) {
        Ok(hash) => Some(hash),
        Err(error) => {
            eprintln!("词典主文件已提交，兼容副本写入失败：{error}");
            None
        }
    }
}

fn array(value: Option<Value>) -> std::vec::IntoIter<Value> {
    match value {
        Some(Value::Array(rows)) => rows.into_iter(),
        _ => Vec::new().into_iter(),
    }
}

fn complete_legacy(obj: &Value) -> bool {
    obj["schema"] == SCHEMA && ["builtin", "user", "user_locked"].iter().all(|key| obj[*key].is_object())
        && obj["packs"].as_array().is_some_and(|packs| packs.iter().all(|pack| pack["id"].is_string()))
}

fn string_entries(value: Option<Value>) -> LayerEntries {
    match value {
        Some(Value::Object(entries)) => crate::legacy::string_entries(entries),
        _ => LayerEntries::new(),
    }
}

fn string_field(obj: &Map<String, Value>, key: &str) -> String {
    match obj.get(key) {
        None => String::new(),
        Some(Value::String(text)) => text.clone(),
        Some(Value::Null) => "None".into(),
        Some(Value::Bool(true)) => "True".into(),
        Some(Value::Bool(false)) => "False".into(),
        Some(value) => value.to_string(),
    }
}

fn integer_value(value: &Value) -> Option<i64> {
    match value {
        Value::String(text) => text.trim().parse().ok(),
        Value::Bool(bool) => Some(i64::from(*bool)),
        Value::Number(number) => number.as_i64().or_else(|| number.as_f64().map(|n| n as i64)),
        _ => None,
    }
}

fn parse_pack_record(value: Value) -> Result<PackRecord> {
    let Value::Object(mut pack) = value else { return Err(Error::State("词典包记录格式不正确")) };
    let Some(Value::String(id)) = pack.shift_remove("id") else {
        return Err(Error::State("词典包记录缺少标识"));
    };
    let number = |key: &str| pack.get(key).and_then(integer_value).unwrap_or(0);
    let info = PackInfo {
        entries: number("entries").try_into().unwrap_or(0),
        glossary: number("glossary").try_into().unwrap_or(0),
        signed: pack.get("signed").is_some_and(truthy),
        verify_msg: string_field(&pack, "verify_msg"),
        enabled: pack.get("enabled").is_none_or(truthy),
        order: number("order"),
        ..pack_info(&pack, id)
    };
    let data = match pack.shift_remove("data") {
        Some(Value::Object(data)) => data,
        _ => Map::new(),
    };
    Ok(PackRecord { info, data })
}

fn pack_info(pack: &Map<String, Value>, pack_id: String) -> PackInfo {
    PackInfo {
        pack_id,
        name: string_field(pack, "name"),
        version: string_field(pack, "version"),
        author: string_field(pack, "author"),
        license: string_field(pack, "license"),
        ..PackInfo::default()
    }
}

fn truthy(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Bool(value) => *value,
        Value::Number(value) => value.as_f64().is_some_and(|n| n != 0.0),
        Value::String(value) => !value.is_empty(),
        Value::Array(value) => !value.is_empty(),
        Value::Object(value) => !value.is_empty(),
    }
}

fn parse_auto_batch(value: Value) -> Option<SavedBatch> {
    let Value::Object(mut batch) = value else { return None };
    let Value::String(id) = batch.shift_remove("id")? else { return None };
    let Value::Array(rows) = batch.shift_remove("rows")? else { return None };
    let rows: Vec<_> = rows.into_iter()
        .filter_map(|value| serde_json::from_value::<AutoRow>(value)
            .inspect_err(|error| eprintln!("无法读取自动补译批次 {id} 的词条：{error}")).ok())
        .filter_map(AutoRow::normalized).collect();
    if rows.is_empty() {
        return None;
    }
    let origin = string_field(&batch, "origin").chars().take(120).collect();
    let created = batch.shift_remove("created").unwrap_or_else(|| json!(0));
    Some(SavedBatch { id, origin, created, rows })
}

fn merge_by_id<T>(items: &mut Vec<T>, item: T, identifier: impl Fn(&T) -> &str) {
    if let Some(existing) = items.iter_mut().find(|existing| identifier(existing) == identifier(&item))
    {
        *existing = item;
    } else {
        items.push(item);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn changes_to_either_source_invalidate_a_preloaded_dictionary() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("store.json");
        let mut store = DictStore::load(&path).unwrap();
        assert!(store.source_unchanged(&path).unwrap());
        assert!(!store.source_unchanged(&root.path().join("other.json")).unwrap());
        store.upsert_user("A", "B", None);
        store.save(&path).unwrap();
        let copy = DictStore::load(&path).unwrap();
        assert!(copy.source_unchanged(&path).unwrap());
        for file in [path.clone(), state_path(&path).unwrap()] {
            let original = std::fs::read(&file).unwrap();
            let mut changed = original.clone();
            changed[0] ^= 1;
            std::fs::write(&file, changed).unwrap();
            assert!(!copy.source_unchanged(&path).unwrap());
            std::fs::write(&file, original).unwrap();
            assert!(copy.source_unchanged(&path).unwrap());
        }
    }

    #[test]
    fn undo_without_migrated_popups_keeps_legacy_lookup_unless_new_overrides_exist() {
        for edited in [false, true] {
            let root = tempfile::tempdir().unwrap();
            let path = root.path().join("store.json");
            let mut store = DictStore::load(&path).unwrap();
            store.clear(&path, None).unwrap();
            let new = LayerEntries::from([("FX\x1fMode\x1fUnion".into(), "并集".into())]);
            if edited { store.save_scoped_popup_overrides(&path, new.clone()).unwrap(); }
            store.undo_clear(&path, &root.path().join("dictionary-clear-undo.json"), None).unwrap();
            let reopened = DictStore::load(&path).unwrap();
            assert_eq!(reopened.scoped_popup_overrides(), edited.then_some(&new));
        }
    }
}
