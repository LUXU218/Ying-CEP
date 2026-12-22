use std::{
    borrow::Cow,
    collections::{BTreeMap, BTreeSet},
    path::Path,
};

use aelocalizer_dictionary::{AutoKind, AutoRow, DictStore, LayerEntries};
use serde_json::{Value, json};

use crate::{CapturedPair, Error};

const SEPARATOR: char = '\u{1f}';

/// Exact identifiers and English menu text observed on guest AE 18.0.1.1.
pub(crate) const VERIFIED_POPUP_KEYS: [(&str, &str, &str); 2] = [
    ("S_Glow", "S_Glow-0530", "Union"),
    ("S_Mosaic", "S_Mosaic-0530", "Union"),
];

pub(crate) const MISSING_NOTICE: &str =
    "当前构建尚未包含汉化引擎：无法从 AE 提取词条。可手动添加词条并记入词典。";
pub(crate) const CATALOG_MESSAGE: &str = "全量枚举需要汉化引擎与运行中的 AE；当前构建尚未包含汉化引擎。";

type OptionSource<'a> = (&'a str, &'a str, &'a str);

pub(crate) fn missing() -> Value {
    json!({
        "available": false,
        "seen": 0,
        "items": [],
        "channels": [MISSING_NOTICE],
    })
}

pub(crate) fn from_live(snapshot: &Value, store: &DictStore) -> Value {
    let rows = [("rows", "param"), ("scopes", "enum"), ("miss", "param")].into_iter()
        .flat_map(|(key, kind)| snapshot[key].as_array().into_iter().flatten()
            .map(move |row| (&row["en"], row["kind"].as_str().unwrap_or(kind), row)));
    missing_rows(store, rows)
}

pub(crate) fn catalog_rows(report: &Value, store: &DictStore) -> Value {
    let rows = report["parameters"].as_array().into_iter().flatten()
        .map(|row| (&row["name"], "param", &Value::Null));
    missing_rows(store, rows)
}

fn missing_rows<'a>(store: &DictStore, rows: impl Iterator<Item = (&'a Value, &'a str, &'a Value)>) -> Value {
    let mut seen = BTreeSet::new();
    let items = rows.filter_map(|(name, kind, row)| {
        let en = name.as_str()?.trim();
        if !english_label(en, 256) || !seen.insert((en, kind))
            || store.lookup(en).is_some_and(|entry| !entry.zh.is_empty()) {
            return None;
        }
        Some(json!({"en":en, "kind":kind, "why":row["why"], "effect":row["effect"], "parameter":row["parameter"]}))
    }).collect();
    let mut result = json!({"available":true, "items":null, "seen":seen.len(), "channels":[]});
    result["items"] = Value::Array(items);
    result
}

pub(crate) fn commit(store: &mut DictStore, path: &Path, pairs: &[CapturedPair]) -> Result<Value, Error> {
    let mut saved = 0usize;
    for pair in pairs {
        let en = pair.en.trim();
        let zh = pair.zh.trim();
        if en.is_empty() || zh.is_empty() { continue; }
        store.upsert_user(en, zh, Some(true));
        saved += 1;
    }
    if saved > 0 {
        store.save(path)?;
    }
    let message = if saved == 0 {
        "没有可记入的译名".to_owned()
    } else {
        format!("已记入 {saved} 条译名")
    };
    Ok(json!({ "saved": saved, "message": message }))
}

pub(crate) fn effect_options(
    store: &DictStore,
    root: &Path,
    include_verified: bool,
    snapshot: &Value,
) -> Value {
    let Ok(saved) = current_overrides(store, root) else {
        return json!({ "options": [], "message": "已保存的专属译名不可读。" });
    };
    let mut origins = BTreeMap::new();
    for (key, zh) in saved.iter() {
        if let Some(source) = split_source(key) { origins.insert(source, ("已保存", zh.as_str())); }
    }
    for key in live_options(snapshot) { origins.entry(key).or_insert(("当前 AE", "")); }
    if include_verified {
        for key in VERIFIED_POPUP_KEYS { origins.entry(key).or_insert(("已核验预置", "")); }
    }
    let options: Vec<_> = origins.into_iter().map(|((effect, parameter, en), (origin, zh))| json!({
        "effect": effect, "parameter": parameter, "en": en, "zh": zh,
        "label": format!("{effect} / {parameter} / {en} · {origin}"),
    })).collect();
    let message = match (snapshot.is_object(), options.is_empty()) {
        (true, false) => "",
        (true, true) => "请在 AE 中展开下拉菜单，再读取可编辑的选项。",
        (false, true) => "没有可编辑的专属译名：当前构建尚未包含汉化引擎，无法采集 AE 菜单。",
        (false, false) => "可编辑已保存或已核验的专属译名；当前构建无法采集新的 AE 菜单项。",
    };
    let mut view = json!({ "options": null, "message": message });
    view["options"] = Value::Array(options);
    view
}

fn live_options(snapshot: &Value) -> impl Iterator<Item = OptionSource<'_>> {
    let rows = |key| snapshot[key].as_array().into_iter().flatten();
    let menus = rows("popup_definitions").filter_map(|row| {
        Some((row["effect"].as_str()?, row["parameter"].as_str()?, row["options"].as_array()?))
    }).flat_map(|(effect, parameter, options)| {
        options.iter().filter_map(Value::as_str).map(move |en| (effect, parameter, en.trim()))
    });
    let painted = rows("scopes").filter(|row| row["source"] == "paint").filter_map(|row| {
        Some((row["effect"].as_str()?, row["parameter"].as_str()?, row["en"].as_str()?.trim()))
    });
    menus.chain(painted).filter(|&source| valid_source(source))
}

pub(crate) fn save_effect_option(
    store: &mut DictStore,
    path: &Path,
    root: &Path,
    source: OptionSource<'_>,
    zh: &str,
    snapshot: &Value,
) -> Result<Value, Error> {
    let zh = zh.trim();
    if !valid_source(source) || !valid_zh(zh) {
        return Err(Error::Input("译名不能包含换行或竖线，且最多 120 字。"));
    }
    let mut data = current_overrides(store, root)
        .map_err(|_| Error::Input("已保存的专属译名不可读。"))?.into_owned();
    let (effect, parameter, en) = source;
    let key = AutoKind::Enum.scope_key(effect, parameter, en);
    if !VERIFIED_POPUP_KEYS.contains(&source) && !data.contains_key(&key)
        && !live_options(snapshot).any(|item| item == source) {
        return Err(Error::Input("未能确认此选项所属参数；当前构建无法采集 AE 下拉菜单。"));
    }
    if zh.is_empty() {
        data.remove(&key);
    } else {
        if data.len() >= 3000 && !data.contains_key(&key) {
            return Err(Error::Input("覆盖词条已达上限"));
        }
        data.insert(key, zh.to_owned());
    }
    store.save_scoped_popup_overrides(path, data)?;
    Ok(json!({ "message": "已保存到当前配置，尚未确认引擎读取。" }))
}

pub(crate) fn lock_history_row(
    store: &mut DictStore,
    path: &Path,
    batch: &str,
    kind: &str,
    (effect, parameter, en): OptionSource<'_>,
    zh: &str,
) -> Result<Value, Error> {
    let zh = zh.trim();
    if zh.is_empty() || !valid_zh(zh) {
        return Err(Error::Input("请输入 1–120 字的译名，译名不能包含竖线或换行。"));
    }
    let row = AutoRow::new(crate::auto_translation::auto_kind(kind), effect, parameter, en, zh);
    let ok = store.edit_auto_term(path, batch, row)?;
    Ok(json!({
        "ok": ok,
        "message": if ok { "已锁定此译名。" } else { "未找到该自动补译条目。" },
    }))
}

pub(crate) fn undo_history_batch(
    store: &mut DictStore,
    path: &Path,
    batch_id: &str,
) -> Result<Value, Error> {
    let revision = store.revision();
    let removed = store.undo_auto_batch(path, batch_id)?;
    let changed = store.revision() != revision;
    let message = if !changed {
        "这批补译已不在记录中。".to_owned()
    } else if removed == 0 {
        "已撤销此批，锁定译名已保留。".to_owned()
    } else {
        format!("已撤销 {removed} 条补译。")
    };
    Ok(json!({ "removed": removed, "message": message }))
}

pub(crate) fn current_overrides<'a>(store: &'a DictStore, root: &Path) -> Result<Cow<'a, LayerEntries>, Error> {
    match store.scoped_popup_overrides() {
        Some(entries) => Ok(Cow::Borrowed(entries)),
        None => Ok(Cow::Owned(crate::dictionary::legacy_popup_overrides(root)?.unwrap_or_default())),
    }
}

fn split_source(key: &str) -> Option<OptionSource<'_>> {
    let (effect, tail) = key.split_once(SEPARATOR)?;
    let (parameter, en) = tail.split_once(SEPARATOR)?;
    if en.contains(SEPARATOR) || effect.is_empty() || parameter.is_empty() || en.is_empty() {
        return None;
    }
    Some((effect, parameter, en))
}

pub(super) fn valid_field(value: &str, max: usize) -> bool {
    !value.is_empty() && value.chars().count() <= max && !value.contains(['\0', SEPARATOR, '\n', '\r'])
}

pub(super) fn english_label(value: &str, max: usize) -> bool {
    valid_field(value, max) && !value.contains('|') && value.bytes().any(|ch| ch.is_ascii_alphabetic())
        && !value.chars().any(|ch| matches!(ch, '\u{3400}'..='\u{9fff}'))
}

fn valid_source((effect, parameter, en): OptionSource<'_>) -> bool {
    [effect, parameter, en].into_iter().all(|field| valid_field(field, 256))
}

fn valid_zh(zh: &str) -> bool {
    zh.chars().count() <= 120 && !zh.contains(['|', SEPARATOR, '\0', '\n', '\r'])
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn save_option_checks_the_full_scope_for_live_and_stored_sources() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("store.json");
        let mut store = DictStore::load(&path).unwrap();
        let snapshot = json!({
            "popup_definitions": [{"effect":"A", "parameter":"mode", "options":[" Normal "]}],
            "scopes": [{"effect":"B", "parameter":"mode", "en":"Normal", "source":"paint"}]
        });
        for (effect, zh) in [("A", "普通"), ("B", "正常")] {
            save_effect_option(
                &mut store,
                &path,
                root.path(),
                (effect, "mode", "Normal"),
                zh,
                &snapshot,
            )
            .unwrap();
        }
        for key in [
            ("C", "mode", "Normal"),
            ("A", "other", "Normal"),
            ("A", "mode", "Other"),
        ] {
            assert!(
                save_effect_option(&mut store, &path, root.path(), key, "越界", &snapshot).is_err()
            );
        }
        save_effect_option(
            &mut store,
            &path,
            root.path(),
            ("A", "mode", "Normal"),
            "标准",
            &Value::Null,
        )
        .unwrap();
        let stored = DictStore::load(&path).unwrap();
        let options = effect_options(&stored, root.path(), false, &Value::Null);
        assert_eq!(options["options"].as_array().unwrap().len(), 2);
        assert_eq!(options["options"][0]["zh"], "标准");
        assert_eq!(options["options"][1]["zh"], "正常");
    }
}
