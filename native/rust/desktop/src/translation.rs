use std::{
    collections::{BTreeMap, BTreeSet},
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
    thread,
};

use aelocalizer_dictionary::LayerEntries;
use aelocalizer_platform::settings;
use aelocalizer_translation::{
    AiConfig, Cache, CancellationToken, ChatClient, Glossary, GlossaryTerm, Message,
    TermContext, TranslateRequest, TranslateResult, Translator, mask_key, provider_presets,
    was_historical_translation,
};
use serde::Serialize;
use serde_json::{Value, json};

use crate::{Dictionary, Error, translation_profile};

#[derive(Serialize)]
struct DraftRow {
    en: String,
    zh: String,
    status: &'static str,
    reason: String,
}

impl DraftRow {
    fn acceptable(&self) -> bool { !self.zh.is_empty() && self.status != "conflict" }
}

#[derive(Default)]
struct JobState {
    percent: usize,
    cost: f64,
    text: String,
    result: Option<Box<TranslateResult>>,
}

struct Running {
    token: CancellationToken,
    state: Arc<Mutex<JobState>>,
    context_rev: u64,
}

#[derive(Default)]
enum ConnectionCheck {
    #[default]
    Idle,
    Checking,
    Finished(Result<String, String>),
}

pub(crate) struct Translation {
    root: PathBuf,
    config: AiConfig,
    bundled: Option<AiConfig>,
    cep_mode: bool,
    job: Option<Running>,
    completed: Option<(usize, f64)>,
    connection: Arc<Mutex<ConnectionCheck>>,
    draft: Vec<DraftRow>,
    summary: String,
    issue: String,
    context_rev: u64,
    draft_rev: u64,
    stale: bool,
}

impl Translation {
    pub fn new(root: &Path, saved: &serde_json::Map<String, Value>) -> Self {
        let config = translation_profile::load(root, saved);
        Self {
            root: root.to_path_buf(),
            config,
            bundled: None,
            cep_mode: false,
            job: None,
            completed: None,
            connection: Arc::new(Mutex::new(ConnectionCheck::Idle)),
            draft: Vec::new(),
            summary: String::new(),
            issue: String::new(),
            context_rev: 0,
            draft_rev: 0,
            stale: false,
        }
    }

    pub fn invalidate(&mut self) {
        self.context_rev += 1;
        self.stale |= !self.draft.is_empty();
    }

    pub fn resolved_config(&self) -> AiConfig {
        if let Some(bundled) = &self.bundled { return bundled.resolved(); }
        if self.uses_bundled() {
            // A reopened CEP session must wait for its new local endpoint.
            return AiConfig { provider: "custom".into(), ..AiConfig::default() };
        }
        self.config.resolved()
    }

    pub fn enable_cep_mode(&mut self) {
        self.cep_mode = true;
    }

    pub fn uses_bundled(&self) -> bool {
        self.cep_mode && settings::get(&self.root, "cep_bundled_translation") == Some(json!(true))
    }

    pub fn configure_bundled(
        &mut self,
        base_url: String,
        model: String,
        key: String,
    ) -> Result<(), Error> {
        if !settings::put(&self.root, "cep_bundled_translation", json!(true)) {
            return Err(Error::Input("无法保存本地模型设置"));
        }
        self.bundled = Some(AiConfig {
            provider: if key.is_empty() { "ollama" } else { "custom" }.into(),
            base_url,
            model,
            api_key: key,
            ..self.config.clone()
        });
        Ok(())
    }

    pub fn clear_bundled(&mut self) {
        self.bundled = None;
    }

    fn busy(&self) -> bool {
        self.running() || matches!(*self.connection.lock().expect("connection check"), ConnectionCheck::Checking)
    }

    pub fn test_connection(&mut self) -> Result<Value, Error> {
        if self.busy() { return Err(Error::Input("当前有任务正在进行")); }
        let config = self.resolved_config();
        validate(&config)?;
        let shared = Arc::new(Mutex::new(ConnectionCheck::Checking));
        let connection = shared.clone();
        thread::Builder::new().name("aeloc-connection-check".into()).spawn(move || {
            let model = config.model.clone();
            let messages = [Message::new("system", "Reply with OK."), Message::new("user", "OK")];
            let result = ChatClient::new(config).and_then(|client| client.chat(&messages, 16))
                .map(|reply| {
                    let model = if reply.model.is_empty() { model } else { reply.model };
                    format!("连接成功 · {model} · {:.1}s", reply.elapsed)
                }).map_err(|error| error.to_string());
            *shared.lock().expect("connection check") = ConnectionCheck::Finished(result);
        })?;
        self.connection = connection;
        Ok(self.connection_state())
    }

    pub fn connection_state(&self) -> Value {
        match &*self.connection.lock().expect("connection check") {
            ConnectionCheck::Idle => json!({ "state": "idle" }),
            ConnectionCheck::Checking => json!({ "state": "checking" }),
            ConnectionCheck::Finished(Ok(message)) => json!({ "state": "ok", "message": message }),
            ConnectionCheck::Finished(Err(message)) => {
                json!({ "state": "error", "message": message })
            }
        }
    }

    pub fn settings(&self) -> Value {
        let api_key = &self.config.api_key;
        let config = self.config.resolved();
        let providers = provider_presets().iter().map(|preset| {
            json!({
                "key": preset.key, "label": preset.label, "model": preset.default_model,
                "baseUrl": preset.base_url, "needsKey": preset.needs_key,
                "models": preset.models, "note": preset.note,
            })
        }).collect();
        let mut view = json!({
            "providers": null,
            "provider": config.provider,
            "baseUrl": config.base_url,
            "model": config.model,
            "temperature": config.temperature,
            "batch": config.batch_size,
            "concurrency": config.concurrency,
            "budget": config.budget_usd,
            "useCache": config.use_cache,
            "hasKey": !api_key.is_empty(),
            "keySaved": !api_key.is_empty(),
            "keyMasked": mask_key(api_key),
            "keyCanRestore": translation_profile::can_restore(&self.root, &self.config),
            "cacheEntries": Cache::open(self.root.join("ai-cache.json")).len(),
        });
        view["providers"] = Value::Array(providers);
        view
    }

    pub fn save_settings(&mut self, mut config: AiConfig, key: Option<String>) -> Result<Value, Error> {
        let stopped = translation_profile::save(
            &self.root, &self.config, &mut config, key.as_deref(), self.cep_mode,
        )?;
        self.config = config;
        let mut view = self.settings();
        view["saved"] = json!(true);
        if stopped {
            view["message"] = json!("翻译服务商或服务地址已变化，已停止复用原密钥，请重新配置 API Key。");
        }
        Ok(view)
    }

    pub fn import_profile(&mut self, path: &Path) -> Result<Value, Error> {
        let profile = std::fs::canonicalize(path)?;
        let mut config = translation_profile::read_import(&profile)?;
        let key = std::mem::take(&mut config.api_key);
        let imported_key = (!key.trim().is_empty()).then_some(key);
        let has_key = imported_key.is_some();
        let mut view = self.save_settings(config, imported_key)?;
        view["keyImported"] = json!(has_key);
        Ok(view)
    }

    pub fn start(
        &mut self,
        mut names: Vec<String>,
        mut contexts: BTreeMap<String, TermContext>,
        explicit: bool,
        dictionary: &mut Dictionary,
    ) -> Result<Value, Error> {
        if self.busy() { return Err(Error::Input("有翻译任务正在进行，请稍候")); }
        let config = self.resolved_config();
        validate(&config)?;
        names.retain_mut(|name| {
            let trimmed = name.trim();
            if trimmed.len() != name.len() { *name = trimmed.to_owned(); }
            !name.is_empty()
        });
        if names.is_empty() { return Err(Error::Input("勾选的插件没有待译条目")); }
        let excluded = explicit.then(|| names.iter().map(String::as_str).collect::<BTreeSet<_>>());
        let mut glossary = Glossary::new();
        for (en, row) in dictionary.store()?.resolve() {
            let zh = row.zh.trim();
            let en = en.trim();
            if zh.is_empty() || zh.chars().count() > 12 || en.is_empty()
                || en.split_whitespace().count() > 4 || zh.eq_ignore_ascii_case(en)
                || was_historical_translation(en, zh) || excluded.as_ref().is_some_and(|keys| keys.contains(en)) {
                continue;
            }
            glossary.insert(en.into(), GlossaryTerm { zh: zh.into(), strict: false });
        }

        let mut translator = make_translator(&self.root, config)?;
        translator.glossary = glossary;
        let token = translator.cancellation_token();
        for name in &names {
            if !contexts.contains_key(name) {
                contexts.insert(name.clone(), TermContext { kind: "effect".into(), ..TermContext::default() });
            }
        }
        let request = TranslateRequest { names, contexts, ..TranslateRequest::default() };
        let state = Arc::new(Mutex::new(JobState {
            text: "正在统计待译条目…".into(),
            ..JobState::default()
        }));
        let shared = state.clone();
        thread::Builder::new().name("aelocalizer-translate".into()).spawn(move || {
            let result = translator.translate(request, |progress| {
                let mut state = shared.lock().expect("translation state");
                state.percent = progress.percent();
                state.cost = progress.cost_usd;
                state.text = format!("{}/{} · {}", progress.done, progress.total, progress.message);
            }).unwrap_or_else(|interrupted| *interrupted.result);
            let mut state = shared.lock().expect("translation state");
            state.percent = result.progress.percent();
            state.cost = result.progress.cost_usd;
            state.result = Some(Box::new(result));
        })?;
        self.job = Some(Running { token, state, context_rev: self.context_rev });
        Ok(self.snapshot())
    }

    pub fn poll(&mut self) -> Value {
        // Only the polling thread retires a job. A result arriving after the lock is
        // released still reports running until the next poll applies the draft.
        let pending = self.job.as_ref().and_then(|job| {
            job.state.lock().expect("translation state").result.take().map(|result| (result, job.context_rev))
        });
        if let Some((result, context_rev)) = pending {
            self.completed = Some((result.progress.percent(), result.progress.cost_usd));
            self.apply_result(*result, context_rev);
            self.job = None;
        }
        self.snapshot()
    }

    pub fn cancel_job(&self) {
        if let Some(job) = &self.job {
            job.token.cancel();
        }
    }

    pub fn cancel(&mut self) -> Value {
        self.cancel_job();
        self.snapshot()
    }

    pub fn discard(&mut self) -> Value {
        let count = self.draft.len();
        self.draft.clear();
        self.issue.clear();
        self.draft_rev = self.context_rev;
        self.stale = false;
        self.summary = if count == 0 {
            "没有待丢弃的草稿".into()
        } else {
            format!("已丢弃 {count} 条草稿")
        };
        self.snapshot()
    }

    pub fn restore_key(&mut self) -> Result<Value, Error> {
        self.config.api_key = translation_profile::restore(&self.root, &self.config)?;
        Ok(self.settings())
    }

    fn check_draft(&self) -> Result<(), Error> {
        if self.stale || (!self.draft.is_empty() && self.draft_rev != self.context_rev) {
            return Err(Error::Input("插件范围或词典状态已变化，当前草稿已失效，请重新翻译。"));
        }
        Ok(())
    }

    pub fn edit(&mut self, key: &str, zh: &str) -> Result<Value, Error> {
        self.check_draft()?;
        let zh = zh.trim();
        let row = self.draft.iter_mut().find(|row| row.en == key)
            .ok_or(Error::Input("未找到该草稿条目"))?;
        row.zh = zh.to_owned();
        row.status = if zh.is_empty() { "pending" } else { "ok" };
        row.reason.clear();
        Ok(self.snapshot())
    }

    pub fn accept(&mut self, dictionary: &mut Dictionary) -> Result<Value, Error> {
        self.check_draft()?;
        let accepted = dictionary.write_draft(|store, path| {
            let eligible = |row: &DraftRow| row.acceptable() && !store.is_user_locked(&row.en);
            let words: LayerEntries = self.draft.iter().filter(|row| eligible(row))
                .map(|row| (row.en.clone(), row.zh.clone())).collect();
            let count = words.len();
            if count > 0 {
                store.save_user_entries(path, words)?;
                self.draft.retain(|row| !row.acceptable() || store.is_user_locked(&row.en));
            }
            Ok(count)
        })?;
        if accepted > 0 {
            // 同一份草稿未完成的条目仍可编辑，其他正在翻译的任务使用的是写入前的词典。
            self.context_rev += 1;
            self.draft_rev = self.context_rev;
        }
        self.summary = format!("已接受 {accepted} 条到我的词典");
        if self.draft.is_empty() {
            self.issue.clear();
        } else {
            self.summary.push_str(&format!(" · 待处理 {} 条", self.draft.len()));
            if !self.issue.is_empty() {
                self.summary.push_str(" · ");
                self.summary.push_str(&self.issue);
            }
        }
        Ok(self.snapshot())
    }

    pub(crate) fn running(&self) -> bool { self.job.is_some() }

    fn apply_result(&mut self, result: TranslateResult, context_rev: u64) {
        let mut rows = BTreeMap::new();
        for entry in result.reports.into_iter().flat_map(|report| report.entries) {
            let zh = match (entry.accepted(), entry.used_zh.is_empty()) {
                (false, _) => String::new(),
                (true, true) => entry.zh,
                (true, false) => entry.used_zh,
            };
            rows.insert(entry.en, (zh, entry.status.as_str(), entry.reason));
        }
        for (en, reason) in result.pending {
            rows.entry(en).or_insert((String::new(), "pending", reason));
        }
        let mut draft: Vec<_> = rows.into_iter()
            .map(|(en, (zh, status, reason))| DraftRow { en, zh, status, reason }).collect();
        draft.sort_by_key(|row| !row.zh.is_empty());
        let acceptable = acceptable_count(&draft);
        let unfinished = draft.len() - acceptable;
        let issue = if result.blocking_status != 0 {
            result.progress.message
        } else {
            result.errors.into_iter().next().unwrap_or_default()
        };
        self.summary = format!(
            "可接受 {acceptable} · 待处理 {unfinished} · 花费 ${:.4}",
            result.progress.cost_usd
        );
        if !issue.is_empty() {
            self.summary.push_str(" · ");
            self.summary.push_str(&issue);
        }
        if draft.is_empty() {
            self.summary = "勾选的插件没有待译条目".into();
        }
        self.issue = issue;
        self.draft = draft;
        self.draft_rev = context_rev;
        self.stale = self.draft_rev != self.context_rev;
    }

    fn snapshot(&self) -> Value {
        let acceptable = acceptable_count(&self.draft);
        let running = self.running();
        let (percent, text, cost) = if let Some(job) = &self.job {
            let state = job.state.lock().expect("translation state");
            (state.percent, state.text.clone(), state.cost)
        } else if let Some((percent, cost)) = self.completed {
            let complete = self.draft.len() == acceptable;
            let progress = if self.draft.is_empty() { 0 } else if complete { 100 } else { percent };
            (progress, if complete { "完成" } else { "还有待处理词条" }.into(), cost)
        } else {
            (0, String::new(), 0.0)
        };
        json!({
            "running": running,
            "progress": percent,
            "progressText": text,
            "cost": cost,
            "costText": format!("${cost:.4}"),
            "draft": self.draft,
            "draftCount": self.draft.len(),
            "draftAcceptableCount": acceptable,
            "draftSummary": self.summary,
            "draftStale": self.stale,
            "draftIssue": self.issue,
            "draftCanRetry": !self.stale && self.draft.iter().any(|row| row.zh.is_empty()),
        })
    }
}

fn acceptable_count(rows: &[DraftRow]) -> usize {
    rows.iter().filter(|row| row.acceptable()).count()
}

pub(super) fn validate(config: &AiConfig) -> Result<(), Error> {
    if let Some(problem) = config.validate().first() {
        return Err(Error::Settings(format!("请先配置翻译服务 · {problem}")));
    }
    Ok(())
}

pub(super) fn make_translator(root: &Path, config: AiConfig) -> Result<Translator, Error> {
    let mut translator = Translator::new(config)?;
    translator.cache = Cache::open(root.join("ai-cache.json"));
    Ok(translator)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{Workbench, auto_translation::EffectScopes, dictionary::Dictionary};
    use aelocalizer_platform::secrets::KeyStore;
    use aelocalizer_translation::{HttpRequest, HttpResponse, Transport, TransportError};
    use std::fs;

    fn openai() -> AiConfig {
        AiConfig {
            provider: "openai".into(),
            base_url: "https://api.openai.com/v1".into(),
            model: "gpt-4o-mini".into(),
            ..AiConfig::default()
        }
    }

    fn saved_openai(dir: &Path) -> Translation {
        let mut translation = Translation::new(dir, &serde_json::Map::new());
        let save = translation.save_settings(openai(), Some("sk-keep-me-123456".into())).unwrap();
        assert_eq!(save["saved"], true);
        assert_eq!(translation.config.api_key, "sk-keep-me-123456");
        translation
    }

    struct WithoutBearer;

    impl Transport for WithoutBearer {
        fn post(&self, request: &HttpRequest) -> Result<HttpResponse, TransportError> {
            assert!(!request.headers.contains_key("Authorization"));
            Ok(HttpResponse { status: 200, body: br#"{"choices":[{"text":"OK"}]}"#.to_vec() })
        }
    }

    fn assert_detached(translation: &mut Translation, view: &Value) {
        assert_eq!(view["saved"], true);
        assert_eq!(view["hasKey"], false);
        assert_eq!(view["keyCanRestore"], false);
        assert!(view["message"].as_str().unwrap().contains("重新配置"));
        assert!(translation.restore_key().is_err());
        let store = KeyStore::new(&translation.root);
        assert!(!store.has_key());
        assert_eq!(store.previous_key(), "sk-keep-me-123456");
        let reopened = Translation::new(&translation.root, &settings::load(&translation.root));
        assert_eq!(reopened.config, translation.config);
        assert!(reopened.config.api_key.is_empty());
        ChatClient::with_transport(reopened.resolved_config(), Arc::new(WithoutBearer)).chat(&[], 1).unwrap();
    }

    #[test]
    fn import_profile_without_legacy_key_preserves_current_api_key() {
        let dir = tempfile::tempdir().unwrap();
        let legacy = tempfile::tempdir().unwrap();
        fs::write(legacy.path().join(settings::FILE_NAME),
            r#"{"ai_provider":"openai","ai_base_url":"https://api.openai.com/v1","ai_model":"test-model"}"#).unwrap();
        let mut translation = saved_openai(dir.path());
        let imported = translation.import_profile(legacy.path()).unwrap();
        assert_eq!(imported["saved"], true);
        assert_eq!(imported["keyImported"], false);
        assert_eq!(imported["provider"], "openai");
        assert_eq!(imported["baseUrl"], "https://api.openai.com/v1");
        assert_eq!(imported["model"], "test-model");
        assert_eq!(translation.config.api_key, "sk-keep-me-123456", "旧目录无密钥时不得清空现用 API Key");
        assert_eq!(KeyStore::new(dir.path()).load_key(), translation.config.api_key);
    }

    #[test]
    fn import_changed_provider_or_address_without_a_usable_key_detaches_current_key() {
        for (provider, url, corrupt) in [
            ("custom", "https://api.openai.com/v1", false),
            ("openai", "https://api.example.com/v1", false),
            ("openai", "https://api.example.com/v1", true),
        ] {
            let dir = tempfile::tempdir().unwrap();
            let legacy = tempfile::tempdir().unwrap();
            let mut translation = saved_openai(dir.path());
            fs::write(legacy.path().join(settings::FILE_NAME), json!({
                "ai_provider": provider, "ai_base_url": url, "ai_model": "old-model",
            }).to_string()).unwrap();
            if corrupt { fs::write(legacy.path().join("ai_key.dat"), b"LXK1broken").unwrap(); }
            let view = translation.import_profile(legacy.path()).unwrap();
            assert_eq!(view["keyImported"], false);
            assert_eq!(view["provider"], provider);
            assert_eq!(view["baseUrl"], url);
            assert_detached(&mut translation, &view);
        }
    }

    #[test]
    fn unreadable_key_is_backed_up_but_never_sent_to_an_imported_address() {
        let dir = tempfile::tempdir().unwrap();
        let legacy = tempfile::tempdir().unwrap();
        let original = b"LXK1damaged";
        fs::write(dir.path().join("ai_key.dat"), original).unwrap();
        fs::write(dir.path().join(settings::FILE_NAME), r#"{"ai_provider":"openai"}"#).unwrap();
        fs::write(legacy.path().join(settings::FILE_NAME),
            r#"{"ai_provider":"openai","ai_base_url":"https://api.example.com/v1","ai_model":"new"}"#).unwrap();
        fs::write(legacy.path().join("ai_key.dat"), b"LXK1invalid").unwrap();
        let mut translation = Translation::new(dir.path(), &settings::load(dir.path()));
        let view = translation.import_profile(legacy.path()).unwrap();
        assert_eq!(view["saved"], true);
        assert_eq!(view["baseUrl"], "https://api.example.com/v1");
        assert_eq!(view["keyImported"], false);
        assert_eq!(view["hasKey"], false);
        assert!(view["message"].as_str().unwrap().contains("重新配置"));
        assert!(!dir.path().join("ai_key.dat").exists());
        assert_eq!(fs::read(dir.path().join("ai_key.dat.bak")).unwrap(), original);
        assert!(translation.restore_key().unwrap_err().to_string().contains("地址已变化"));
        let reopened = Translation::new(dir.path(), &settings::load(dir.path()));
        assert!(reopened.config.api_key.is_empty());
        ChatClient::with_transport(reopened.resolved_config(), Arc::new(WithoutBearer)).chat(&[], 1).unwrap();
    }

    #[test]
    fn edited_profile_cannot_rebind_its_key_on_restart_or_import() {
        let dir = tempfile::tempdir().unwrap();
        let legacy = tempfile::tempdir().unwrap();
        let original = saved_openai(legacy.path());
        assert!(settings::put(legacy.path(), "ai_base_url", json!("https://api.example.com/v1")));
        let reopened = Translation::new(legacy.path(), &settings::load(legacy.path()));
        assert!(reopened.resolved_config().api_key.is_empty());
        let mut translation = Translation::new(dir.path(), &serde_json::Map::new());
        let view = translation.import_profile(legacy.path()).unwrap();
        assert_eq!(view["keyImported"], false);
        assert_eq!(view["hasKey"], false);
        assert_eq!(KeyStore::new(legacy.path()).load_key(), original.config.api_key);
    }

    #[test]
    fn manual_address_change_requires_a_new_key_and_binds_the_backup_to_its_service() {
        let dir = tempfile::tempdir().unwrap();
        let mut translation = saved_openai(dir.path());
        let mut next = openai();
        next.base_url = "https://api.example.com/v1".into();
        let view = translation.save_settings(next, None).unwrap();
        assert_detached(&mut translation, &view);
        let back = translation.save_settings(openai(), None).unwrap();
        assert_eq!(back["hasKey"], false);
        assert_eq!(back["keyCanRestore"], true);
        translation.restore_key().unwrap();
        assert_eq!(translation.config.api_key, "sk-keep-me-123456");
    }

    #[test]
    fn manual_model_and_cost_changes_preserve_same_service_key_across_restart() {
        let dir = tempfile::tempdir().unwrap();
        let mut translation = saved_openai(dir.path());
        let next = AiConfig {
            model: "gpt-4o".into(), base_url: " HTTPS://API.OPENAI.COM/v1/ ".into(),
            temperature: 0.4, budget_usd: 0.0, concurrency: 7, use_cache: false, ..openai()
        };
        assert_eq!(translation.save_settings(next, None).unwrap()["hasKey"], true);
        let reopened = Translation::new(dir.path(), &settings::load(dir.path()));
        assert_eq!(reopened.config, translation.config);
        assert_eq!(reopened.config.api_key, "sk-keep-me-123456");
        assert_eq!(reopened.config.budget_usd, 0.0);
        assert_eq!(reopened.config.model, "gpt-4o");
    }

    #[test]
    fn new_service_uses_only_its_new_key() {
        let dir = tempfile::tempdir().unwrap();
        let mut translation = saved_openai(dir.path());
        let view = translation.save_settings(AiConfig::default(), Some(" new-secret ".into())).unwrap();
        assert_eq!(view["hasKey"], true);
        assert!(translation.restore_key().is_err());
        assert_eq!(translation.config.api_key, "new-secret");
        assert_eq!(KeyStore::new(dir.path()).load_key(), "new-secret");
        assert_eq!(KeyStore::new(dir.path()).previous_key(), "sk-keep-me-123456");
    }

    #[test]
    fn key_write_or_clear_failure_rolls_back_disk_and_memory() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(settings::FILE_NAME);
        let original = r#"{"ai_provider":"openai","ai_model":"before","ui_theme":"paper"}"#;
        fs::write(&path, original).unwrap();
        let mut translation = Translation::new(dir.path(), &settings::load(dir.path()));
        let before = translation.config.clone();
        fs::create_dir(dir.path().join("ai_key.dat.lock")).unwrap();
        for key in ["new-key", ""] {
            let error = translation.save_settings(AiConfig::default(), Some(key.into())).unwrap_err();
            assert!(error.to_string().contains("保存翻译设置失败"));
            assert_eq!(fs::read_to_string(&path).unwrap(), original);
            assert_eq!(translation.config, before);
        }
        assert!(!dir.path().join("ai_key.dat").exists());
    }

    #[test]
    fn failed_settings_replacement_restores_the_previous_encrypted_pair() {
        use std::os::windows::fs::OpenOptionsExt;
        let dir = tempfile::tempdir().unwrap();
        let mut translation = saved_openai(dir.path());
        let before = translation.config.clone();
        let path = dir.path().join(settings::FILE_NAME);
        let original = fs::read(&path).unwrap();
        let _read_only = fs::OpenOptions::new().read(true).share_mode(1).open(&path).unwrap();
        assert!(translation.save_settings(AiConfig::default(), None).is_err());
        assert_eq!(translation.config, before);
        assert_eq!(fs::read(&path).unwrap(), original);
        assert_eq!(KeyStore::new(dir.path()).load_key(), before.api_key);
        assert!(!KeyStore::new(dir.path()).has_previous());
    }

    #[test]
    fn unsuccessful_save_keeps_bundled_model_and_auto_session() {
        let dir = tempfile::tempdir().unwrap();
        let mut app = Workbench::with_installs(dir.path().into(), Vec::new(), false);
        let host = aelocalizer_platform::hosts::AeHost {
            pid: 21, creation_time: 22, image: "AfterFX.exe".into(), version: Some("22.6.0.64".into()),
            editor_visible: true, foreground: false,
        };
        app.cep_host = Some(host.clone());
        app.translation.enable_cep_mode();
        app.translation.configure_bundled("http://127.0.0.1:123/v1".into(), "local".into(), String::new()).unwrap();
        let mut scopes = EffectScopes::default();
        scopes.titles.insert("Glow".into());
        app.auto_translation.update_session(Some((host, Arc::new(scopes))));
        for result in [json!({"saved": false}), json!({}), json!({"saved": "true"})] {
            assert_eq!(app.finish_translation_save(result.clone()), result);
            assert!(app.translation.uses_bundled());
            assert_eq!(app.translation.resolved_config().model, "local");
            assert!(app.auto_translation.tracks_session());
        }
        let lock = dir.path().join("ai_key.dat.lock");
        fs::create_dir(&lock).unwrap();
        assert!(app.handle(crate::Command::SaveTranslationSettings {
            config: openai(), key: Some("new-key".into()),
        }).is_err());
        assert!(app.translation.uses_bundled());
        assert_eq!(app.translation.resolved_config().model, "local");
        assert!(app.auto_translation.tracks_session());
        fs::remove_dir(&lock).unwrap();
        let result = app.handle(crate::Command::SaveTranslationSettings { config: openai(), key: None }).unwrap();
        assert_eq!(result["saved"], true);
        assert_eq!(result["bundledSelected"], false);
        assert!(!app.translation.uses_bundled());
        assert!(!app.auto_translation.tracks_session());
    }

    #[test]
    fn stale_draft_blocks_edit_and_accept_and_accept_skips_locked_entries() {
        use aelocalizer_translation::{DraftEntry, GateReport};
        let dir = tempfile::tempdir().unwrap();
        let mut dict = Dictionary::new(dir.path());
        dict.save_word("LockedTerm", "锁定译名").unwrap();

        let mut translation = Translation::new(dir.path(), &serde_json::Map::new());
        let entries = vec![
            DraftEntry { en: "LockedTerm".into(), zh: "企图覆盖".into(), ..DraftEntry::default() },
            DraftEntry { en: "FreeTerm".into(), zh: "自由译名".into(), ..DraftEntry::default() },
        ];
        let result = TranslateResult {
            reports: vec![GateReport { entries, ..GateReport::default() }],
            ..TranslateResult::default()
        };
        translation.apply_result(result.clone(), translation.context_rev);
        translation.invalidate();
        assert!(translation.edit("FreeTerm", "新译名").is_err(), "失效草稿应禁止编辑");
        assert!(translation.accept(&mut dict).is_err(), "失效草稿应禁止接受");

        translation.stale = false;
        assert!(translation.accept(&mut dict).is_err(), "只重置标记无法恢复旧版本的草稿");
        translation.apply_result(result, translation.context_rev);
        let accepted = translation.accept(&mut dict).unwrap();
        assert_eq!(accepted["draftCount"], 1, "已锁定词条应保留在待处理草稿中而非覆写");
        let resolved = dict.store().unwrap().resolve();
        assert_eq!(resolved["LockedTerm"].zh, "锁定译名");
        assert_eq!(resolved["FreeTerm"].zh, "自由译名");
    }
}

#[cfg(test)]
mod job_tests {
    use super::*;
    use crate::{Command, PluginSelection, Workbench};
    use aelocalizer_core::inventory::{Inventory, Plugin};
    use aelocalizer_translation::{DraftEntry, GateReport};

    fn glow_result() -> TranslateResult {
        let entry = DraftEntry { en: "Glow".into(), zh: "辉光".into(), ..DraftEntry::default() };
        TranslateResult {
            reports: vec![GateReport { entries: vec![entry], ..GateReport::default() }],
            ..TranslateResult::default()
        }
    }

    #[test]
    fn late_result_after_selection_change_is_stale_and_cannot_be_accepted() {
        let dir = tempfile::tempdir().unwrap();
        let mut app = Workbench::with_installs(dir.path().into(), Vec::new(), false);
        let inventory = Inventory::from_plugins("2024", dir.path(), vec![Plugin {
            path: dir.path().join("Glow.aex"), file_name: "Glow.aex".into(),
            display_name: "Glow".into(), ..Plugin::default()
        }]);
        let id = inventory.groups[0].id.clone();
        app.inventory = Some(inventory);
        let state = Arc::new(Mutex::new(JobState::default()));
        app.translation.job = Some(Running {
            state: state.clone(), token: CancellationToken::default(), context_rev: app.translation.context_rev,
        });
        app.handle(Command::PluginSelection { action: PluginSelection::Toggle { id } }).unwrap();
        state.lock().unwrap().result = Some(Box::new(glow_result()));
        let result = app.handle(Command::PollTranslation).unwrap();
        assert_eq!(result["running"], false);
        assert_eq!(result["draft"][0]["zh"], "辉光");
        assert_eq!(result["draftStale"], true);
        assert!(app.handle(Command::AcceptDraft).unwrap_err().to_string().contains("失效"));
        assert!(app.dictionary.store().unwrap().lookup("Glow").is_none());
    }

    #[test]
    fn clear_undo_manual_write_and_import_invalidate_existing_drafts() {
        let dir = tempfile::tempdir().unwrap();
        let mut app = Workbench::with_installs(dir.path().into(), Vec::new(), false);
        let path = dir.path().join("names.json");
        std::fs::write(&path, r#"{"Color":"颜色"}"#).unwrap();
        for command in [
            Command::ClearDictionary, Command::UndoClearDictionary,
            Command::SaveWord { key: "Size".into(), zh: "大小".into() },
            Command::ImportEffectNames { path },
        ] {
            let revision = app.translation.context_rev;
            app.translation.apply_result(glow_result(), revision);
            assert_eq!(app.translation.snapshot()["draftStale"], false);
            app.handle(command).unwrap();
            assert!(app.translation.context_rev > revision);
            assert_eq!(app.handle(Command::PollTranslation).unwrap()["draftStale"], true);
            assert!(app.handle(Command::AcceptDraft).is_err());
            assert!(app.dictionary.store().unwrap().lookup("Glow").is_none());
        }
    }

    #[test]
    fn terminal_result_stays_running_until_poll_applies_it_once() {
        let dir = tempfile::tempdir().unwrap();
        let mut translation = Translation::new(dir.path(), &serde_json::Map::new());
        let state = Arc::new(Mutex::new(JobState::default()));
        translation.job = Some(Running {
            token: CancellationToken::default(), state: state.clone(), context_rev: translation.context_rev,
        });

        assert_eq!(translation.poll()["running"], true);
        let mut result = TranslateResult::default();
        result.pending.insert("Glow".into(), "待核对".into());
        result.progress.cost_usd = 0.25;
        state.lock().unwrap().result = Some(Box::new(result));
        assert!(translation.running());
        assert_eq!(translation.snapshot()["running"], true);

        let view = translation.poll();
        assert_eq!(view["running"], false);
        assert_eq!(view["cost"], 0.25);
        assert_eq!(view["draft"][0]["en"], "Glow");
        translation.edit("Glow", "辉光").unwrap();
        assert_eq!(translation.poll()["draft"][0]["zh"], "辉光");
    }

    #[test]
    fn failed_commit_keeps_draft_and_reloads_external_lock_on_retry() {
        let dir = tempfile::tempdir().unwrap();
        let mut dictionary = Dictionary::new(dir.path());
        dictionary.store().unwrap();
        let mut translation = Translation::new(dir.path(), &serde_json::Map::new());
        translation.draft.push(DraftRow {
            en: "Glow".into(), zh: "待写入".into(), status: "ok", reason: String::new(),
        });
        Dictionary::new(dir.path()).save_word("Glow", "外部锁定").unwrap();
        assert!(matches!(translation.accept(&mut dictionary),
            Err(Error::Dictionary(aelocalizer_dictionary::Error::ConcurrentUpdate))));
        assert_eq!(translation.draft.len(), 1);
        assert_eq!(translation.accept(&mut dictionary).unwrap()["draftCount"], 1);
        let entry = dictionary.store().unwrap().lookup("Glow").unwrap();
        assert!(entry.locked);
        assert_eq!(entry.zh, "外部锁定");
    }
}
