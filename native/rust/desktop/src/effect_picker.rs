use std::{
    collections::{BTreeMap, BTreeSet},
    path::Path,
};

use aelocalizer_core::{
    effect_search::{Effect, Origin, Query, SearchIndex},
    inventory::Inventory,
};
use aelocalizer_dictionary::Resolution;
use aelocalizer_platform::hosts::{self, AeHost};
use serde_json::{Value, json};

use crate::{BridgeJob, Error, names::Lookup};

#[derive(Default)]
pub(crate) struct Picker {
    job: Option<Job>,
    session: Option<Session>,
    message: String,
    error: bool,
    applied: Option<String>,
}

struct Session {
    host: AeHost,
    result: Value,
    rows: Vec<Row>,
    index: SearchIndex,
}

struct Row {
    id: String,
    en: String,
    zh: String,
    category: String,
}

struct Job {
    request: BridgeJob,
    operation: Operation,
}

enum Operation {
    Open(AeHost, bool),
    Add(String),
    Remove,
}

impl Picker {
    pub fn open(&mut self, root: &Path) -> Result<(), Error> {
        let host = hosts::foreground().filter(|host| host.editor_visible)
            .ok_or(Error::Input("请在 AE 编辑窗口中使用快速找效果"))?;
        self.open_for_host(root, host, true)
    }

    pub fn open_for_host(&mut self, root: &Path, host: AeHost, foreground_only: bool) -> Result<(), Error> {
        self.dismiss();
        self.start(root, host.clone(), "effectSearch", json!({}), Operation::Open(host, foreground_only))
    }

    pub fn dismiss(&mut self) {
        *self = Self::default();
    }

    pub fn add(&mut self, root: &Path, id: &str) -> Result<(), Error> {
        let session = self.edit_session()?;
        if !session.rows.iter().any(|row| row.id == id) {
            return Err(Error::Input("找不到这个效果"));
        }
        let fields = edit_fields(session, json!([id]));
        self.start(root, session.host.clone(), "applyEffect", fields, Operation::Add(id.into()))
    }

    pub fn remove(&mut self, root: &Path, index: usize) -> Result<(), Error> {
        let session = self.edit_session()?;
        let rows = session.result["instances"].as_array().ok_or(Error::Input("找不到效果列表"))?;
        let selected = rows.get(index).ok_or(Error::Input("找不到这个效果"))?;
        let stack = rows.iter().filter(|row| row["layerIndex"] == selected["layerIndex"])
            .map(|row| json!({"matchName":row["matchName"],"name":row["name"]})).collect::<Vec<_>>();
        let fields = edit_fields(
            session,
            json!([{
                "layerIndex":selected["layerIndex"],"effectIndex":selected["effectIndex"],"stack":stack,
            }]),
        );
        self.start(root, session.host.clone(), "removeEffect", fields, Operation::Remove)
    }

    fn edit_session(&self) -> Result<&Session, Error> {
        self.session.as_ref().filter(|session| self.job.is_none() && selected_count(&session.result) > 0)
            .ok_or(Error::Input("请在 AE 中选中图层并重新打开快速找效果"))
    }

    fn start(&mut self, root: &Path, host: AeHost, action: &'static str, fields: Value, operation: Operation)
        -> Result<(), Error>
    {
        let foreground = matches!(&operation, Operation::Open(_, true));
        let request = BridgeJob::start(root, host, action, fields, foreground)?;
        self.job = Some(Job { request, operation });
        self.error = false;
        self.message = match action {
            "applyEffect" => "正在添加效果…",
            "removeEffect" => "正在删除效果…",
            _ => "正在读取 AE 效果…",
        }.into();
        Ok(())
    }

    pub fn poll(&mut self, inventory: Option<&Inventory>, words: &BTreeMap<String, Resolution>) {
        let Some(result) = self.job.as_ref().and_then(|j| j.request.poll("AE 脚本操作已中断")) else {
            return;
        };
        let job = self.job.take().unwrap();
        let mut result = match result {
            Ok(result) => result,
            Err(error) => {
                self.session = None;
                self.error = true;
                self.message = error.to_string();
                return;
            }
        };
        match job.operation {
            Operation::Open(host, _) => {
                let layers = selected_count(&result);
                self.message = if layers == 0 {
                    "请先在 AE 中选中图层，再重新打开快速找效果。".into()
                } else {
                    format!("已选中 {layers} 个图层")
                };
                match build_session(host, result, inventory, words) {
                    Ok(session) => self.session = Some(session),
                    Err(error) => {
                        self.error = true;
                        self.message = error.to_string();
                    }
                }
            }
            Operation::Add(id)
                if self.session.as_ref().is_some_and(|session| {
                    result["changed"] == selected_count(&session.result)
                }) =>
            {
                self.applied = Some(id);
                self.session = None;
            }
            Operation::Remove if result["changed"] == 1 && result["instances"].is_array() => {
                if let Some(session) = &mut self.session {
                    session.result["instances"] = result["instances"].take();
                }
                self.message = "已删除，可在 AE 中撤销".into();
            }
            _ => {
                self.session = None;
                self.error = true;
                self.message = "AE 未确认操作，请查看效果控件。".into();
            }
        }
    }

    pub fn view(
        &mut self,
        query: &str,
        selected: bool,
        favorites_only: bool,
        layer: bool,
        favorites: &[String],
        recent: &[String],
    ) -> Value {
        let results = self.session.as_ref().map(|session| {
            if layer {
                layer_results(session, query)
            } else {
                results(session, query, selected, favorites_only, favorites, recent)
            }
        }).unwrap_or_default();
        let mut view = json!({
            "busy":self.job.is_some(),"error":self.error,"status":self.message,
            "canApply":self.session.as_ref().is_some_and(|s| selected_count(&s.result) > 0) && self.job.is_none(),
            "applied":self.applied.take(),
        });
        view["results"] = Value::Array(results);
        view
    }
}

fn selected_count(result: &Value) -> usize {
    result["selectionSnapshot"]["layers"].as_array().map_or(0, Vec::len)
}

fn edit_fields(session: &Session, operations: Value) -> Value {
    json!({
        "projectToken":session.result["projectToken"],"selectionSnapshot":session.result["selectionSnapshot"],
        "operations":operations,
    })
}

fn key(text: &str) -> Vec<u8> { text.trim().to_lowercase().into_bytes() }

fn initials(text: &str) -> Vec<u8> {
    let mut prev: char = '\0';
    text.chars().filter_map(|ch| {
        let start = !prev.is_ascii_alphanumeric() || ch.is_ascii_uppercase() && prev.is_ascii_lowercase();
        prev = ch;
        (start && ch.is_ascii_alphanumeric()).then_some(ch.to_ascii_lowercase() as u8)
    }).collect()
}

#[derive(serde::Deserialize)]
pub struct CatalogEntry {
    #[serde(rename = "match")]
    pub id: String,
    pub en: String,
}

fn selected_ids<'a>(host: &AeHost, inventory: Option<&'a Inventory>) -> BTreeSet<&'a str> {
    inventory.filter(|inv| host.image.starts_with(&inv.ae_root)).into_iter()
        .flat_map(|inv| &inv.groups).filter(|group| group.selected).flat_map(|group| &group.files)
        .flat_map(|file| &file.match_names).map(String::as_str).collect()
}

fn translated_title(lookup: &Lookup<'_>, packaged: &crate::live_engine::Packaged, en: &str, id: &str) -> String {
    let builtin = &packaged.builtin;
    lookup.get(en).or_else(|| lookup.get(id)).map(|row| row.zh.clone())
        .or_else(|| builtin.get(en).cloned()).or_else(|| {
            en.strip_prefix("S_").and_then(|short| builtin.get(short)).map(|zh| format!("S_{zh}"))
        }).filter(|zh| zh != en).unwrap_or_default()
}

// CEP already owns the selection. Looking up titles must not create an editable desktop session.
pub(super) fn catalog(
    host: &AeHost, effects: &[CatalogEntry], inventory: Option<&Inventory>, words: &BTreeMap<String, Resolution>,
) -> Result<Value, Error> {
    let selected = selected_ids(host, inventory);
    let packaged = crate::live_engine::packaged()?;
    let lookup = Lookup::new(words);
    Ok(Value::Array(effects.iter().map(|row| json!({
        "match": row.id,
        "zh": translated_title(&lookup, packaged, &row.en, &row.id),
        "selected": selected.contains(row.id.as_str()),
    })).collect()))
}

fn build_session(
    host: AeHost,
    result: Value,
    inventory: Option<&Inventory>,
    words: &BTreeMap<String, Resolution>,
) -> Result<Session, Error> {
    let selected = selected_ids(&host, inventory);
    let packaged = crate::live_engine::packaged()?;
    let lookup = Lookup::new(words);
    let mut rows = Vec::new();
    let mut effects = Vec::new();
    let mut seen = BTreeSet::new();
    for effect in result["effects"].as_array().into_iter().flatten() {
        let (Some(id), Some(en), Some(category)) = (
            effect["matchName"].as_str(),
            effect["displayName"].as_str(),
            effect["category"].as_str(),
        ) else {
            continue;
        };
        if id.is_empty() || !seen.insert(id) { continue; }
        let zh = translated_title(&lookup, packaged, en, id);
        let names = [en, &zh, id].into_iter().filter(|name| !name.is_empty()).map(key)
            .collect::<Vec<_>>();
        let abbreviations = [en, id].into_iter().map(initials).filter(|key| !key.is_empty()).collect();
        effects.push(Effect {
            match_name: id.as_bytes().to_vec(),
            sort_name: key(en),
            selected: selected.contains(id),
            legacy: category.to_lowercase().contains("obsolete"),
            full_names: names.clone(),
            names,
            abbreviations,
            metadata: vec![key(category)],
        });
        rows.push(Row { id: id.into(), en: en.into(), zh, category: category.into() });
    }
    Ok(Session { host, result, rows, index: SearchIndex::new(effects) })
}

fn layer_results(session: &Session, query: &str) -> Vec<Value> {
    let query = query.trim().to_lowercase();
    session.result["instances"].as_array().into_iter().flatten().enumerate().filter_map(|(index, effect)| {
        let name = effect["name"].as_str()?;
        let other = session.rows.iter().find(|row| effect["matchName"] == row.id);
        let en = other.map_or("", |row| row.en.as_str());
        let zh = other.map_or("", |row| row.zh.as_str());
        if ![name, en, zh].iter().any(|value| value.to_lowercase().contains(&query)) { return None; }
        Some(json!({
            "instance":index, "zh":name, "en":if en == name { "" } else { en },
            "group":format!("图层 {} · {}",effect["layerIndex"],effect["layerName"].as_str().unwrap_or("")),
            "detail":format!("第 {} 个效果",effect["effectIndex"]),
        }))
    }).collect()
}

fn results(
    session: &Session,
    query: &str,
    selected: bool,
    favorites_only: bool,
    favorites: &[String],
    recent: &[String],
) -> Vec<Value> {
    let full_name = key(query);
    let tokens = query.split_whitespace().map(key).collect::<Vec<_>>();
    let ids = |keys: &[String]| {
        keys.iter().map(|id| id.as_bytes().to_vec()).collect::<Vec<_>>()
    };
    session.index.find(Query {
        full_name: &full_name, tokens: &tokens, selected_only: selected, favorites_only,
        favorites: &ids(favorites), recent: &ids(recent), limit: Some(100),
    }).into_iter().map(|(index, origin)| {
        let row = &session.rows[index];
        json!({"match":row.id,"en":row.en,"zh":row.zh,"detail":row.category,
            "favorite":favorites.contains(&row.id),"group":match origin {
                Origin::Favorite => "收藏", Origin::Recent => "最近使用", Origin::Search => "搜索结果",
            }})
    }).collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use aelocalizer_core::inventory::{Plugin, PluginGroup};

    #[test]
    fn cep_catalog_resolves_aliases_without_authorizing_an_edit() {
        let dir = tempfile::tempdir().unwrap();
        let mut app = crate::Workbench::with_installs(dir.path().into(), vec![], false);
        app.dictionary.save_word("Glow", "辉光").unwrap();
        let mut inventory = Inventory::from_plugins("2025", dir.path(), vec![]);
        inventory.groups.push(PluginGroup {
            id: "acme".into(), label: "Acme".into(), vendor: "Acme".into(), selected: true,
            channels: Default::default(), files: vec![Plugin {
                match_names: vec!["Acme Glow".into(), "Acme Glow 2".into()], ..Plugin::default()
            }],
        });
        app.inventory = Some(inventory);
        let lookup = json!({"command":"picker-catalog","effects":[
            {"match":"Other","en":"Glow"},{"match":"Acme Glow 2","en":"Glow"}
        ]}).to_string();
        let mut output = Vec::new();
        assert!(!crate::execute_into(&mut app, &lookup, &mut output));
        app.cep_host = Some(AeHost {
            image: dir.path().join("AfterFX.exe"), pid: 21, creation_time: 22, version: Some("25.5.0.4".into()),
            editor_visible: true, foreground: false,
        });
        assert!(crate::execute_into(&mut app, &lookup, &mut output));
        let reply: Value = serde_json::from_slice(&output).unwrap();
        assert_eq!(reply["data"], json!([
            {"match":"Other","zh":"辉光","selected":false},
            {"match":"Acme Glow 2","zh":"辉光","selected":true}
        ]));
        assert!(app.picker.job.is_none() && app.picker.session.is_none());
        assert!(app.picker.add(dir.path(), "Acme Glow 2").is_err());
    }
}
