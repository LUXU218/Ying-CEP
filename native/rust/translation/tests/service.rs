use std::collections::VecDeque;
use std::sync::{Arc, Mutex};

use aelocalizer_translation::*;
use serde_json::{Value, json};

#[derive(Default)]
struct Fixture {
    sent: Mutex<Vec<HttpRequest>>,
    responses: Mutex<VecDeque<HttpResponse>>,
}

impl Fixture {
    fn new(responses: impl IntoIterator<Item = HttpResponse>) -> Arc<Self> {
        Arc::new(Self {
            sent: Mutex::default(),
            responses: Mutex::new(responses.into_iter().collect()),
        })
    }

    fn item_batches(&self) -> Vec<Vec<String>> {
        self.sent
            .lock()
            .unwrap()
            .iter()
            .map(|request| {
                let data: Value =
                    serde_json::from_str(request.body["messages"][3]["content"].as_str().unwrap())
                        .unwrap();
                data["items"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .map(|row| row["en"].as_str().unwrap().into())
                    .collect()
            })
            .collect()
    }
}

impl Transport for Fixture {
    fn post(&self, request: &HttpRequest) -> Result<HttpResponse, TransportError> {
        self.sent.lock().unwrap().push(request.clone());
        Ok(self
            .responses
            .lock()
            .unwrap()
            .pop_front()
            .expect("unexpected request"))
    }
}

fn http(status: u16, payload: Value) -> HttpResponse {
    HttpResponse {
        status,
        body: serde_json::to_vec(&payload).unwrap(),
    }
}

fn reply(content: &str, finish: &str, prompt_tokens: u64) -> HttpResponse {
    http(
        200,
        json!({
            "id": "chatcmpl-local",
            "object": "chat.completion",
            "model": "fixture-model",
            "choices": [{"index": 0, "message": {"role": "assistant", "content": content}, "finish_reason": finish}],
            "usage": {"prompt_tokens": prompt_tokens, "completion_tokens": 0, "total_tokens": prompt_tokens}
        }),
    )
}

fn config() -> AiConfig {
    AiConfig {
        provider: "ollama".into(),
        ..AiConfig::default()
    }
}

fn request(names: &[&str]) -> TranslateRequest {
    TranslateRequest {
        names: names.iter().map(|name| (*name).into()).collect(),
        ..Default::default()
    }
}

#[test]
fn provider_preserves_overrides_and_keeps_memory_key_out_of_settings() {
    let mut config: AiConfig =
        serde_json::from_value(json!({"provider":"qwen", "model":"override"})).unwrap();
    assert_eq!(
        config.endpoint(),
        "https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions"
    );
    assert_eq!(config.resolved().model, "override");
    assert_eq!(config.validate(), ["未填写 API Key"]);
    config.api_key = "private-secret".to_owned();
    assert_eq!(mask_key(&config.api_key), "••••••••••cret");
    assert!(config.validate().is_empty());
    let saved = serde_json::to_string(&config).unwrap();
    assert!(!saved.contains("private-secret"));
    assert!(!format!("{config:?}").contains("private-secret"));
    assert!(
        serde_json::from_value::<AiConfig>(json!({"api_key":"unexpected"}))
            .unwrap()
            .api_key
            .is_empty()
    );
    let legacy = json!({"ai_provider":"qwen","ai_base_url":"http://localhost/v1/","ai_model":"test-qwen",
        "ai_budget":"0.45","ai_batch":"14","other_mode":true,"api_key":"accident"});
    let config =
        AiConfig::from_workbench_settings(legacy.as_object().unwrap(), "dpapi-result".into());
    assert_eq!(config.endpoint(), "http://localhost/v1/chat/completions");
    assert_eq!((config.batch_size, config.budget_usd), (14, 0.45));
    assert_eq!(config.api_key, "dpapi-result");
    assert_eq!(
        Value::Object(config.workbench_settings()),
        json!({
            "ai_provider":"qwen","ai_base_url":"http://localhost/v1/","ai_model":"test-qwen","ai_budget":0.45,"ai_batch":14
        })
    );
}

#[test]
fn chat_emits_compatible_payload_and_sanitizes_http_and_protocol_errors() {
    let wire = Fixture::new([
        http(
            200,
            json!({"model":"old-model","choices":[{"text":"legacy","finish_reason":"stop"}],"usage":{"prompt_tokens":"3","completion_tokens":4,"total_tokens":-1}}),
        ),
        http(402, json!({"error":{"message":"secret received"}})),
        http(
            200,
            json!({"choices":[{"message":{"content":[{"text":"bad"}]}}]}),
        ),
    ]);
    let client = ChatClient::with_transport(
        AiConfig {
            api_key: "secret".into(),
            ..config()
        },
        wire.clone(),
    );
    let result = client.chat(&[Message::new("user", "ping")], 8).unwrap();
    assert_eq!(
        (&*result.text, &*result.model, result.usage.total_tokens),
        ("legacy", "old-model", 7)
    );
    let own = wire.sent.lock().unwrap()[0].clone();
    assert_eq!(own.url, "http://127.0.0.1:11434/v1/chat/completions");
    assert_eq!(own.headers["Authorization"], "Bearer secret");
    assert_eq!(
        own.body,
        json!({
            "model":"qwen2.5:7b","messages":[{"role":"user","content":"ping"}],
            "temperature":0.1,"max_tokens":8,"stream":false
        })
    );
    let err = client.chat(&[], 8).unwrap_err();
    assert_eq!(err.status, 402);
    assert!(!err.retryable);
    assert!(err.to_string().contains("余额不足"));
    assert!(!err.to_string().contains("secret"));
    assert!(
        client
            .chat(&[], 8)
            .unwrap_err()
            .to_string()
            .contains("译文格式不正确")
    );
}

#[test]
fn draft_drops_duplicate_and_unknown_sources_and_preserves_confirmed_results() {
    let wire = Fixture::new([
        reply(
            "前言\n[{\"en\":\"Amount\",\"zh\":\"数量\"},{\"en\":\"Radius\",\"zh\":\"半径\"},{\"en\":\"Radius\",\"zh\":\"幅度\"},{\"en\":\"unknown\",\"zh\":\"未知\"}]\n结束",
            "stop",
            0,
        ),
        reply(
            "```json\n{\"entries\":[{\"source\":\"Radius\",\"target\":\"半径\"}]}\n```",
            "stop",
            0,
        ),
    ]);
    let translator = Translator::with_transport(config(), wire.clone());
    let mut progress = Vec::new();
    let result = translator
        .translate(request(&["Amount", "Radius", "Amount", ""]), |p| {
            progress.push(p.clone())
        })
        .unwrap();
    assert_eq!(
        wire.item_batches(),
        [["Amount", "Radius"].to_vec(), ["Radius"].to_vec()]
    );
    assert_eq!(
        result
            .accepted_entries()
            .iter()
            .map(|entry| entry.zh.as_str())
            .collect::<Vec<_>>(),
        ["数量", "半径"]
    );
    assert_eq!(
        (progress.last().unwrap().done, result.progress.total),
        (2, 2)
    );
    assert!(result.service_confirmed());
}

#[test]
fn gates_validate_option_shape_short_labels_and_ansi_capacity() {
    let mut contexts = TermContexts::new();
    contexts.insert(
        "No".into(),
        TermContext {
            kind: "enum".into(),
            effect: "S_Shake".into(),
            parameter: "mode-01".into(),
            ..Default::default()
        },
    );
    let report = run_gates(
        &[
            RawEntry::new("No", "无"),
            RawEntry::new("Left|Right|", "左|正确|"),
            RawEntry::new("Fog Color", "牙齿颜色"),
            RawEntry::new("Right", "正确"),
            RawEntry::new("S_Glow", "辉光"),
        ],
        None,
        &Glossary::new(),
        0,
        &contexts,
    );
    assert_eq!(
        report
            .entries
            .iter()
            .map(|row| row.status)
            .collect::<Vec<_>>(),
        [
            GateStatus::Ok,
            GateStatus::Rejected,
            GateStatus::Rejected,
            GateStatus::Ok,
            GateStatus::Ok,
        ]
    );
    assert_eq!(report.entries[4].used_zh, "S_辉光");
    assert_eq!(
        check_length("Blur", "模糊", World::Ansi, 0, true).0,
        GateStatus::Ok
    );
    assert_eq!(
        check_length("Blur", "模糊", World::Utf8, 0, true).0,
        GateStatus::Rejected
    );
    let (status, fitted, _) = check_capacity("不透明度", World::Ansi, 4, true);
    assert_eq!((status, fitted.as_str()), (GateStatus::Shortened, "透明"));
}

#[test]
fn balance_failure_flushes_the_paid_rows_and_leaves_unsent_rows_pending() {
    let dir = tempfile::tempdir_in(env!("CARGO_MANIFEST_DIR")).unwrap();
    let cache_file = dir.path().join("ai-cache.json");
    let wire = Fixture::new([
        reply("[{\"en\":\"Amount\",\"zh\":\"数量\"}]", "stop", 0),
        http(402, json!({"error":{"message":"private body"}})),
    ]);
    let mut translator = Translator::with_transport(
        AiConfig {
            batch_size: 2,
            ..config()
        },
        wire.clone(),
    );
    translator.cache = Cache::open(&cache_file);
    let result = translator
        .translate(
            request(&["Amount", "Radius", "Threshold", "Opacity"]),
            |_| {},
        )
        .unwrap();
    assert_eq!(result.blocking_status, 402);
    assert_eq!(
        wire.item_batches(),
        [["Amount", "Radius"].to_vec(), ["Radius"].to_vec()]
    );
    assert!(result.pending["Radius"].contains("余额不足"));
    assert!(result.pending["Threshold"].starts_with("尚未发送"));
    assert!(!result.errors.join("").contains("private"));
    assert!(
        result.errors.iter().all(|error| !error.contains("缓存")),
        "{:?}",
        result.errors
    );
    let mut second = Translator::with_transport(config(), Fixture::new([]));
    second.cache = Cache::open(&cache_file);
    assert_eq!(
        second
            .translate(request(&["Amount"]), |_| {})
            .unwrap()
            .cache_hits,
        1
    );
}

#[test]
fn python_cache_key_and_data_are_read_and_revalidated_in_place() {
    let context = TermContext {
        kind: "enum".into(),
        parameter: "移动".into(),
        effect: "S_Shake".into(),
        gbk_bytes: Some(18),
        ..Default::default()
    };
    let glossary = Glossary::from([
        (
            "Angle".into(),
            GlossaryTerm {
                zh: "角度".into(),
                strict: true,
            },
        ),
        (
            "Glow".into(),
            GlossaryTerm {
                zh: "辉光".into(),
                strict: false,
            },
        ),
    ]);
    let version = glossary_version(&glossary);
    assert_eq!(version, "d410297a5c031822");
    assert_eq!(
        Cache::key(
            "Left",
            "连续",
            &version,
            "qwen2.5:7b",
            "Shift",
            Some(&context)
        ),
        "fe68f62ee59712b406ef24994d1cc012"
    );

    let dir = tempfile::tempdir_in(env!("CARGO_MANIFEST_DIR")).unwrap();
    let path = dir.path().join("ai-cache.json");
    std::fs::write(&path, r#"{"931ef00babb4a7d3fa914b034ae96e47": "Amount"}"#).unwrap();
    let mut translator = Translator::with_transport(
        config(),
        Fixture::new([reply(r#"[{"en":"Amount","zh":"数量"}]"#, "stop", 0)]),
    );
    translator.cache = Cache::open(&path);
    let result = translator.translate(request(&["Amount"]), |_| {}).unwrap();
    assert_eq!(result.cache_hits, 0);
    assert_eq!(result.progress.untranslated, 0);
    assert_eq!(
        Cache::open(path)
            .get("931ef00babb4a7d3fa914b034ae96e47")
            .as_deref(),
        Some("数量")
    );
}

#[test]
fn independent_disk_cache_handles_merge_new_rows() {
    let dir = tempfile::tempdir_in(env!("CARGO_MANIFEST_DIR")).unwrap();
    let path = dir.path().join("ai-cache.json");
    let first = Cache::open(&path);
    let second = Cache::open(&path);
    first.put("first".into(), "第一".into());
    second.put("second".into(), "第二".into());
    first.flush().unwrap();
    second.flush().unwrap();
    let saved = Cache::open(path);
    assert_eq!(saved.get("first").as_deref(), Some("第一"));
    assert_eq!(saved.get("second").as_deref(), Some("第二"));
}

#[test]
fn panel_discards_lost_placeholders_and_returns_verified_labels_before_failure() {
    let wire = Fixture::new([
        reply(
            "```json\n{\"0\":\"打开 %s\\n\",\"1\":\"保存\"}\n```",
            "stop",
            0,
        ),
        reply("invalid reply", "stop", 0),
    ]);
    let config = AiConfig {
        batch_size: 2,
        ..config()
    };
    let client = ChatClient::with_transport(config.clone(), wire.clone());
    let (labels, message) = translate_panel_labels_with_client(
        &config,
        &client,
        "Project Helper",
        &["Open %s\n".into(), "Save {name}".into(), "Cancel".into()],
    );
    assert_eq!(labels.len(), 1);
    assert_eq!(labels["Open %s\n"], "打开 %s\n");
    assert_eq!(message, "译文格式无效");
    let sent = wire.sent.lock().unwrap();
    assert_eq!(sent[0].body["max_tokens"], 512);
    let input: Value =
        serde_json::from_str(sent[0].body["messages"][1]["content"].as_str().unwrap()).unwrap();
    assert_eq!(
        input,
        json!({"panel":"Project Helper","labels":{"0":"Open %s\n","1":"Save {name}"}})
    );
}

#[test]
fn budget_and_cancel_keep_previously_accepted_rows() {
    let translator = Translator::with_transport(
        AiConfig {
            budget_usd: 0.001,
            batch_size: 1,
            ..config()
        },
        Fixture::new([reply(
            "[{\"en\":\"Amount\",\"zh\":\"数量\"}]",
            "stop",
            10_000_000,
        )]),
    );
    let error = translator
        .translate(request(&["Amount", "Radius"]), |_| {})
        .unwrap_err();
    assert_eq!(error.kind, InterruptKind::BudgetExceeded);
    assert_eq!(error.result.accepted_entries()[0].en, "Amount");
    assert!(error.result.pending["Radius"].contains("预算上限"));

    let translator = Translator::with_transport(
        AiConfig {
            batch_size: 1,
            ..config()
        },
        Fixture::new([reply("[{\"en\":\"Amount\",\"zh\":\"数量\"}]", "stop", 0)]),
    );
    let token = translator.cancellation_token();
    let error = translator
        .translate(request(&["Amount", "Radius"]), |p| {
            if p.accepted == 1 {
                token.cancel();
            }
        })
        .unwrap_err();
    assert_eq!(error.kind, InterruptKind::Cancelled);
    assert_eq!(error.result.accepted_entries()[0].en, "Amount");
    assert!(error.result.pending["Radius"].contains("取消"));
}
