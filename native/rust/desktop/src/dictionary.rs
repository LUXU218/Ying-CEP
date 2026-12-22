use std::{
    collections::{BTreeMap, BTreeSet},
    fs, io,
    path::{Path, PathBuf},
    time::SystemTime,
};

use aelocalizer_dictionary::{DictStore, LayerEntries, write_pack};
use encoding_rs::GBK;
use serde_json::{Value, json};

use crate::{Error, live_engine};

pub(crate) struct Dictionary {
    pub path: PathBuf,
    store: Option<(DiskFingerprint, DictStore)>,
}

type FileStamp = Option<(u64, SystemTime)>;

#[derive(PartialEq, Eq)]
struct DiskFingerprint {
    state: FileStamp,
    projection: FileStamp,
    popup: FileStamp,
    undo: FileStamp,
}

impl DiskFingerprint {
    fn read(path: &Path) -> io::Result<Self> {
        fn stamp(path: &Path) -> io::Result<FileStamp> {
            match fs::metadata(path) {
                Ok(info) => Ok(Some((info.len(), info.modified()?))),
                Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(None),
                Err(error) => Err(error),
            }
        }
        Ok(Self {
            state: stamp(&path.with_file_name("store-state.json"))?,
            projection: stamp(path)?,
            popup: stamp(&path.with_file_name("engine_dict/scoped_popup.json"))?,
            undo: stamp(&path.with_file_name("dictionary-clear-undo.json"))?,
        })
    }
}

impl Dictionary {
    pub fn new(root: &Path) -> Self {
        Self { path: root.join("store.json"), store: None }
    }

    pub fn open(&mut self) -> Result<(&mut DictStore, &Path), Error> {
        let disk = DiskFingerprint::read(&self.path)?;
        if self.store.as_ref().is_none_or(|(cached, _)| *cached != disk) {
            // 先取指纹再加载，读取期间发生的替换会在下次访问时重新检查。
            self.store = Some((disk, DictStore::load(&self.path)?));
        }
        Ok((&mut self.store.as_mut().expect("loaded dictionary").1, &self.path))
    }

    pub fn store(&mut self) -> Result<&mut DictStore, Error> { Ok(self.open()?.0) }

    // Failed writes may leave stale in-memory data after another process has replaced the store.
    pub fn write<T>(&mut self, save: impl FnOnce(&mut DictStore, &Path) -> Result<T, Error>) -> Result<T, Error> {
        let (store, path) = self.open()?;
        save(store, path).inspect_err(|_| self.store = None)
    }

    // 接受草稿必须保留原来的磁盘版本校验。若另一实例刚改过词典，先报告冲突，重试时再加载新锁定项。
    pub fn write_draft<T>(&mut self, save: impl FnOnce(&mut DictStore, &Path) -> Result<T, Error>) -> Result<T, Error> {
        let Some((_, store)) = &mut self.store else { return self.write(save) };
        save(store, &self.path).inspect_err(|_| self.store = None)
    }

    fn write_latest<T>(&mut self, save: impl FnOnce(&mut DictStore, &Path) -> Result<T, Error>) -> Result<T, Error> {
        self.store = None;
        self.write(save)
    }

    pub fn edit<T>(&mut self, change: impl FnOnce(&mut DictStore) -> Result<T, Error>) -> Result<T, Error> {
        self.write_latest(|store, path| {
            let result = change(store)?;
            store.save(path)?;
            Ok(result)
        })
    }

    pub fn view(&mut self, query: &str) -> Result<Value, Error> {
        self.view_with_titles(query, false)
    }

    pub fn view_with_titles(&mut self, query: &str, include_titles: bool) -> Result<Value, Error> {
        self.query_rows(query, include_titles, usize::MAX)
    }

    pub fn query_rows(
        &mut self,
        query: &str,
        include_titles: bool,
        limit: usize,
    ) -> Result<Value, Error> {
        let query = query.trim().to_lowercase();
        let undo = self.path.with_file_name("dictionary-clear-undo.json");
        let store = self.store()?;
        let entries = store.resolve();
        // Keep the full dictionary count for the panel, even when only the
        // first page of matches needs GBK size calculations and UI labels.
        let mut result = json!({
            "rows": null, "count": entries.len(),
            "packs": store.packs().collect::<Vec<_>>(),
            "canUndoClear": store.clear_undo_available(&undo),
        });
        let mut rows: Vec<_> = entries.values().filter(|row| {
            query.is_empty() || row.key.to_lowercase().contains(&query)
                || row.zh.to_lowercase().contains(&query)
        }).take(limit).map(|row| {
            let mut value = json!(row);
            value["gauge"] = Value::String(describe(&row.key, &row.zh));
            value
        }).collect();
        if rows.len() == limit {
            result["rows"] = Value::Array(rows);
            return Ok(result);
        }
        let terms: BTreeMap<_, _> = store.scoped_terms(None)
            .map(|(key, zh, locked)| (key, (zh, locked))).collect();
        if include_titles && store.include_packaged_effect_names() {
            let resolved: BTreeSet<_> = entries.keys().map(|key| key.trim().to_lowercase()).collect();
            let package = live_engine::packaged()?;
            let titles = package.titles.iter().map(|(en, zh)| (en.as_str(), zh.as_str(), None));
            let scoped = package.effects.iter()
                .map(|row| (row.en.as_str(), row.zh.as_str(), Some(row)));
            for (en, zh, effect) in titles.chain(scoped) {
                let key = en.to_lowercase();
                if (effect.is_none() && resolved.contains(&key))
                    || !(key.contains(&query) || zh.to_lowercase().contains(&query)) {
                    continue;
                }
                let mut row = json!({ "key": en, "zh": zh, "kind": "内置效果" });
                if let Some(effect) = effect {
                    let scope = effect.scope_key();
                    if terms.contains_key(scope.as_str()) { continue; }
                    row["scopeLabel"] = json!(effect.effect);
                    row["scopeKey"] = Value::String(scope);
                }
                rows.push(row);
                if rows.len() == limit { break; }
            }
        }
        if rows.len() < limit {
            let scoped = terms.into_iter().filter_map(|(scope, (zh, locked))| scoped_row(&scope, zh, locked, &query));
            rows.extend(scoped.take(limit - rows.len()));
        }
        result["rows"] = Value::Array(rows);
        Ok(result)
    }

    pub fn save_word(&mut self, key: &str, zh: &str) -> Result<(), Error> {
        let key = key.trim();
        let zh = zh.trim();
        if key.is_empty() { return Err(Error::Input("请填写英文原名")); }
        self.edit(|store| {
            if zh.is_empty() {
                store.remove_user(key);
            } else {
                store.upsert_user(key, zh, Some(true));
            }
            Ok(())
        })
    }

    pub fn save_scoped(&mut self, key: &str, zh: &str) -> Result<Value, Error> {
        let saved = self.write_latest(|store, path| {
            if store.edit_auto_scope(path, key, zh)? { return Ok(true); }
            Ok(store.edit_packaged_title(path, key, zh, &live_engine::packaged()?.scoped_titles)?)
        })?;
        if !saved {
            return Err(Error::Input("无法保存该词条，请核对译名后重试"));
        }
        Ok(json!({ "message": "已保存并锁定译名" }))
    }

    pub fn import_effect_names(&mut self, path: &Path) -> Result<Value, Error> {
        let Value::Object(names) = serde_json::from_slice(&fs::read(path)?)? else {
            return Err(Error::Input("效果名表应为 JSON 对象"));
        };
        let entries: LayerEntries = names.into_iter().filter_map(|(key, value)| {
            let Value::String(mut text) = value else { return None };
            let trimmed = text.trim();
            if key.trim().is_empty() || trimmed.is_empty() { return None; }
            if trimmed.len() != text.len() { text = trimmed.into(); }
            Some((key, text))
        }).collect();
        if entries.is_empty() { return Err(Error::Input("效果名表为空")); }
        let added = self.write_latest(|store, path| {
            let added = store.merge_builtin(entries);
            if added > 0 { store.save(path)?; }
            Ok(added)
        })?;
        Ok(json!({ "message": format!("已载入 {added} 条新效果名") }))
    }

    pub fn preview_pack(&mut self, path: &Path) -> Result<Value, Error> {
        let preview = self.store()?.preview_import(&fs::read(path)?)?;
        Ok(json!({ "preview": preview.summary(), "verified": preview.verify_ok }))
    }

    pub fn import_pack(&mut self, path: &Path) -> Result<Value, Error> {
        let bytes = fs::read(path)?;
        let info = self.edit(|store| Ok(store.import_pack(&bytes, true)?))?;
        Ok(json!({ "pack": info }))
    }

    pub fn export_pack(&mut self, path: &Path) -> Result<Value, Error> {
        let data = self.store()?.export_resolved(aelocalizer_platform::updater::APP_VERSION)?;
        write_pack(path, &data)?;
        Ok(json!({ "path": path }))
    }

    pub fn export_backup(&mut self, path: &Path) -> Result<Value, Error> {
        let root = self.path.parent().ok_or(Error::Input("找不到当前数据目录"))?.to_owned();
        let mut snapshot = self.store()?.snapshot()?;
        if snapshot["scoped_popup_overrides"].is_null()
            && let Some(overrides) = legacy_popup_overrides(&root)?
        {
            snapshot["scoped_popup_overrides"] = json!(overrides);
        }
        #[derive(serde::Serialize)]
        struct Backup {
            format: &'static str,
            dictionary: Value,
        }
        let backup = Backup { format: "aelocalizer-dictionary-backup-v1", dictionary: snapshot };
        let path = std::path::absolute(path)?;
        let parent = path.parent().ok_or(Error::Input("请选择词典备份文件"))?;
        let mut output = tempfile::NamedTempFile::new_in(parent)?;
        let mut writer = std::io::BufWriter::new(&mut output);
        serde_json::to_writer_pretty(&mut writer, &backup)?;
        std::io::Write::flush(&mut writer)?;
        drop(writer);
        output.persist_noclobber(&path).map_err(|error| error.error)?;
        Ok(json!({ "path": path }))
    }

    pub fn import_backup(&mut self, path: &Path) -> Result<Value, Error> {
        let source = if path.is_dir() {
            let dictionary = path.join("store.json");
            if !dictionary.is_file() && !path.join("store-state.json").is_file() {
                return Err(Error::Input("该目录没有 AeLocalizer 词典"));
            }
            // Loading a Rust store can repair its projection. Stage the old files so its profile stays untouched.
            let parent = self.path.parent().ok_or(Error::Input("找不到当前数据目录"))?;
            fs::create_dir_all(parent)?;
            let stage = tempfile::tempdir_in(parent)?;
            for name in ["store-state.json", "store.json"] {
                match fs::copy(path.join(name), stage.path().join(name)) {
                    Ok(_) => {}
                    Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
                    Err(error) => return Err(error.into()),
                }
            }
            let mut store = DictStore::load(&stage.path().join("store.json"))?;
            if store.scoped_popup_overrides().is_none() {
                store.set_scoped_popup_overrides(legacy_popup_overrides(path)?);
            }
            store
        } else {
            let mut backup: Value = serde_json::from_slice(&fs::read(path)?)?;
            if backup["format"] != "aelocalizer-dictionary-backup-v1" {
                return Err(Error::Input("该文件不是 AeLocalizer 完整词典备份"));
            }
            DictStore::from_snapshot(backup["dictionary"].take())?
        };
        let root = self.path.parent().map(Path::to_owned);
        self.edit(|store| {
            if store.scoped_popup_overrides().is_none() && let Some(root) = root {
                store.set_scoped_popup_overrides(legacy_popup_overrides(&root)?);
            }
            store.merge_backup(source);
            Ok(())
        })?;
        Ok(json!({ "message": "已迁入词典和专属译名" }))
    }

    pub fn clear(&mut self) -> Result<Value, Error> {
        self.write_latest(|store, path| {
            let legacy = if store.scoped_popup_overrides().is_none() {
                legacy_popup_overrides(path.parent().ok_or(Error::Input("找不到当前数据目录"))?)?
            } else {
                None
            };
            Ok(store.clear(path, legacy)?)
        })?;
        self.view("")
    }

    pub fn undo_clear(&mut self) -> Result<Value, Error> {
        self.write(|store, path| {
            let undo = path.with_file_name("dictionary-clear-undo.json");
            Ok(store.undo_clear(path, &undo, None)?)
        })?;
        self.view("")
    }
}

pub(super) fn legacy_popup_overrides(root: &Path) -> Result<Option<LayerEntries>, Error> {
    match fs::read(root.join("engine_dict/scoped_popup.json")) {
        Ok(bytes) => Ok(Some(serde_json::from_slice(&bytes)?)),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error.into()),
    }
}

fn scoped_row(scope: &str, zh: &str, locked: bool, query: &str) -> Option<Value> {
    let mut parts = scope.rsplit('\u{1f}');
    let (en, parameter, effect) = (parts.next()?, parts.next()?, parts.next()?);
    let (label, gauge) = if scope.starts_with("title\u{1f}") {
        (effect.to_owned(), "效果名")
    } else {
        (format!("{effect} / {parameter}"), "按效果和参数应用")
    };
    if !query.is_empty() && ![en, zh, &label].iter().any(|s| s.to_lowercase().contains(query)) {
        return None;
    }
    Some(json!({
        "key": en, "zh": zh, "layer": if locked { "auto_locked" } else { "auto" },
        "locked": locked, "scopeKey": scope, "scopeLabel": label, "gauge": gauge,
    }))
}

fn describe(key: &str, zh: &str) -> String {
    let (encoded, _, unencodable) = GBK.encode(zh);
    if unencodable { return "GBK 无法编码".into(); }
    let available = key.len();
    if encoded.len() <= available {
        format!("GBK {} / {available} 字节", encoded.len())
    } else {
        format!("GBK 超出 {} 字节", encoded.len() - available)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn packaged_title_edit_is_scoped_even_when_a_global_name_exists() {
        let root = tempfile::tempdir().unwrap();
        let mut dictionary = Dictionary::new(root.path());
        let name = "Color Difference Key";
        let owner = "com.FXHOME.HitFilm.ColorDifferenceKey";
        let scope = format!("title\x1f{owner}\x1fname\x1f{name}");
        dictionary.save_word(name, "全局色差键").unwrap();
        let view = dictionary.view_with_titles(name, true).unwrap();
        let row = view["rows"].as_array().unwrap().iter()
            .find(|row| row["scopeLabel"] == owner).unwrap();
        assert_eq!(row["scopeKey"], scope);
        assert!(dictionary.save_scoped(&scope.replace(owner, "Unknown"), "误写").is_err());
        dictionary.save_scoped(row["scopeKey"].as_str().unwrap(), "专属色差键").unwrap();
        let mut reopened = Dictionary::new(root.path());
        let store = reopened.store().unwrap();
        assert_eq!(store.lookup(name).unwrap().zh, "全局色差键");
        assert_eq!(store.auto_title_entries()[&scope], "专属色差键");
        let view = reopened.view_with_titles(name, true).unwrap();
        let rows: Vec<_> = view["rows"].as_array().unwrap().iter()
            .filter(|row| row["scopeKey"] == scope).collect();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0]["zh"], "专属色差键");
        assert_eq!(rows[0]["locked"], true);
    }

    #[test]
    fn clear_and_undo_recover_the_legacy_popup_even_after_the_sidecar_is_removed() {
        let root = tempfile::tempdir().unwrap();
        let sidecar = root.path().join("engine_dict/scoped_popup.json");
        fs::create_dir(sidecar.parent().unwrap()).unwrap();
        let overrides = LayerEntries::from([("Glow\x1fMode\x1fUnion".into(), "并集".into())]);
        fs::write(&sidecar, serde_json::to_vec(&overrides).unwrap()).unwrap();
        let mut dictionary = Dictionary::new(root.path());
        assert!(dictionary.store().unwrap().scoped_popup_overrides().is_none());
        assert_eq!(*crate::capture::current_overrides(dictionary.store().unwrap(), root.path()).unwrap(), overrides);
        dictionary.clear().unwrap();
        assert!(crate::capture::current_overrides(dictionary.store().unwrap(), root.path()).unwrap().is_empty());
        fs::remove_file(sidecar).unwrap();
        let mut reopened = Dictionary::new(root.path());
        reopened.undo_clear().unwrap();
        assert_eq!(*crate::capture::current_overrides(reopened.store().unwrap(), root.path()).unwrap(), overrides);
    }

    #[test]
    fn next_open_observes_external_state_and_legacy_file_changes() {
        let root = tempfile::tempdir().unwrap();
        let mut reader = Dictionary::new(root.path());
        assert!(reader.open().unwrap().0.lookup("Glow").is_none());
        fs::write(&reader.path, r#"{"user":{"Glow":"旧译"}}"#).unwrap();
        assert_eq!(reader.open().unwrap().0.lookup("Glow").unwrap().zh, "旧译");
        fs::write(&reader.path, r#"{"user":{"Glow":"外部新译"}}"#).unwrap();
        assert_eq!(reader.open().unwrap().0.lookup("Glow").unwrap().zh, "外部新译");
        fs::remove_file(&reader.path).unwrap();
        assert!(reader.open().unwrap().0.lookup("Glow").is_none());

        Dictionary::new(root.path()).save_word("Glow", "辉光").unwrap();
        assert_eq!(reader.open().unwrap().0.lookup("Glow").unwrap().zh, "辉光");
        let path = root.path().join("store-state.json");
        let mut state: Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
        state["dictionary"]["user_locked"]["Glow"] = json!("来自另一实例的辉光");
        fs::write(&path, serde_json::to_vec(&state).unwrap()).unwrap();
        assert_eq!(reader.open().unwrap().0.lookup("Glow").unwrap().zh, "来自另一实例的辉光");
    }

    #[test]
    fn limited_dictionary_keeps_filtered_order_and_full_counts_across_sources() {
        let root = tempfile::tempdir().unwrap();
        let mut dictionary = Dictionary::new(root.path());
        let path = dictionary.path.clone();
        let store = dictionary.store().unwrap();
        for i in 0..125 {
            store.upsert_user(
                &format!("Param {i:03}"),
                &format!("参数 {i:03}"),
                Some(true),
            );
        }
        store
            .save_auto_batch(
                &path,
                [aelocalizer_dictionary::AutoRow::new(
                    aelocalizer_dictionary::AutoKind::Param,
                    "FX",
                    "Amount",
                    "Scoped",
                    "专属",
                )],
                "AE",
            )
            .unwrap()
            .unwrap();
        assert_eq!(
            dictionary.query_rows("专属", true, 1).unwrap()["rows"][0]["key"],
            "Scoped"
        );
        assert_eq!(
            dictionary.query_rows("参数 124", true, 1).unwrap()["rows"][0]["key"],
            "Param 124"
        );
        assert_eq!(
            dictionary.query_rows("param", true, 100).unwrap()["count"],
            125
        );
        for query in ["", "param", "参数 124", "S_Blur", "专属", "no-such-row"] {
            let full = dictionary.view_with_titles(query, true).unwrap();
            for limit in [0, 1, 100, 126, usize::MAX] {
                let short = dictionary.query_rows(query, true, limit).unwrap();
                let matches = full["rows"].as_array().unwrap();
                assert_eq!(
                    short["rows"].as_array().unwrap(),
                    &matches[..limit.min(matches.len())]
                );
                assert_eq!(short["count"], full["count"]);
                assert_eq!(short["packs"], full["packs"]);
                assert_eq!(short["canUndoClear"], full["canUndoClear"]);
            }
        }
    }

    #[test]
    fn cep_backup_round_trip_preserves_popup_scope_and_local_words() {
        let root = tempfile::tempdir().unwrap();
        let old = root.path().join("legacy");
        fs::create_dir_all(old.join("engine_dict")).unwrap();
        let projection = old.join("store.json");
        let original = serde_json::to_vec(&json!({
            "builtin": {}, "user_locked": { "Fade": "原译名", "Blend": "混合" }, "user": {}, "packs": []
        })).unwrap();
        fs::write(&projection, &original).unwrap();
        let scoped = "S_Glow\u{1f}Combine Masks\u{1f}Union";
        let overrides = LayerEntries::from([(scoped.into(), "辉光专用".into())]);
        fs::write(
            old.join("engine_dict/scoped_popup.json"),
            serde_json::to_vec(&overrides).unwrap(),
        )
        .unwrap();

        let mut current = Dictionary::new(&root.path().join("current"));
        current.save_word("Fade", "自定义渐隐").unwrap();
        current.import_backup(&old).unwrap();
        assert_eq!(fs::read(&projection).unwrap(), original);
        assert!(!old.join("store-state.json").exists());

        let backup = root.path().join("backup.json");
        current.export_backup(&backup).unwrap();
        assert!(current.export_backup(&backup).is_err());
        let mut restored = Dictionary::new(&root.path().join("restored"));
        restored.import_backup(&backup).unwrap();
        let store = restored.store().unwrap();
        assert_eq!(store.lookup("Fade").unwrap().zh, "自定义渐隐");
        assert_eq!(store.lookup("Blend").unwrap().zh, "混合");
        assert_eq!(store.scoped_popup_overrides(), Some(&overrides));
    }

    #[test]
    fn cep_lookup_includes_packaged_titles_and_prefers_saved_translation() {
        let root = tempfile::tempdir().unwrap();
        let mut dictionary = Dictionary::new(root.path());
        let builtin = dictionary.view_with_titles("S_Blur", true).unwrap();
        assert!(
            builtin["rows"]
                .as_array()
                .unwrap()
                .iter()
                .any(|row| row["key"] == "S_Blur" && row["zh"] == "S_模糊")
        );
        assert_eq!(dictionary.view("S_Blur").unwrap()["rows"], json!([]));

        dictionary.save_word("S_Blur", "专用模糊").unwrap();
        let updated = dictionary.view_with_titles("S_Blur", true).unwrap();
        let rows: Vec<_> = updated["rows"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|row| row["key"] == "S_Blur")
            .collect();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0]["zh"], "专用模糊");
    }
}
