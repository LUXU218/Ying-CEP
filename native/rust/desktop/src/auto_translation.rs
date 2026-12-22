use std::{
    borrow::Cow,
    collections::{BTreeMap, BTreeSet},
    fs,
    path::{Path, PathBuf},
    sync::{Arc, mpsc},
    time::{Duration, Instant},
};

use aelocalizer_dictionary::{AutoKind, AutoRow, DictStore};
use aelocalizer_platform::{bridge, hosts::AeHost, settings};
use aelocalizer_translation::{
    AiConfig, AutoTerm, AutoTranslationResult, CancellationToken, MenuDefinition,
    translate_automatic_terms, unfit_automatic_menu_terms,
};
use serde_json::{Value, json};

use crate::{
    BridgeJob, Error, capture, dictionary::Dictionary, live_engine, translation::{make_translator, validate}, worker,
};

const ENABLED_SETTING: &str = "translate_new_effects";

#[derive(Default)]
pub(crate) struct AutoTranslation {
    enabled: bool,
    session: Option<(AeHost, Arc<EffectScopes>)>,
    watch: Option<Watch>,
    job: Option<Job>,
    retry_after: Option<Instant>,
    service_blocked: bool,
    attempted: BTreeSet<String>,
    pending: Vec<(AutoTerm, String)>,
    status: String,
}

#[derive(Clone, Default, PartialEq, Eq)]
pub(crate) struct EffectScopes {
    pub titles: BTreeSet<String>,
    pub language: BTreeSet<String>,
    pub aliases: BTreeMap<String, String>,
}

impl EffectScopes {
    pub fn new(inventory: &aelocalizer_core::inventory::Inventory, cep: bool) -> Self {
        use live_engine::{channel_effects, EffectAliases};
        Self {
            titles: if cep {
                channel_effects(inventory, |g| g.channels.effect).into_iter().map(str::to_owned).collect()
            } else {
                BTreeSet::new()
            },
            language: channel_effects(inventory, |g| g.channels.language)
                .into_iter().map(str::to_owned).collect(),
            aliases: EffectAliases::from_inventory(inventory).canonical.into_iter()
                .map(|(short, full)| (short.into(), full.into())).collect(),
        }
    }

    pub fn is_empty(&self) -> bool { self.titles.is_empty() && self.language.is_empty() }

    fn runtime_filter<'a>(&'a self, effects: &'a BTreeSet<String>) -> BTreeSet<&'a str> {
        let aliases = self.aliases.iter()
            .filter_map(|(short, full)| effects.contains(full).then_some(short.as_str()));
        effects.iter().map(String::as_str).chain(aliases).collect()
    }

    fn bridge_filters(&self) -> Value { self.filters("effectFilter") }

    fn filters(&self, key: &str) -> Value {
        let titles = self.runtime_filter(&self.titles);
        let language = self.runtime_filter(&self.language);
        json!({(key):titles.union(&language).collect::<Vec<_>>(),
            "titleFilter":titles, "languageFilter":language, "effectAliases":self.aliases})
    }

    fn canonical_effect<'a>(&'a self, effect: &'a str) -> &'a str {
        self.aliases.get(effect).map_or(effect, String::as_str)
    }
}

struct Watch {
    token: String,
    lease: PathBuf,
    output: PathBuf,
    sequence: u64,
    updated: Instant,
    start: Option<BridgeJob>,
}

impl Drop for Watch {
    fn drop(&mut self) {
        self.start = None;
        for path in [&self.lease, &self.output] {
            if let Err(error) = fs::remove_file(path) && error.kind() != std::io::ErrorKind::NotFound {
                eprintln!("清理效果监听文件失败：{error}");
            }
        }
    }
}

struct Job {
    cancel: CancellationToken,
    output: mpsc::Receiver<Result<(AutoTranslationResult, Vec<MenuDefinition>), String>>,
    origin: &'static str,
}

impl Drop for Job {
    fn drop(&mut self) {
        self.cancel.cancel();
    }
}

impl AutoTranslation {
    pub fn new(saved: &serde_json::Map<String, Value>) -> Self {
        Self {
            enabled: saved.get(ENABLED_SETTING) == Some(&Value::Bool(true)),
            ..Self::default()
        }
    }

    pub fn enable(&mut self, root: &Path, enabled: bool) -> Result<(), Error> {
        if !settings::put(root, ENABLED_SETTING, json!(enabled)) {
            return Err(Error::Input("无法保存自动补译设置"));
        }
        self.enabled = enabled;
        self.reset();
        Ok(())
    }

    pub fn reset(&mut self) {
        self.session = None;
        self.watch = None;
        self.job = None;
        self.retry_after = None;
        self.attempted.clear();
        self.pending.clear();
        self.status.clear();
    }

    pub fn reconfigured(&mut self) {
        self.service_blocked = false;
        self.reset();
    }

    pub fn update_session(&mut self, session: Option<(AeHost, Arc<EffectScopes>)>) {
        let mut session = session.filter(|(_, scopes)| !scopes.is_empty());
        if let Some((host, scopes)) = &mut session {
            host.foreground = false;
            if self.session.as_ref().is_some_and(|(old, previous)| old == host && Arc::ptr_eq(previous, scopes)) {
                return;
            }
        }
        if self.session != session {
            self.reset();
            self.session = session;
        }
    }

    pub fn tracks_session(&self) -> bool { self.enabled || self.session.is_some() }

    pub fn is_running(&self) -> bool { self.job.is_some() }

    pub fn view(&self, available: bool) -> Value {
        let pending = self.pending.iter().map(|(term, reason)| json!({
            "kind": term.kind, "effect": term.effect, "parameter": term.parameter, "en": term.en, "reason": reason,
        })).collect();
        let status = if !self.status.is_empty() {
            self.status.as_str()
        } else if self.enabled && self.session.is_none() {
            "等待汉化引擎就绪，请为要补译的插件启用相应通道。"
        } else if self.enabled {
            "返回 AE 后开始识别当前合成中的效果。"
        } else {
            ""
        };
        let mut view = json!({
            "available": available, "enabled": self.enabled, "running": self.is_running(),
            "canRetry": !self.is_running() && !self.pending.is_empty(),
            "pending": null, "status": status,
        });
        view["pending"] = Value::Array(pending);
        view
    }

    pub fn tick(
        &mut self,
        root: &Path,
        dictionary: &mut Dictionary,
        resolve_config: impl FnOnce() -> AiConfig,
        diag: &Path,
    ) -> Result<bool, Error> {
        let changed = self.finish(dictionary)?;
        let Some((host, scopes)) = &self.session else { return Ok(changed) };
        if !self.enabled || self.retry_after.is_some_and(|at| Instant::now() < at) {
            return Ok(changed);
        }
        let Some(watch) = &mut self.watch else {
            if aelocalizer_platform::hosts::foreground().is_some_and(|front| {
                front.pid == host.pid && front.creation_time == host.creation_time
            }) {
                self.watch = Some(Watch::start(root, host, scopes)?);
                self.status = "正在连接 AE 的效果监听…".into();
            }
            return Ok(changed);
        };
        let report = match watch.poll() {
            Ok(Some(report)) if self.job.is_none() => report,
            Ok(_) => return Ok(changed),
            Err(error) => {
                self.watch = None;
                self.retry_after = Some(Instant::now() + Duration::from_secs(8));
                self.status = error;
                return Ok(changed);
            }
        };
        if report["state"] != "watching" {
            if self.pending.is_empty() {
                self.status = "等待 AE 打开可读取的合成。".into();
            }
            return Ok(changed);
        }
        let (mut terms, menus) = captured_terms(&report, menu_report(diag, host), scopes);
        terms.retain(|term| !self.attempted.contains(&row_key(term)));
        if !terms.is_empty() {
            let known = KnownTerms::from_store(dictionary.store()?, root)?;
            terms.retain(|term| known.missing(term, &menus));
        }
        if terms.iter().any(|term| term.kind == "effect") {
            let (local, remaining) = apply_title_rules(terms, verified_title_rules()?);
            terms = remaining;
            if !local.is_empty() {
                let rows = local.iter().map(|(term, zh)| auto_row(term, zh));
                let batch = dictionary.write(|store, path| Ok(store.save_auto_batch(path, rows, "监听当前合成")?))?;
                if let Some(batch) = batch {
                    self.status = format!("已补译 {} 个效果名。", batch.count);
                    return Ok(true);
                }
            }
        }
        if self.service_blocked { return Ok(changed); }
        if terms.is_empty() {
            if self.pending.is_empty() {
                self.status = "正在监听当前合成中的效果。".into();
            }
            return Ok(changed);
        }
        let config = resolve_config();
        if let Err(error) = validate(&config) {
            self.status = error.to_string();
            self.retry_after = Some(Instant::now() + Duration::from_secs(4));
            return Ok(changed);
        }
        let attempted: Vec<_> = terms.iter().map(row_key).collect();
        self.start(root, config, "监听当前合成", move |_| Ok((terms, menus)))?;
        self.attempted.extend(attempted);
        Ok(changed)
    }

    pub fn translate_now(
        &mut self,
        root: &Path,
        dictionary: &Dictionary,
        config: AiConfig,
        diag: &Path,
    ) -> Result<(), Error> {
        let (host, scopes) = self.session.clone().ok_or(Error::Input(
            "请先启动实时汉化，并为要补译的插件启用相应通道",
        ))?;
        if self.job.is_some() { return Err(Error::Input("补译正在进行")); }
        validate(&config)?;
        let path = dictionary.path.clone();
        let request_root = root.to_owned();
        let diag = diag.to_owned();
        self.start(root, config, "当前合成", move |cancel| {
            let mut fields = scopes.bridge_filters();
            fields["readScope"] = json!("composition");
            let report = bridge::request(&request_root, &host, "catalog", fields, false, || {
                cancel.is_cancelled()
            }).map_err(|error| error.to_string())?;
            let (terms, menus) = captured_terms(&report, menu_report(&diag, &host), &scopes);
            let store = DictStore::load(&path).map_err(|e| e.to_string())?;
            let keys = KnownTerms::from_store(&store, &request_root).map_err(|e| e.to_string())?;
            Ok((terms.into_iter().filter(|term| keys.missing(term, &menus)).collect(), menus))
        })?;
        self.service_blocked = false;
        Ok(())
    }

    fn start(
        &mut self,
        root: &Path,
        config: AiConfig,
        origin: &'static str,
        collect: impl FnOnce(&CancellationToken) -> Result<(Vec<AutoTerm>, Vec<MenuDefinition>), String>
        + Send
        + 'static,
    ) -> Result<(), Error> {
        let mut translator = make_translator(root, config)?;
        let title_rules = verified_title_rules()?;
        let cancel = translator.cancellation_token();
        let work_cancel = cancel.clone();
        let output = worker("aelocalizer-auto-translate", move || {
            let (terms, menus) = collect(&work_cancel)?;
            let (local, remaining) = apply_title_rules(terms, title_rules);
            let mut translated = translate_automatic_terms(&mut translator, &remaining, &menus, |_, _| {});
            translated.accepted.extend(local);
            Ok((translated, menus))
        })?;
        self.status = "正在补译当前合成中的缺词…".into();
        self.job = Some(Job { cancel, output, origin });
        Ok(())
    }

    fn finish(&mut self, dictionary: &mut Dictionary) -> Result<bool, Error> {
        let Some(job) = self.job.as_ref() else { return Ok(false); };
        let Some(result) = crate::poll_worker(&job.output, || "补译任务已中断".into()) else { return Ok(false) };
        let origin = job.origin;
        self.job = None;
        let (mut result, menus) = match result {
            Ok(result) => result,
            Err(error) => {
                self.status = error;
                return Ok(false);
            }
        };
        self.service_blocked |= result.blocking_status != 0;
        let (store, path) = dictionary.open()?;
        let root = path.parent().ok_or(Error::Input("找不到当前数据目录"))?;
        let keys = KnownTerms::from_store(store, root)?;
        result.accepted.retain(|(term, _)| keys.missing(term, &menus));
        let unfit = if menus.is_empty() || !result.accepted.iter().any(|(term, _)| term.kind == "enum") {
            BTreeSet::new()
        } else {
            let words = keys.menu_words(&menus);
            unfit_automatic_menu_terms(&menus, &result.accepted, &words).into_iter().map(row_key).collect()
        };
        let mut accepted = Vec::with_capacity(result.accepted.len());
        let mut contextual = BTreeSet::new();
        let mut touched: BTreeSet<_> = result.pending.iter().map(|(term, _)| row_key(term)).collect();
        for (term, zh) in result.accepted {
            let key = row_key(&term);
            if unfit.contains(&key) {
                result.pending.push((term, "下拉译名超出当前 AE 的可用容量".into()));
            } else {
                if term.kind == "enum" && menus.iter().any(|menu| menu.requires_scoped_translation(&term)) {
                    contextual.insert(key.clone());
                }
                accepted.push(AutoRow {
                    kind: auto_kind(&term.kind), effect: term.effect, parameter: term.parameter, en: term.en, zh,
                });
            }
            touched.insert(key);
        }
        let saved = dictionary.write(|store, path| {
            Ok(store.save_auto_batch_with_context(path, accepted, origin, &contextual)?.map_or(0, |batch| batch.count))
        })?;
        self.pending.retain(|(term, _)| !touched.contains(&row_key(term)));
        self.pending.extend(result.pending);
        self.status = if !result.message.is_empty() {
            format!("补译已保存 {saved} 条。{}", result.message)
        } else if saved > 0 || !self.pending.is_empty() {
            format!("补译已保存 {saved} 条，{} 条待处理。", self.pending.len())
        } else {
            "当前合成没有可补译的缺词。".into()
        };
        Ok(saved > 0)
    }
}

fn apply_title_rules(
    terms: Vec<AutoTerm>,
    rules: &BTreeMap<String, String>,
) -> (Vec<(AutoTerm, String)>, Vec<AutoTerm>) {
    let mut local = Vec::new();
    let mut remaining = Vec::new();
    for term in terms {
        if term.kind == "effect" && let Some(zh) = rules.get(&row_key(&term)) {
            local.push((term, zh.clone()));
        } else {
            remaining.push(term);
        }
    }
    (local, remaining)
}

fn verified_title_rules() -> Result<&'static BTreeMap<String, String>, Error> {
    Ok(&live_engine::packaged()?.scoped_titles)
}

impl Watch {
    fn start(root: &Path, host: &AeHost, scopes: &EffectScopes) -> Result<Self, Error> {
        let dir = root.join("auto-watch");
        fs::create_dir_all(&dir)?;
        let token = uuid::Uuid::new_v4().simple().to_string();
        let lease = dir.join(format!("{token}.lease"));
        let output = dir.join(format!("{token}.json"));
        fs::write(&lease, [])?;
        let mut watch = Self { token, lease, output, sequence: 0, updated: Instant::now(), start: None };
        let mut fields = scopes.filters("effects");
        fields["token"] = json!(watch.token);
        fields["lease"] = json!(bridge::bridge_path(&watch.lease));
        fields["output"] = json!(bridge::bridge_path(&watch.output));
        fields["includeExisting"] = json!(true);
        watch.start = Some(BridgeJob::start(root, host.clone(), "watchEffects", json!({"watch": fields}), true)?);
        Ok(watch)
    }

    fn poll(&mut self) -> Result<Option<Value>, String> {
        fs::write(&self.lease, []).map_err(|error| error.to_string())?;
        if let Some(start) = &self.start {
            let Some(reply) = start.poll("效果监听启动已中断") else { return Ok(None) };
            reply.map_err(|error| error.to_string())?;
            self.start = None;
            self.updated = Instant::now();
        }
        if let Some(report) = read_report(&self.output)
            && report["token"].as_str() == Some(&self.token) && let Some(sequence) = report["sequence"]
                .as_u64().filter(|seq| *seq >= self.sequence) {
            if sequence > self.sequence {
                self.updated = Instant::now();
                self.sequence = sequence;
            }
            if self.updated.elapsed() < Duration::from_secs(12) { return Ok(Some(report)); }
        }
        if self.updated.elapsed() >= Duration::from_secs(12) {
            return Err("AE 暂未返回监听结果，稍后重新连接。".into());
        }
        Ok(None)
    }
}

pub(super) fn auto_kind(kind: &str) -> AutoKind {
    match kind {
        "enum" => AutoKind::Enum,
        "checkbox" => AutoKind::Checkbox,
        "effect" => AutoKind::Effect,
        _ => AutoKind::Param,
    }
}

fn auto_row(term: &AutoTerm, zh: &str) -> AutoRow {
    AutoRow::new(auto_kind(&term.kind), &term.effect, &term.parameter, &term.en, zh)
}

fn row_key(term: &AutoTerm) -> String {
    auto_kind(&term.kind).scope_key(&term.effect, &term.parameter, &term.en)
}

struct KnownTerms<'a> {
    store: &'a DictStore,
    scopes: BTreeMap<Cow<'a, str>, &'a str>,
    overrides: Cow<'a, aelocalizer_dictionary::LayerEntries>,
    package: &'static live_engine::Packaged,
}

impl<'a> KnownTerms<'a> {
    fn from_store(store: &'a DictStore, root: &Path) -> Result<Self, Error> {
        Ok(Self {
            store,
            scopes: store.scoped_terms(None).map(|(key, zh, _)| (key, zh)).collect(),
            overrides: crate::capture::current_overrides(store, root)?,
            package: live_engine::packaged()?,
        })
    }

    fn missing(&self, term: &AutoTerm, menus: &[MenuDefinition]) -> bool {
        let key = row_key(term);
        let translated = |key: &str| self.store.lookup(key).is_some_and(|row| !row.zh.is_empty());
        if self.scopes.contains_key(key.as_str()) || translated(&key)
            || self.package.language.contains_key(&key)
            || self.overrides.get(&key).is_some_and(|zh| !zh.is_empty()) {
            return false;
        }
        if self.store.include_packaged_effect_names() && term.kind == "effect"
            && (self.package.titles.contains_key(&term.en) || self.package.scoped_titles.contains_key(&key))
        {
            return false;
        }
        !translated(&term.en) || (term.kind == "enum" && menus.iter().any(|m| m.requires_scoped_translation(term)))
    }

    // Capacity checks only consult labels of the current menus. Preserve runtime layer precedence.
    fn menu_words(&self, menus: &[MenuDefinition]) -> BTreeMap<String, String> {
        let mut words = BTreeMap::new();
        for menu in menus.iter().filter(|menu| !menu.display_only) {
            for name in menu.options.iter().map(|s| s.trim()).filter(|name| !name.is_empty()) {
                let scope = AutoKind::Enum.scope_key(&menu.effect, &menu.parameter, name);
                for key in [scope.as_str(), name] {
                    let zh = self.overrides.get(key).map(String::as_str)
                        .or_else(|| self.scopes.get(key).copied().filter(|_| key.matches('\x1f').count() == 2))
                        .or_else(|| self.package.language.get(key).map(String::as_str))
                        .or_else(|| self.store.lookup(key).map(|row| row.zh.as_str()));
                    if let Some(zh) = zh { words.insert(key.into(), zh.into()); }
                }
            }
        }
        words
    }
}

// A missing report is normal until AE publishes its first sample.
fn read_report(path: &Path) -> Option<Value> {
    let bytes = match fs::read(path) {
        Ok(bytes) => bytes,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return None,
        Err(e) => {
            eprintln!("无法读取 AE 监听报告：{e}");
            return None;
        }
    };
    serde_json::from_slice(&bytes).inspect_err(|e| eprintln!("无法解析 AE 监听报告：{e}")).ok()
}

pub(crate) fn menu_report(path: &Path, host: &AeHost) -> Value {
    let Some(report) = read_report(path) else { return Value::Null; };
    let target = &report["host"];
    if target["pid"] == host.pid && target["ctime"] == host.creation_time
        && target["image"].as_str().is_some_and(|image| {
            image.replace('\\', "/").eq_ignore_ascii_case(&bridge::bridge_path(&host.image))
        }) {
        report
    } else {
        Value::Null
    }
}

fn valid_identity(value: &str) -> bool {
    capture::valid_field(value, 256) && !value.contains('|')
}

fn good_label(value: &str) -> bool {
    !value.starts_with('#') && value.chars().nth(1).is_some() && capture::english_label(value, 120)
}

fn canonical_parameter(raw_effect: &str, effect: &str, parameter: &str) -> String {
    match parameter.strip_prefix(raw_effect) {
        Some(suffix) if raw_effect != effect && suffix.starts_with('-') => {
            format!("{effect}{suffix}")
        }
        _ => parameter.to_owned(),
    }
}

pub(crate) fn canonicalize_menu_report(snapshot: &mut Value, canonical: impl Fn(&str) -> Option<String>) {
    for field in ["rows", "scopes", "popup_definitions"] {
        for row in snapshot.get_mut(field).and_then(Value::as_array_mut).into_iter().flatten() {
            if let Some(raw_effect) = row["effect"].as_str() && let Some(effect) = canonical(raw_effect)
                && let Some(parameter) = row["parameter"].as_str() {
                row["parameter"] = Value::String(canonical_parameter(raw_effect, &effect, parameter));
                row["effect"] = Value::String(effect);
            }
        }
    }
}

fn captured_terms(
    payload: &Value,
    mut snapshot: Value,
    scopes: &EffectScopes,
) -> (Vec<AutoTerm>, Vec<MenuDefinition>) {
    canonicalize_menu_report(&mut snapshot, |effect| scopes.aliases.get(effect).cloned());
    let list = |key| payload[key].as_array().into_iter().flatten();
    let mut terms = BTreeMap::new();
    let mut observed: BTreeMap<&str, BTreeSet<String>> = list("observedEffects").filter_map(Value::as_str)
        .map(|effect| scopes.canonical_effect(effect)).filter(|effect| scopes.language.contains(*effect))
        .map(|effect| (effect, BTreeSet::new())).collect();
    let mut add = |kind: &str, effect: &str, parameter: &str, en: &str, display_verified: bool| {
        let en = en.trim();
        let selected = if kind == "effect" { &scopes.titles } else { &scopes.language };
        if selected.contains(effect) && valid_identity(effect) && valid_identity(parameter) && good_label(en) {
            let term = AutoTerm {
                kind: kind.into(),
                effect: effect.into(),
                parameter: parameter.into(),
                en: en.into(),
                display_verified,
            };
            terms.insert(row_key(&term), term);
        }
    };
    for row in list("effectTitles") {
        if let (Some(effect), Some(en)) = (row["matchName"].as_str(), row["name"].as_str()) {
            add("effect", scopes.canonical_effect(effect), "name", en, true);
        }
    }
    for row in list("parameters") {
        let Some(en) = row["name"].as_str() else { continue; };
        let Some([raw_effect, parameter]) = row["id"].as_str()
            .and_then(|id| serde_json::from_str::<[String; 2]>(id).ok())
        else { continue; };
        let Some(effect) = scopes.language.get(scopes.canonical_effect(&raw_effect)) else { continue };
        let parameter = canonical_parameter(&raw_effect, effect, &parameter);
        if !valid_identity(&parameter) { continue; }
        add("param", effect, &parameter, en, false);
        observed.entry(effect).or_default().insert(parameter);
    }
    let definitions = snapshot.get_mut("popup_definitions").and_then(Value::as_array_mut)
        .map(std::mem::take).unwrap_or_default();
    let mut painted = BTreeSet::new();
    for row in snapshot["rows"].as_array().into_iter().flatten() {
        if let (Some(kind @ ("param" | "checkbox")), Some(effect), Some(parameter), Some(en)) = (
            row["kind"].as_str(),
            row["effect"].as_str(),
            row["parameter"].as_str(),
            row["en"].as_str(),
        ) && observed.contains_key(effect) && row["painted"] == true {
            painted.insert((effect, parameter));
            add(kind, effect, parameter, en, true);
        }
    }
    let mut menus = Vec::with_capacity(definitions.len());
    for definition in definitions {
        let mut menu = match serde_json::from_value::<MenuDefinition>(definition) {
            Ok(menu) => menu,
            Err(error) => {
                eprintln!("AE 下拉菜单定义无效：{error}");
                continue;
            }
        };
        let Some(parameters) = observed.get(menu.effect.as_str()) else { continue };
        if !valid_identity(&menu.parameter) || menu.options.len() < 2 || menu.capacity == 0
            || !matches!(menu.encoding.as_str(), "gbk" | "mbcs" | "utf8" | "utf-8")
            || menu.options.iter().any(|option| option.contains(['|', '\0'])) {
            continue;
        }
        // Native-only presets need translation in the context of their sibling options.
        menu.contextual = !parameters.contains(&menu.parameter);
        for en in &menu.options {
            add("enum", &menu.effect, &menu.parameter, en, menu.display_only);
        }
        menus.push(menu);
    }
    for row in snapshot["scopes"].as_array().into_iter().flatten() {
        if let (Some(effect), Some(parameter), Some(en)) = (
            row["effect"].as_str(),
            row["parameter"].as_str(),
            row["en"].as_str(),
        ) && (painted.contains(&(effect, parameter)) || observed.get(effect).is_some_and(|params| params.contains(parameter)))
            && row["source"] == "paint" {
            add("enum", effect, parameter, en, true);
        }
    }
    (terms.into_values().collect(), menus)
}

#[cfg(test)]
mod tests {
    use super::*;
    use aelocalizer_core::inventory::Inventory;

    #[test]
    fn supplement_applies_ignite_title_rules_and_keeps_parameters_independent() {
        let capture = json!({
            "effectTitles": [
                {"matchName":"com.FXHOME.HitFilm.CustomGray","name":"Custom Gray"},
                {"matchName":"com.FXHOME.HitFilm.WireRemoval","name":"Wire Removal"},
                {"matchName":"com.FXHOME.HitFilm.GlowDarks","name":"Glow Darks"},
                {"matchName":"Other.CustomGray","name":"Custom Gray"},
                {"matchName":"S_Rain","name":"Rain"},
            ],
            "parameters": [
                {"id":"[\"S_Rain\",\"S_Rain-0001\"]","name":"Density"},
                {"id":"[\"com.FXHOME.HitFilm.CustomGray\",\"Gray-0001\"]","name":"Preset"},
            ]
        });
        let scopes = EffectScopes {
            titles: BTreeSet::from([
                "com.FXHOME.HitFilm.CustomGray".into(),
                "com.FXHOME.HitFilm.WireRemoval".into(),
                "com.FXHOME.HitFilm.GlowDarks".into(),
                "Other.CustomGray".into(),
            ]),
            language: BTreeSet::from(["S_Rain".into()]),
            ..EffectScopes::default()
        };
        let (terms, _) = captured_terms(&capture, Value::Null, &scopes);
        let temp = tempfile::tempdir().unwrap();
        let mut store =
            DictStore::from_snapshot(json!({"include_packaged_effect_names": false})).unwrap();
        let known = KnownTerms::from_store(&store, temp.path()).unwrap();
        assert_eq!(terms.len(), 5);
        assert!(terms.iter().all(|term| known.missing(term, &[])));

        let rules: BTreeMap<_, _> = crate::live_engine::packaged_scoped_titles()
            .unwrap()
            .map(|row| (row.scope_key(), row.zh))
            .collect();
        let (local, remaining) = apply_title_rules(terms, &rules);
        assert_eq!(local.len(), 3);
        assert!(
            remaining
                .iter()
                .any(|term| term.effect == "Other.CustomGray")
        );
        let param = remaining.iter().find(|term| term.kind == "param").unwrap();
        assert_eq!(param.en, "Density");

        let path = temp.path().join("store.json");
        let rows = local
            .iter()
            .map(|(term, zh)| auto_row(term, zh))
            .chain([auto_row(param, "密度")]);
        let batch = store
            .save_auto_batch(&path, rows, "当前合成")
            .unwrap()
            .unwrap();
        let mut restored = DictStore::load(&path).unwrap();
        let inventory = Inventory::from_plugins("2026", temp.path(), Vec::new());
        crate::live_engine::publish(temp.path(), &inventory, &restored).unwrap();
        let payload: Value = serde_json::from_slice(
            &fs::read(temp.path().join("engine_dict/extra_overrides.json")).unwrap(),
        )
        .unwrap();
        assert!(!restored.include_packaged_effect_names());
        let saved = KnownTerms::from_store(&restored, temp.path()).unwrap();
        for (term, zh) in local {
            let key = row_key(&term);
            assert!(!saved.missing(&term, &[]));
            assert_eq!(payload["\u{1f}effect_titles"]["translations"][&key], zh);
            assert!(payload.get(&key).is_none());
        }
        assert_eq!(payload[row_key(param)], "密度");
        assert_eq!(restored.undo_auto_batch(&path, &batch.id).unwrap(), 4);
        assert!(restored.auto_title_entries().is_empty());
    }

    #[test]
    fn live_menu_terms_keep_the_observed_effect_and_parameter_scope() {
        let capture = json!({
            "observedEffects":["S_Shake","Unchecked"],
            "parameters":[
                {"id":"[\"S_Shake\",\"S_Shake-0001\"]","name":"Amplitude"},
                {"id":"[\"Unchecked\",\"Unchecked-0001\"]","name":"Intensity"},
            ],
        });
        let snapshot = json!({
            "popup_definitions":[
                {"effect":"S_Shake","parameter":"S_Shake-0001","options":["Union","Center"],
                    "encoding":"utf8","capacity":16,"display_only":true},
                {"effect":"Unchecked","parameter":"Unchecked-0001","options":["Union","Center"],
                    "encoding":"utf8","capacity":16,"display_only":true},
            ]
        });
        let scopes = EffectScopes {
            language: BTreeSet::from(["S_Shake".into()]),
            ..EffectScopes::default()
        };
        let (terms, menus) = captured_terms(&capture, snapshot, &scopes);
        assert_eq!(menus.len(), 1);
        assert_eq!(terms.len(), 3);
        assert!(terms.iter().all(|term| term.effect == "S_Shake"));
        assert!(
            terms
                .iter()
                .any(|term| term.en == "Union" && term.kind == "enum")
        );
    }

    #[test]
    fn native_preset_menu_can_be_translated_without_a_scripted_parameter() {
        let hue_shift = "com.FXHOME.HitFilm.HueShift";
        let preset = "com.FXHOME.HitFilm.HueShift-1985";
        let options = [
            "Preset",
            "60 Yellow",
            "120 Green",
            "180 Cyan",
            "240 Blue",
            "310 Magenta",
            "Party Hard (Animated)",
        ];
        let capture = json!({"observedEffects":[hue_shift, "Disabled"]});
        let diagnostics = json!({
            "popup_definitions":[
                {"effect":hue_shift,"parameter":preset,"options":options,
                    "encoding":"utf8","capacity":79,"display_only":true},
                {"effect":hue_shift,"parameter":"InvalidMenu","options":["Small","Large"],
                    "encoding":"unverified","capacity":20,"display_only":false},
                {"effect":"OffComp","parameter":"PresetId","options":["Morning","Evening"],
                    "encoding":"utf8","capacity":20,"display_only":true},
                {"effect":"Disabled","parameter":"PresetId","options":["Near","Far"],
                    "encoding":"utf8","capacity":20,"display_only":true}
            ]
        });
        let scopes = EffectScopes {
            language: BTreeSet::from([hue_shift.into(), "OffComp".into()]),
            ..EffectScopes::default()
        };
        let (terms, menus) = captured_terms(&capture, diagnostics, &scopes);
        assert_eq!(menus.len(), 1);
        assert_eq!(menus[0].parameter, preset);
        assert_eq!(terms.len(), options.len());
        assert!(terms.iter().all(|term| {
            term.effect == hue_shift
                && term.parameter == preset
                && term.kind == "enum"
                && term.display_verified
                && options.contains(&term.en.as_str())
        }));

        let translations = BTreeMap::from([
            ("Preset", "预设"),
            ("60 Yellow", "60 黄色"),
            ("120 Green", "120 绿色"),
            ("180 Cyan", "180 青色"),
            ("240 Blue", "240 蓝色"),
            ("310 Magenta", "310 洋红"),
            ("Party Hard (Animated)", "尽情狂欢（动态预设）"),
        ]);
        let accepted = terms
            .into_iter()
            .map(|term| {
                let zh = translations[term.en.as_str()].to_owned();
                (term, zh)
            })
            .collect::<Vec<_>>();
        let expected: BTreeMap<_, _> = accepted
            .iter()
            .map(|(term, zh)| (row_key(term), zh.clone()))
            .collect();
        assert!(!menus[0].fits(&expected));

        let temp = tempfile::tempdir().unwrap();
        let mut dictionary = Dictionary::new(temp.path());
        let (send, output) = mpsc::channel();
        send.send(Ok((
            AutoTranslationResult {
                accepted,
                ..Default::default()
            },
            menus,
        )))
        .unwrap();
        let mut auto = AutoTranslation {
            job: Some(Job {
                cancel: CancellationToken::default(),
                output,
                origin: "监听当前合成",
            }),
            ..AutoTranslation::default()
        };
        assert!(auto.finish(&mut dictionary).unwrap());
        assert_eq!(
            DictStore::load(&dictionary.path)
                .unwrap()
                .auto_popup_entries(),
            expected
        );
    }

    #[test]
    fn legacy_native_menus_use_context_despite_generic_words_and_keep_slot_limits() {
        use aelocalizer_translation::{
            HttpRequest, HttpResponse, Translator, Transport, TransportError,
        };
        use std::sync::{
            Arc,
            atomic::{AtomicBool, Ordering},
        };

        const CRUSH: &str = "com.FXHOME.HitFilm.CrushBW";
        const DAY: &str = "com.FXHOME.HitFilm.DayForNight";
        const DAY_OPTIONS: [&str; 4] = ["Preset", "Heavy Blue", "Natural Light", "Sunrise"];
        fn definition(effect: &str, options: &[&str], capacity: usize) -> Value {
            json!({"effect":effect,"parameter":format!("{effect}-1985"),"options":options,
                "encoding":"mbcs","capacity":capacity,"display_only":false})
        }
        #[derive(Default)]
        struct Model(AtomicBool);
        impl Transport for Model {
            fn post(&self, request: &HttpRequest) -> Result<HttpResponse, TransportError> {
                let body: Value =
                    serde_json::from_str(request.body["messages"][3]["content"].as_str().unwrap())
                        .unwrap();
                let entries: Vec<_> = body["items"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .map(|item| {
                        let en = item["en"].as_str().unwrap();
                        let zh = match en {
                            "Preset" => "预设",
                            "Heavy Blue" => "深蓝",
                            "High Contrast" => "高对比度",
                            "Intensify Blacks" => "加深黑场",
                            "Overblown" => "过曝",
                            "Natural Light" => {
                                assert_eq!(item["effect"], DAY);
                                assert_eq!(item["menu_options"], json!(DAY_OPTIONS));
                                assert_eq!(item["menu_encoding"], "mbcs");
                                assert_eq!(item["menu_capacity_bytes"], 40);
                                self.0.store(true, Ordering::Relaxed);
                                "自然光"
                            }
                            "Dry" => "完全干声",
                            "Wet" => "全部混响",
                            _ => panic!("unexpected model input {en}"),
                        };
                        json!({"en":en,"zh":zh})
                    })
                    .collect();
                Ok(HttpResponse {
                    status: 200,
                    body: serde_json::to_vec(&json!({
                        "choices":[{"index":0,"message":{"role":"assistant","content":json!(entries).to_string()},
                            "finish_reason":"stop"}],
                        "usage":{"prompt_tokens":0,"completion_tokens":0,"total_tokens":0}
                    })).unwrap(),
                })
            }
        }

        let temp = tempfile::tempdir().unwrap();
        let mut dictionary = Dictionary::new(temp.path());
        let saved_path = dictionary.path.clone();
        let sunrise = format!("{DAY}\u{1f}{DAY}-1985\u{1f}Sunrise");
        let store = dictionary.store().unwrap();
        store.upsert_user("Light", "灯光", None);
        store.upsert_user("Natural Light", "自然亮度", None);
        store.set_scoped_popup_overrides(Some(BTreeMap::from([(sunrise.clone(), "晨曦".into())])));
        store.save(&saved_path).unwrap();

        let scopes = EffectScopes {
            language: [CRUSH, DAY, "Tight", "OffComp"]
                .iter()
                .map(|id| (*id).into())
                .collect(),
            ..EffectScopes::default()
        };
        let payload = json!({"observedEffects":[CRUSH, DAY, "Tight", "Unchecked"]});
        let snapshot = json!({"popup_definitions":[
            definition(CRUSH, &["Preset","Heavy","High Contrast","Intensify Blacks",
                "Light","Medium","Overblown"], 67),
            definition(DAY, &DAY_OPTIONS, 40),
            definition("Tight", &["Preset","Dry","Wet"], 16),
            definition("OffComp", &["Preset","Near","Far"], 28),
            definition("Unchecked", &["Preset","Local","Global"], 28)
        ]});
        let (terms, menus) = captured_terms(&payload, snapshot, &scopes);
        assert_eq!(menus.len(), 3);
        assert!(
            menus
                .iter()
                .all(|menu| menu.contextual && !menu.display_only)
        );
        let known = KnownTerms::from_store(store, temp.path()).unwrap();
        let terms: Vec<_> = terms
            .into_iter()
            .filter(|term| known.missing(term, &menus))
            .collect();
        assert!(terms.iter().any(|term| term.en == "Light"));
        assert!(terms.iter().any(|term| term.en == "Natural Light"));
        assert!(!terms.iter().any(|term| term.en == "Sunrise"));
        let model = Arc::new(Model::default());
        let mut translator = Translator::with_transport(
            AiConfig {
                provider: "ollama".into(),
                ..AiConfig::default()
            },
            model.clone(),
        );
        let result = translate_automatic_terms(&mut translator, &terms, &menus, |_, _| {});
        assert!(model.0.load(Ordering::Relaxed));
        let (send, output) = mpsc::channel();
        send.send(Ok((result, menus))).unwrap();
        let mut auto = AutoTranslation {
            job: Some(Job {
                cancel: CancellationToken::default(),
                output,
                origin: "监听当前合成",
            }),
            ..AutoTranslation::default()
        };
        assert!(auto.finish(&mut dictionary).unwrap());
        assert!(
            auto.pending
                .iter()
                .any(|(term, reason)| term.effect == "Tight" && reason.contains("容量"))
        );
        let store = DictStore::load(&saved_path).unwrap();
        let words = store.auto_popup_entries();
        assert_eq!(
            words[&format!("{CRUSH}\u{1f}{CRUSH}-1985\u{1f}Light")],
            "轻度"
        );
        assert_eq!(
            words[&format!("{DAY}\u{1f}{DAY}-1985\u{1f}Natural Light")],
            "自然光"
        );
        assert_eq!(store.lookup("Light").unwrap().zh, "灯光");
        assert_eq!(store.lookup("Natural Light").unwrap().zh, "自然亮度");
        assert_eq!(store.scoped_popup_overrides().unwrap()[&sunrise], "晨曦");
        assert!(!words.keys().any(|key| key.starts_with("Tight\u{1f}")));
    }

    #[test]
    fn native_short_id_captures_and_saves_the_full_identifier() {
        let full = "com.FXHOME.HitFilm.ColorDifferenceKey";
        let short = "com.FXHOME.HitFilm.ColorDiffere";
        let scopes = EffectScopes {
            titles: BTreeSet::from([full.to_owned()]),
            language: BTreeSet::from([full.to_owned()]),
            aliases: BTreeMap::from([(short.to_owned(), full.to_owned())]),
        };
        let filters = scopes.bridge_filters();
        assert_eq!(filters["titleFilter"], json!([short, full]));
        assert_eq!(filters["languageFilter"], json!([short, full]));
        let parameter = format!("{short}-0001");
        let captured = json!({
            "observedEffects":[short,"ADBE Color Difference Key"],
            "effectTitles":[{"matchName":short,"name":"Color Difference Key"}],
            "parameters":[{"id":json!([short, parameter]).to_string(),"name":"Screen Color"}]
        });
        let diagnostics = json!({
            "popup_definitions":[{
                "effect":short,"parameter":parameter,"options":["Red","Green","Blue"],
                "capacity":15,"encoding":"utf8","display_only":false
            }]
        });
        let (terms, menus) = captured_terms(&captured, diagnostics, &scopes);
        assert_eq!(terms.len(), 5);
        assert!(terms.iter().all(|term| term.effect == full));
        assert_eq!(menus[0].parameter, format!("{full}-0001"));
        let store =
            DictStore::from_snapshot(json!({"include_packaged_effect_names": false})).unwrap();
        let temp = tempfile::tempdir().unwrap();
        let known = KnownTerms::from_store(&store, temp.path()).unwrap();
        let verified = verified_title_rules().unwrap();
        let (local, external) = apply_title_rules(
            terms
                .into_iter()
                .filter(|term| known.missing(term, &menus))
                .collect(),
            &verified,
        );
        assert!(external.is_empty());
        assert_eq!(local.len(), 1);
        let (title, translation) = &local[0];
        assert_eq!(title.kind, "effect");
        assert_eq!(title.effect, full);
        assert_eq!(translation, "色差键控");
    }
}
