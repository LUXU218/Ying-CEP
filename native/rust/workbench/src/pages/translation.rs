use serde_json::{Value, json};
use slint::{ComponentHandle, Model, ModelRc, SharedString, VecModel};

use crate::{TranslationDraft, TranslationProvider, TranslationState, Workbench, rpc::Rpc};

pub(crate) fn bind(ui: &Workbench, rpc: &Rpc) {
    let state = ui.global::<TranslationState>();
    let weak = ui.as_weak();
    state.on_choose_provider(move |label| {
        if let Some(ui) = weak.upgrade() {
            let state = ui.global::<TranslationState>();
            let providers = state.get_providers();
            if let Some((index, provider)) = providers
                .iter()
                .enumerate()
                .find(|(_, row)| row.label == label)
                && state.get_provider_index() != index as i32
            {
                state.set_provider_index(index as i32);
                state.set_endpoint(provider.base_url);
                state.set_model_name(provider.model);
            }
        }
    });

    let weak = ui.as_weak();
    let channel = rpc.clone();
    state.on_action(move |action| {
        if let Some(ui) = weak.upgrade() {
            perform(&ui, &channel, action.as_str());
        }
    });

    let channel = rpc.clone();
    state.on_edit_draft(move |source, target| {
        channel.send(
            "translation/draft",
            json!({
                "command": "edit-draft", "key": source.as_str(), "zh": target.as_str()
            }),
        );
    });
}

pub(crate) fn refresh(ui: &Workbench, rpc: &Rpc) {
    rpc.send(
        "translation/settings",
        json!({"command":"translation-settings"}),
    );
    rpc.send("translation/draft", json!({"command":"poll-translation"}));
    if ui.global::<TranslationState>().get_checking() {
        rpc.send(
            "translation/connection",
            json!({"command":"translation-connection-state"}),
        );
    }
}

fn perform(ui: &Workbench, rpc: &Rpc, action: &str) {
    let state = ui.global::<TranslationState>();
    if action == "poll" {
        if state.get_running() {
            rpc.send("translation/draft", json!({"command":"poll-translation"}));
        }
        if state.get_checking() {
            rpc.send(
                "translation/connection",
                json!({"command":"translation-connection-state"}),
            );
        }
        return;
    }
    state.set_form_error(Default::default());
    match action {
        "save" | "save-and-test" | "clear-key" => {
            let request = match settings_request(&state, action == "clear-key") {
                Ok(request) => request,
                Err(error) => {
                    state.set_form_error(error.into());
                    return;
                }
            };
            let tag = if action == "save-and-test" {
                "translation/settings-test"
            } else {
                "translation/settings-saved"
            };
            rpc.send(tag, request);
        }
        "restore-key" => {
            rpc.send(
                "translation/settings",
                json!({"command":"restore-translation-key"}),
            );
        }
        "translate-plugins" | "translate-selected" | "retry" => {
            let mut names: Vec<_> = match action {
                "translate-selected" => state
                    .get_selected_names()
                    .iter()
                    .map(|name| name.to_string())
                    .collect(),
                "retry" => state
                    .get_draft()
                    .iter()
                    .filter(|row| row.target.is_empty() && row.status != "conflict")
                    .map(|row| row.source.to_string())
                    .collect(),
                _ => Vec::new(),
            };
            names.retain(|name| !name.trim().is_empty());
            if action != "translate-plugins" && names.is_empty() {
                return;
            }
            rpc.send(
                "translation/draft",
                json!({"command":"translate","names":names}),
            );
        }
        "cancel-translation" | "accept-draft" | "discard-draft" => {
            rpc.send("translation/draft", json!({"command":action}));
        }
        _ => {}
    }
}

fn settings_request(state: &TranslationState, clear_key: bool) -> Result<Value, &'static str> {
    let index = usize::try_from(state.get_provider_index()).ok();
    let provider = index
        .and_then(|index| state.get_providers().row_data(index))
        .ok_or("请选择服务商")?;
    let budget = state
        .get_budget()
        .trim()
        .parse::<f64>()
        .ok()
        .filter(|amount| amount.is_finite() && *amount >= 0.0)
        .ok_or("预算应为非负数字")?;
    let temperature = state
        .get_temperature()
        .trim()
        .parse::<f64>()
        .ok()
        .filter(|value| (0.0..=2.0).contains(value))
        .ok_or("温度应为 0 到 2 之间的数字")?;
    let batch = state
        .get_batch_size()
        .trim()
        .parse::<i32>()
        .ok()
        .filter(|value| (1..=200).contains(value))
        .ok_or("每批条数应在 1–200 之间")?;
    let concurrency = state
        .get_concurrency()
        .trim()
        .parse::<i32>()
        .ok()
        .filter(|value| (1..=8).contains(value))
        .ok_or("并发应在 1–8 之间")?;
    let secret = state.get_secret();
    let key = if clear_key {
        Some("")
    } else {
        Some(secret.trim()).filter(|value| !value.is_empty())
    };
    Ok(json!({
        "command": "save-translation-settings",
        "key": key,
        "config": {
            "provider": provider.key.as_str(), "base_url": state.get_endpoint().trim(),
            "model": state.get_model_name().trim(), "batch_size": batch, "concurrency": concurrency,
            "budget_usd": budget, "temperature": temperature, "use_cache": state.get_cache_enabled(),
        }
    }))
}

fn text(value: &Value) -> SharedString {
    value.as_str().unwrap_or_default().into()
}

fn numeric_text(value: &Value) -> SharedString {
    value
        .as_number()
        .map(|number| number.to_string())
        .unwrap_or_default()
        .into()
}

pub(crate) fn reply(ui: &Workbench, rpc: &Rpc, tag: &str, data: Value) {
    let state = ui.global::<TranslationState>();
    match tag {
        "translation/settings" | "translation/settings-saved" | "translation/settings-test" => {
            let providers: Vec<_> = data["providers"]
                .as_array()
                .into_iter()
                .flatten()
                .map(|row| TranslationProvider {
                    key: text(&row["key"]),
                    label: text(&row["label"]),
                    base_url: text(&row["baseUrl"]),
                    model: text(&row["model"]),
                })
                .collect();
            let labels: Vec<_> = providers.iter().map(|row| row.label.clone()).collect();
            let index = providers
                .iter()
                .position(|row| row.key.as_str() == data["provider"].as_str().unwrap_or_default());
            state.set_providers(ModelRc::new(VecModel::from(providers)));
            state.set_provider_labels(ModelRc::new(VecModel::from(labels)));
            state.set_provider_index(index.map_or(-1, |index| index as i32));
            state.set_endpoint(text(&data["baseUrl"]));
            state.set_model_name(text(&data["model"]));
            state.set_budget(numeric_text(&data["budget"]));
            state.set_batch_size(numeric_text(&data["batch"]));
            state.set_concurrency(numeric_text(&data["concurrency"]));
            state.set_temperature(numeric_text(&data["temperature"]));
            state.set_cache_enabled(data["useCache"] == true);
            state.set_has_key(data["hasKey"] == true);
            state.set_can_restore_key(data["keyCanRestore"] == true);
            state.set_key_hint(text(&data["keyMasked"]));
            if data["saved"] == false {
                state.set_form_error("无法保存翻译设置".into());
            } else if tag != "translation/settings" {
                state.set_secret(Default::default());
                if tag == "translation/settings-test" {
                    rpc.send(
                        "translation/connection",
                        json!({"command":"test-translation-connection"}),
                    );
                } else {
                    state.set_connection_error(false);
                    state.set_connection_message("已保存".into());
                }
            }
        }
        "translation/connection" => {
            state.set_checking(data["state"] == "checking");
            state.set_connection_error(data["state"] == "error");
            state.set_connection_message(text(&data["message"]));
        }
        "translation/draft" => {
            state.set_running(data["running"] == true);
            state.set_progress((data["progress"].as_f64().unwrap_or(0.0) / 100.0) as f32);
            state.set_progress_text(text(&data["progressText"]));
            state.set_cost_text(text(&data["costText"]));
            state.set_summary(text(&data["draftSummary"]));
            state.set_acceptable_count(
                data["draftAcceptableCount"].as_i64().unwrap_or_default() as i32
            );
            state.set_can_retry(data["draftCanRetry"] == true);
            state.set_stale(data["draftStale"] == true);
            let draft: Vec<_> = data["draft"]
                .as_array()
                .into_iter()
                .flatten()
                .map(|row| TranslationDraft {
                    source: text(&row["en"]),
                    target: text(&row["zh"]),
                    status: text(&row["status"]),
                    reason: text(&row["reason"]),
                })
                .collect();
            state.set_draft(ModelRc::new(VecModel::from(draft)));
        }
        _ => {}
    }
}
