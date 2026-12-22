use std::collections::BTreeMap;
use std::time::Duration;

use serde::Serialize;
use serde_json::{Map, Value};

use crate::prompt::python_json;
use crate::{AiConfig, ChatClient, Message, PANEL_SYSTEM_PROMPT, estimate_cost, strip_code_fence};

#[path = "../../src/panel_text.rs"]
mod panel_text;
pub use panel_text::validate_panel_label;

pub fn translate_panel_labels(
    config: &AiConfig,
    panel: &str,
    labels: &[String],
) -> (BTreeMap<String, String>, String) {
    let client = ChatClient::new(config.clone());
    match client {
        Ok(mut client) => {
            client.timeout = Duration::from_secs(25);
            translate_panel_labels_with_client(config, &client, panel, labels)
        }
        Err(error) => (BTreeMap::new(), error.to_string()),
    }
}

pub fn translate_panel_labels_with_client(
    config: &AiConfig,
    client: &ChatClient,
    panel: &str,
    labels: &[String],
) -> (BTreeMap<String, String>, String) {
    let mut translated = BTreeMap::new();
    let mut spent = 0.0;
    #[derive(Serialize)]
    struct Request<'a> {
        panel: &'a str,
        labels: BTreeMap<usize, &'a str>,
    }
    let model = config.model_name();
    let prompt_len = PANEL_SYSTEM_PROMPT.chars().count();
    for batch in labels.chunks(config.batch_size.clamp(1, 20) as usize) {
        let labels = batch.iter().map(String::as_str).enumerate().collect();
        let content = python_json(&Request { panel, labels });
        let input = content.chars().count();
        let limit = input.clamp(512, 4096) as u32;
        let allowance = estimate_cost(model, (input + prompt_len) as u64, limit.into());
        if spent + allowance > config.budget_usd {
            return (translated, "已达到 AI 翻译预算".into());
        }
        let answer = match client.chat(
            &[Message::new("system", PANEL_SYSTEM_PROMPT), Message::new("user", content)],
            limit,
        ) {
            Ok(answer) => answer,
            Err(error) => return (translated, error.to_string()),
        };
        spent += estimate_cost(model, answer.usage.prompt_tokens, answer.usage.completion_tokens);
        let Ok(values) = serde_json::from_str::<Map<String, Value>>(&strip_code_fence(&answer.text)) else {
            return (translated, "译文格式无效".into());
        };
        for (index, source) in batch.iter().enumerate() {
            if let Some(translation) = values.get(&index.to_string()).and_then(Value::as_str)
                .filter(|translation| validate_panel_label(source, translation).is_ok()) {
                translated.insert(source.clone(), translation.into());
            }
        }
    }
    (translated, String::new())
}
