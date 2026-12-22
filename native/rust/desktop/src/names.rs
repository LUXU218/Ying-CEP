use std::{borrow::Cow, collections::{BTreeMap, BTreeSet, HashMap}};

use aelocalizer_core::inventory::{Inventory, NameOrigin, Plugin, PluginGroup};
use aelocalizer_dictionary::{Layer, Resolution};
use crate::{Error, NameQuery, Workbench};
use encoding_rs::GBK;
use serde::Serialize;
use serde_json::{Value, json};

pub(crate) struct BatchWrite<'a> {
    pub entries: Vec<(&'a str, &'a str)>,
    pub skipped: usize,
    pub unknown: usize,
    pub preview: Value,
}

pub(crate) fn batch_write<'a>(
    left: &'a str,
    right: &'a str,
    known: &BTreeSet<&'a str>,
) -> BatchWrite<'a> {
    let left: Vec<_> = left.lines().map(str::trim).filter(|line| !line.is_empty()).collect();
    let mut pairs = Vec::with_capacity(left.len());
    let mut ordered = Vec::new();
    let mut unknown = 0;
    for line in right.lines().map(str::trim).filter(|line| !line.is_empty()) {
        if let Some((en, zh)) = line.split_once('\t') {
            pairs.push((en.trim(), zh.trim()));
        } else if !contains_cjk(line) {
            unknown += 1;
        } else if let Some(pair) = explicit_pair(line, known).or_else(|| {
            // Probe only UTF-8 boundaries in this line, longest prefix first.
            line.char_indices().rev().find_map(|(end, _)| {
                let (name, rest) = line.split_at(end);
                if !known.contains(name) { return None; }
                let zh = rest.trim_matches(|c: char| c.is_whitespace() || "：:＝=·-—".contains(c));
                contains_cjk(zh).then_some((name, zh))
            })
        }) {
            pairs.push(pair);
        } else {
            ordered.push(line);
        }
    }
    let skipped = ordered.len().saturating_sub(left.len());
    let preview = json!({
        "left": left.len(),
        "pairs": pairs.len(),
        "pairsUnknown": pairs.iter().filter(|(en, _)| !known.contains(en)).count(),
        "zhMapped": ordered.len().min(left.len()),
        "zhSkipped": skipped,
        "unknown": unknown,
    });
    pairs.extend(left.into_iter().zip(ordered));
    BatchWrite { entries: pairs, skipped, unknown, preview }
}

fn explicit_pair<'a>(line: &'a str, known: &BTreeSet<&str>) -> Option<(&'a str, &'a str)> {
    [" = ", "＝", "：", ": "].into_iter().find_map(|separator| {
        let (en, zh) = line.split_once(separator)?;
        let en = en.trim();
        let zh = zh.trim();
        (!en.is_empty() && !contains_cjk(en) && contains_cjk(zh)
            && (known.is_empty() || known.contains(en))).then_some((en, zh))
    })
}

fn contains_cjk(text: &str) -> bool { text.chars().any(is_cjk) }

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct NameRow<'a> {
    en: &'a str,
    zh: &'a str,
    slot: usize,
    file: &'a str,
    path: Cow<'a, str>,
    vendor: &'a str,
    suite: &'a str,
    match_name: &'a str,
    locked: bool,
    extra_files: usize,
    name_verified: bool,
    status: &'static str,
    status_text: &'static str,
}

#[derive(Clone, Copy, Debug, Default, Serialize)]
pub struct NameStats {
    pub total: usize,
    pub ok: usize,
    pub empty: usize,
    pub long: usize,
    pub same: usize,
}

impl NameStats {
    pub fn summary(&self) -> String {
        format!(
            "{} 个效果名 · 已译 {} · 未译 {} · 超长 {}",
            self.total,
            self.ok + self.same,
            self.empty,
            self.long
        )
    }
}

pub(crate) struct Lookup<'a> {
    resolved: &'a BTreeMap<String, Resolution>,
    aliases: HashMap<String, Option<&'a Resolution>>,
}

impl<'a> Lookup<'a> {
    pub fn new(resolved: &'a BTreeMap<String, Resolution>) -> Self {
        let mut aliases = HashMap::with_capacity(resolved.len());
        for (key, row) in resolved {
            let normalized = key.trim().to_lowercase();
            if !normalized.is_empty() {
                aliases.entry(normalized).and_modify(|slot| *slot = None).or_insert(Some(row));
            }
        }
        Self { resolved, aliases }
    }

    fn source_key(&self, name: &str) -> Option<&'a str> {
        self.get(name).map(|row| row.key.as_str())
    }

    pub fn get(&self, name: &str) -> Option<&'a Resolution> {
        self.resolved.get(name).or_else(|| *self.aliases.get(&name.trim().to_lowercase())?)
    }
}

// Use the first verified file for display and the smallest verified slot for length checks.
struct Effect<'a> {
    group: &'a PluginGroup,
    file: &'a Plugin,
    slot: usize,
    extra_files: usize,
}

fn effects<'a>(inventory: &'a Inventory, suite: &str) -> BTreeMap<&'a str, Effect<'a>> {
    let mut entries = BTreeMap::new();
    for group in &inventory.groups {
        // 同名效果可能归属多个套件，必须先限定套件再合并同名文件。
        if !suite.is_empty() && suite_id(group) != suite { continue; }
        for file in &group.files {
            let en = file.display_name.trim();
            if en.is_empty() { continue; }
            let verified = file.name_origin == NameOrigin::Pipl;
            let slot = if verified { file.name_capacity.unwrap_or(0) } else { 0 };
            entries.entry(en).and_modify(|entry: &mut Effect| {
                if verified && entry.file.name_origin != NameOrigin::Pipl {
                    entry.file = file;
                    entry.group = group;
                }
                if entry.slot == 0 || (slot > 0 && slot < entry.slot) {
                    entry.slot = slot;
                }
                entry.extra_files += 1;
            }).or_insert(Effect { group, file, slot, extra_files: 0 });
        }
    }
    entries
}

fn name_rows<'a>(
    inventory: &'a Inventory, resolved: &'a BTreeMap<String, Resolution>, key: Option<&'a str>, suite: &str,
) -> impl Iterator<Item = NameRow<'a>> {
    let lookup = Lookup::new(resolved);
    effects(inventory, suite).into_iter().filter_map(move |(en, Effect { group, file, slot, extra_files })| {
        if key.is_some_and(|key| !key.eq_ignore_ascii_case(en)) { return None; }
        let resolution = lookup.get(en);
        let zh = resolution.map_or("", |row| row.zh.as_str());
        let status = status_of(en, zh, slot);
        Some(NameRow {
            en, zh, slot, extra_files,
            file: &file.file_name, path: file.path.to_string_lossy(),
            vendor: if group.vendor.is_empty() { &group.label } else { &group.vendor },
            suite: suite_of(group), match_name: &file.match_name,
            locked: resolution.is_some_and(|row| row.locked),
            name_verified: file.name_origin == NameOrigin::Pipl,
            status, status_text: status_text(status),
        })
    })
}

fn name_order(row: &NameRow<'_>) -> (String, String, String) {
    (row.vendor.to_lowercase(), row.suite.to_lowercase(), row.en.to_lowercase())
}

fn suite_of(group: &PluginGroup) -> &str {
    if group.builtin_adobe() { return "Adobe 内置"; }
    if group.vendor == "Sapphire" { return "Sapphire"; }
    let label = group.label.trim();
    let suite = match label.rsplit_once('(') {
        Some((suite, count)) if count.ends_with(')') && count.contains("个效果") => suite.trim(),
        _ => label,
    };
    if !suite.is_empty() { suite } else if !group.vendor.is_empty() { &group.vendor } else { "未分组" }
}

fn suite_id(group: &PluginGroup) -> String {
    match suite_of(group) {
        "Adobe 内置" | "Adobe 原生效果" => "adobe".into(),
        label => label.to_lowercase().split_whitespace().collect::<Vec<_>>().join("-"),
    }
}

pub fn status_of(en: &str, zh: &str, slot: usize) -> &'static str {
    let zh = zh.trim();
    if zh.is_empty() {
        "empty"
    } else if zh == en.trim() {
        "same"
    } else if slot > 0 && gbk_len(zh) > slot {
        "long"
    } else {
        "ok"
    }
}

fn status_text(status: &str) -> &'static str {
    match status {
        "ok" => "正常",
        "empty" => "未翻译",
        "long" => "超长",
        "same" => "同英文",
        _ => "",
    }
}

fn gbk_len(text: &str) -> usize {
    let (encoded, _, had_errors) = GBK.encode(text);
    if had_errors {
        usize::MAX
    } else {
        encoded.len()
    }
}

impl NameStats {
    fn add(&mut self, status: &str) {
        self.total += 1;
        match status {
            "ok" => self.ok += 1,
            "empty" => self.empty += 1,
            "long" => self.long += 1,
            "same" => self.same += 1,
            _ => {}
        }
    }
}

fn is_cjk(ch: char) -> bool {
    ('\u{4e00}'..='\u{9fff}').contains(&ch)
}

fn vendors(counts: BTreeMap<&str, usize>) -> Vec<Value> {
    let mut list: Vec<_> = counts.into_iter().collect();
    list.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| a.0.cmp(b.0)));
    list.into_iter().map(|(value, count)| json!({ "value": value, "count": count })).collect()
}

pub(super) fn known_names(inventory: Option<&Inventory>) -> BTreeSet<&str> {
    inventory.into_iter().flat_map(|inventory| &inventory.groups).flat_map(|group| &group.files)
        .map(|file| file.display_name.trim()).filter(|name| !name.is_empty()).collect()
}

impl Workbench {
    pub(super) fn names(&mut self, query: &NameQuery, only_zh: bool, vendor: &str) -> Result<Value, Error> {
        let inventory = self.inventory.as_ref().ok_or(Error::Input("请先扫描插件"))?;
        let suite = query.suite.as_deref().unwrap_or("").trim();
        let query = query.text.trim().to_lowercase();
        let mut stats = NameStats::default();
        let mut counts = BTreeMap::new();
        let mut suites = BTreeMap::<_, usize>::new();
        let mut filtered = Vec::new();
        for row in name_rows(inventory, self.dictionary.store()?.resolve(), None, suite) {
            stats.add(row.status);
            *counts.entry(row.vendor).or_default() += 1;
            if (vendor.is_empty() || row.vendor == vendor) && (!only_zh || contains_cjk(row.zh))
                && (query.is_empty() || row.en.to_lowercase().contains(&query) || row.zh.to_lowercase().contains(&query)) {
                *suites.entry(row.suite).or_default() += 1;
                filtered.push(row);
            }
        }
        filtered.sort_by_cached_key(name_order);
        Ok(json!({
            "rows": filtered, "stats": stats, "filtered": filtered.len(),
            "vendors": vendors(counts), "suites": suites, "nameStats": stats.summary(),
        }))
    }

    pub(super) fn name_stats(&mut self) -> String {
        let Some(inventory) = &self.inventory else { return String::new() };
        let store = match self.dictionary.store() {
            Ok(store) => store,
            Err(error) => {
                eprintln!("读取词典统计失败：{error}");
                return String::new();
            }
        };
        let lookup = Lookup::new(store.resolve());
        let mut stats = NameStats::default();
        for (en, effect) in effects(inventory, "") {
            let zh = lookup.get(en).map_or("", |row| row.zh.as_str());
            stats.add(status_of(en, zh, effect.slot));
        }
        stats.summary()
    }

    pub(super) fn save_name(&mut self, key: &str, zh: &str) -> Result<Value, Error> {
        let (key, zh) = (key.trim(), zh.trim());
        if key.is_empty() { return Err(Error::Input("缺少英文原名")); }
        self.dictionary.edit(|store| {
            let lookup = Lookup::new(store.resolve());
            let original = lookup.source_key(key).unwrap_or(key).to_owned();
            if zh.is_empty() {
                store.remove_user(&original);
            } else {
                let user = lookup.get(key).is_some_and(|row| matches!(row.layer, Layer::User | Layer::UserLocked));
                store.upsert_user(if user { &original } else { key }, zh, Some(true));
            }
            Ok(())
        })?;
        let text = if zh.is_empty() { "（恢复词典原值）" } else { zh };
        let row = match &self.inventory {
            Some(i) => name_rows(i, self.dictionary.store()?.resolve(), Some(key), "").min_by_key(name_order),
            None => None,
        };
        Ok(json!({ "message": format!("已保存：{key} → {text}"), "row": row }))
    }

    pub(super) fn batch_clear_names(&mut self, names: &[String]) -> Result<Value, Error> {
        if names.is_empty() { return Err(Error::Input("请先勾选要处理的效果名")); }
        let cleared = self.dictionary.edit(|store| {
            let lookup = Lookup::new(store.resolve());
            let keys: Vec<_> = names.iter()
                .map(|name| lookup.source_key(name).unwrap_or(name.trim()).to_owned()).collect();
            Ok(keys.iter().filter(|key| store.remove_user(key)).count())
        })?;
        let message = if cleared == 0 { "没有可清空的词条".into() } else { format!("已清空 {cleared} 条效果名") };
        Ok(json!({ "cleared": cleared, "message": message }))
    }

    pub(super) fn write_batch_names(&mut self, left: &str, right: &str) -> Result<Value, Error> {
        let batch = batch_write(left, right, &known_names(self.inventory.as_ref()));
        if batch.entries.is_empty() {
            return Err(Error::Input("请在右栏粘贴译名，每行一个"));
        }
        self.dictionary.edit(|store| {
            for &(en, zh) in &batch.entries {
                if zh.is_empty() {
                    let key = Lookup::new(store.resolve()).source_key(en).unwrap_or(en).to_owned();
                    store.remove_user(&key);
                } else {
                    store.upsert_user(en, zh, Some(true));
                }
            }
            Ok(())
        })?;
        let mut message = format!("已写入 {} 条", batch.entries.len());
        if batch.skipped > 0 {
            message.push_str(&format!(" · {} 行无对应原名", batch.skipped));
        }
        if batch.unknown > 0 {
            message.push_str(&format!(" · 未识别 {} 行", batch.unknown));
        }
        Ok(json!({ "message": message }))
    }

    pub(super) fn translate(&mut self, names: Vec<String>) -> Result<Value, Error> {
        if self.settings_ui.installing_update() {
            return Err(Error::Input("正在准备更新安装"));
        }
        let explicit = !names.is_empty();
        let names = if explicit { names } else { self.selected_names()? };
        let requested: BTreeSet<_> = names.iter().map(String::as_str).collect();
        let contexts = self.inventory.iter().flat_map(|inventory| effects(inventory, ""))
            .filter(|(en, _)| requested.contains(en))
            .map(|(en, effect)| (en.into(), aelocalizer_translation::TermContext {
                kind: "effect".into(),
                plugin: suite_of(effect.group).into(),
                gbk_bytes: (effect.slot > 0).then_some(effect.slot),
                ..Default::default()
            })).collect();
        self.translation.start(names, contexts, explicit, &mut self.dictionary)
    }

    fn selected_names(&mut self) -> Result<Vec<String>, Error> {
        let inventory = self.inventory.as_ref().ok_or(Error::Input("请先扫描插件"))?;
        let resolved = self.dictionary.store()?.resolve();
        let mut names = BTreeSet::new();
        for group in inventory.groups.iter().filter(|group| group.selected) {
            for file in group.files.iter().filter(|file| file.name_origin == NameOrigin::Pipl) {
                if resolved.get(&file.display_name).is_none_or(|row| {
                    row.zh.eq_ignore_ascii_case(&file.display_name) && !row.locked
                }) {
                    names.insert(&file.display_name);
                }
            }
        }
        Ok(names.into_iter().cloned().collect())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn names_filter_uses_coverage_suite_id_before_merging_duplicate_titles() {
        let dir = tempfile::tempdir().unwrap();
        let mut app = Workbench::with_installs(dir.path().into(), vec![], false);
        let group = |label: &str, folder: &str, names: &[&str]| PluginGroup {
            id: folder.into(), label: label.into(), vendor: label.into(),
            files: names.iter().map(|name| Plugin {
                path: dir.path().join("Plug-ins").join(folder).join(format!("{name}.aex")),
                display_name: name.to_string(), match_name: format!("{folder} {name}"),
                name_origin: NameOrigin::Pipl, ..Plugin::default()
            }).collect(),
            selected: true, channels: Default::default(),
        };
        let mut inventory = Inventory::from_plugins("2024", dir.path(), vec![]);
        inventory.groups = vec![
            group("Effects", "Effects", &["Glow", "Blur"]),
            group("Acme   FX (2 个效果)", "ThirdParty", &["Glow", "Lens"]),
            group("Sapphire", "Sapphire", &["S_Glow"]),
        ];
        app.inventory = Some(inventory);
        app.dictionary.save_word("Glow", "辉光").unwrap();
        let mut search = |request: Value| {
            let reply: Value = serde_json::from_str(&crate::execute(&mut app, &request.to_string())).unwrap();
            assert_eq!(reply["ok"], true, "{reply}");
            reply["data"].clone()
        };
        let native = search(json!({"command":"names", "suite":"adobe"}));
        assert_eq!(native["filtered"], 2);
        assert!(native["rows"].as_array().unwrap().iter().all(|row| row["suite"] == "Adobe 内置"));
        let plugin = search(json!({"command":"names", "suite":"acme-fx", "q":"辉光"}));
        assert_eq!(plugin["filtered"], 1);
        assert_eq!(plugin["rows"][0]["matchName"], "ThirdParty Glow");
        assert_eq!(search(json!({"command":"names", "suite":"sapphire", "query":"glow"}))["filtered"], 1);
        assert_eq!(search(json!({"command":"names", "suite":"acme"}))["filtered"], 0);
        let all = search(json!({"command":"names", "query":"glow"}));
        assert_eq!(all["filtered"], 2);
        assert_eq!(all, search(json!({"command":"names", "suite":"", "q":"glow"})));
    }
}
