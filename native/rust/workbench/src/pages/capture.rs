use std::{
    collections::{HashMap, HashSet},
    time::{SystemTime, UNIX_EPOCH},
};

use serde_json::{Value, json};
use slint::{ComponentHandle, Model, ModelRc, SharedString, VecModel};

use crate::{
    CaptureBatch, CaptureHistoryTerm, CaptureOption, CaptureState, CaptureTerm, Workbench,
    clipboard::copy_text, rpc::Rpc,
};

pub(crate) fn bind(ui: &Workbench, rpc: &Rpc) {
    let state = ui.global::<CaptureState>();
    let weak = ui.as_weak();
    let channel = rpc.clone();
    state.on_action(move |action| {
        if let Some(ui) = weak.upgrade() {
            perform(&ui, &channel, action.as_str());
        }
    });
    let channel = rpc.clone();
    state.on_enable_auto(move |enabled| {
        channel.send(
            "capture/auto",
            json!({
                "command":"set-auto-translation", "enabled":enabled, "history":false
            }),
        );
    });
}

pub(crate) fn refresh(_: &Workbench, rpc: &Rpc) {
    rpc.send(
        "capture/auto",
        json!({"command":"capture-poll","history":false}),
    );
}

fn perform(ui: &Workbench, rpc: &Rpc, action: &str) {
    let state = ui.global::<CaptureState>();
    match action {
        "capture-missing" | "corpus-full-diff" => {
            state.set_feedback(Default::default());
            rpc.send("capture/items", json!({"command": action}));
        }
        "capture-catalog" => {
            state.set_feedback(Default::default());
            rpc.send("capture/catalog", json!({"command":"capture-catalog"}));
        }
        "poll-catalog" => {
            rpc.send("capture/catalog", json!({"command":"capture-catalog-poll"}));
        }
        "effect-options" => fetch_options(&state, rpc),
        "choose-option" => choose_option(&state),
        "save-option" => {
            if let Some(option) = selected_option(&state) {
                rpc.send("capture/option-saved", json!({
                    "command":"save-effect-option", "effect":option.term.effect.as_str(),
                    "parameter":option.term.parameter.as_str(), "en":option.term.source.as_str(),
                    "zh":state.get_option_target().trim(),
                }));
            }
        }
        "filter-terms" => filter_terms(&state),
        "stage-term" => stage_term(&state),
        "parse" => parse_pasted_terms(&state),
        "copy" => {
            let text = state
                .get_terms()
                .iter()
                .map(|row| row.source.to_string())
                .collect::<Vec<_>>()
                .join("\n");
            match copy_text(&text) {
                Ok(()) => feedback(&state, "已复制英文清单", false),
                Err(error) => feedback(&state, &error, true),
            }
        }
        "commit-words" => {
            let staged: Vec<_> = state
                .get_terms()
                .iter()
                .filter(|row| !row.target.trim().is_empty())
                .collect();
            let pairs: Vec<_> = staged
                .iter()
                .map(|row| {
                    json!({
                        "en":row.source.as_str(), "zh":row.target.as_str()
                    })
                })
                .collect();
            if !pairs.is_empty()
                && rpc.send(
                    "capture/committed",
                    json!({"command":"commit-captured-words","pairs":pairs}),
                )
            {
                state.set_submitted_terms(model(staged));
            }
        }
        "poll-auto" => refresh(ui, rpc),
        "capture-history" => {
            rpc.send("capture/auto", json!({"command":"capture-history"}));
        }
        "translate-composition" => {
            rpc.send(
                "capture/auto",
                json!({"command":"translate-composition","history":true}),
            );
        }
        "choose-batch" | "filter-history" => filter_history(&state),
        "lock-history" => {
            if let Some(batch) = selected_batch(&state)
                && let Some(index) = usize::try_from(state.get_history_index()).ok()
                && let Some(row) = state.get_history_terms().row_data(index)
            {
                rpc.send(
                    "capture/history-updated",
                    json!({
                        "command":"lock-auto-translation", "batchId":batch.id.as_str(),
                        "kind":row.term.kind.as_str(), "effect":row.term.effect.as_str(),
                        "parameter":row.term.parameter.as_str(), "en":row.term.source.as_str(),
                        "zh":state.get_history_target().trim(),
                    }),
                );
            }
        }
        "undo-history" => {
            if let Some(batch) = selected_batch(&state) {
                rpc.send(
                    "capture/history-updated",
                    json!({
                        "command":"undo-auto-translation", "batchId":batch.id.as_str()
                    }),
                );
            }
        }
        _ => {}
    }
}

fn model<T: Clone + 'static>(items: Vec<T>) -> ModelRc<T> {
    ModelRc::new(VecModel::from(items))
}

fn text(value: &Value) -> SharedString {
    value.as_str().unwrap_or_default().into()
}

fn term(data: &Value) -> CaptureTerm {
    let reason = data["reason"]
        .as_str()
        .or_else(|| data["why"].as_str())
        .unwrap_or_default();
    CaptureTerm {
        source: text(&data["en"]),
        target: text(&data["zh"]),
        kind: data["kind"].as_str().unwrap_or("param").into(),
        effect: text(&data["effect"]),
        parameter: text(&data["parameter"]),
        reason: reason.into(),
    }
}

fn feedback(state: &CaptureState, message: &str, error: bool) {
    state.set_feedback(message.into());
    state.set_feedback_error(error);
}

fn filter_terms(state: &CaptureState) {
    let terms = state.get_terms();
    let kind = match state.get_term_filter() {
        1 => "param",
        2 => "enum",
        3 => "manual",
        _ => "",
    };
    state.set_displayed_terms(model(
        terms
            .iter()
            .filter(|row| kind.is_empty() || row.kind == kind)
            .collect(),
    ));
    state.set_filled(
        terms
            .iter()
            .filter(|row| !row.target.trim().is_empty())
            .count() as i32,
    );
}

fn stage_term(state: &CaptureState) {
    let source = state.get_term_source();
    let target = state.get_term_target();
    let mut rows: Vec<_> = state.get_terms().iter().collect();
    if let Some(row) = rows.iter_mut().find(|row| row.source == source) {
        row.target = target.trim().into();
        state.set_terms(model(rows));
        filter_terms(state);
    }
    state.set_term_source(Default::default());
}

fn parse_pasted_terms(state: &CaptureState) {
    let mut rows: Vec<_> = state.get_terms().iter().collect();
    for line in state.get_paste().lines() {
        let line = line.trim();
        let split = ["→", "->", "=", "\t"]
            .iter()
            .filter_map(|separator| line.find(separator).map(|at| (at, separator.len())))
            .min_by_key(|&(at, _)| at);
        let (source, target) = match split {
            Some((at, size)) => (line[..at].trim(), line[at + size..].trim()),
            None => (line, ""),
        };
        if source.is_empty() {
            continue;
        }
        if let Some(existing) = rows.iter_mut().find(|row| row.source.as_str() == source) {
            if !target.is_empty() {
                existing.target = target.into();
            }
        } else {
            rows.push(CaptureTerm {
                source: source.into(),
                target: target.into(),
                kind: "manual".into(),
                ..Default::default()
            });
        }
    }
    state.set_terms(model(rows));
    state.set_paste(Default::default());
    if matches!(state.get_term_filter(), 1 | 2) {
        state.set_term_filter(0);
    }
    filter_terms(state);
}

fn fetch_options(state: &CaptureState, rpc: &Rpc) {
    rpc.send(
        "capture/options",
        json!({
            "command":"effect-options","includeVerified":state.get_include_verified()
        }),
    );
}

fn selected_option(state: &CaptureState) -> Option<CaptureOption> {
    let index = usize::try_from(state.get_option_index()).ok()?;
    state.get_options().row_data(index)
}

fn choose_option(state: &CaptureState) {
    let target = selected_option(state)
        .map(|row| row.term.target)
        .unwrap_or_default();
    state.set_option_target(target);
}

fn selected_batch(state: &CaptureState) -> Option<CaptureBatch> {
    let index = usize::try_from(state.get_batch_index()).ok()?;
    state.get_batches().row_data(index)
}

fn filter_history(state: &CaptureState) {
    let filter = state.get_history_filter();
    let entries = selected_batch(state)
        .map(|batch| {
            batch
                .rows
                .iter()
                .filter(|row| match filter {
                    1 => row.term.kind == "param",
                    2 => row.term.kind == "enum",
                    3 => row.locked,
                    _ => true,
                })
                .collect()
        })
        .unwrap_or_default();
    state.set_history_terms(model(entries));
    state.set_history_index(-1);
    state.set_history_target(Default::default());
    state.set_confirm_undo(false);
}

fn history_age(created: &Value) -> String {
    if let Some(created) = created.as_str() {
        return created.to_owned();
    }
    let Some(created) = created.as_u64() else {
        return String::new();
    };
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs();
    match now.saturating_sub(created) {
        0..=59 => "刚刚".into(),
        elapsed @ 60..=3599 => format!("{} 分钟前", elapsed / 60),
        elapsed @ 3600..=86399 => format!("{} 小时前", elapsed / 3600),
        elapsed => format!("{} 天前", elapsed / 86400),
    }
}

pub(crate) fn observe_auto(ui: &Workbench, data: &Value) {
    if !data.is_object() {
        return;
    }
    let state = ui.global::<CaptureState>();
    state.set_auto_available(data["available"] == true);
    state.set_auto_enabled(data["enabled"] == true);
    state.set_auto_running(data["running"] == true);
    state.set_auto_can_retry(data["canRetry"] == true);
    state.set_auto_status(text(&data["status"]));
    state.set_pending(model(
        data["pending"]
            .as_array()
            .into_iter()
            .flatten()
            .map(term)
            .collect(),
    ));
    if let Some(history) = data["history"].as_array() {
        let selected = selected_batch(&state).map(|batch| batch.id);
        let batches: Vec<_> = history
            .iter()
            .map(|batch| {
                let count = batch["count"].as_u64().unwrap_or_default();
                let origin = batch["origin"].as_str().unwrap_or_default();
                let created = history_age(&batch["created"]);
                let label = [origin.to_owned(), created, format!("{count} 条")]
                    .into_iter()
                    .filter(|part| !part.is_empty())
                    .collect::<Vec<_>>()
                    .join(" · ");
                let rows: Vec<_> = batch["rows"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .map(|row| CaptureHistoryTerm {
                        term: term(row),
                        locked: row["locked"] == true,
                    })
                    .collect();
                CaptureBatch {
                    id: text(&batch["id"]),
                    label: label.into(),
                    rows: model(rows),
                }
            })
            .collect();
        let index = batches
            .iter()
            .position(|batch| Some(&batch.id) == selected.as_ref())
            .map_or(if batches.is_empty() { -1 } else { 0 }, |index| {
                index as i32
            });
        state.set_batch_labels(model(
            batches.iter().map(|batch| batch.label.clone()).collect(),
        ));
        state.set_batches(model(batches));
        state.set_batch_index(index);
        filter_history(&state);
    }
}

pub(crate) fn reply(ui: &Workbench, rpc: &Rpc, tag: &str, data: Value) {
    let state = ui.global::<CaptureState>();
    match tag {
        "capture/items" | "capture/catalog" => {
            if tag == "capture/catalog" {
                state.set_catalog_running(data["running"] == true);
            }
            if data["running"] == true {
                return;
            }
            if let Some(items) = data["items"].as_array() {
                let mut seen = HashSet::new();
                let rows = state
                    .get_terms()
                    .iter()
                    .filter(|row| row.kind == "manual" || !row.target.trim().is_empty())
                    .chain(items.iter().map(term))
                    .filter(|row| !row.source.is_empty() && seen.insert(row.source.to_lowercase()))
                    .collect();
                state.set_terms(model(rows));
                state.set_seen(data["seen"].as_u64().unwrap_or_default() as i32);
                filter_terms(&state);
            }
            let message = data["message"]
                .as_str()
                .map(str::to_owned)
                .unwrap_or_else(|| {
                    data["channels"]
                        .as_array()
                        .into_iter()
                        .flatten()
                        .filter_map(Value::as_str)
                        .collect::<Vec<_>>()
                        .join("；")
                });
            state.set_capture_message(message.into());
        }
        "capture/options" => {
            let selected = selected_option(&state).map(|option| option.term);
            let options: Vec<_> = data["options"]
                .as_array()
                .into_iter()
                .flatten()
                .map(|row| CaptureOption {
                    label: text(&row["label"]),
                    term: term(row),
                })
                .collect();
            let index = options
                .iter()
                .position(|option| {
                    selected.as_ref().is_some_and(|old| {
                        option.term.effect == old.effect
                            && option.term.parameter == old.parameter
                            && option.term.source == old.source
                    })
                })
                .map_or(if options.is_empty() { -1 } else { 0 }, |index| {
                    index as i32
                });
            state.set_option_labels(model(
                options.iter().map(|option| option.label.clone()).collect(),
            ));
            state.set_options(model(options));
            state.set_option_index(index);
            state.set_option_message(text(&data["message"]));
            choose_option(&state);
        }
        "capture/committed" => {
            if data["saved"].as_u64().unwrap_or_default() != 0 {
                let submitted: HashMap<_, _> = state
                    .get_submitted_terms()
                    .iter()
                    .map(|row| (row.source.to_string(), row.target))
                    .collect();
                let rows = state
                    .get_terms()
                    .iter()
                    .filter(|row| submitted.get(row.source.as_str()) != Some(&row.target))
                    .collect();
                state.set_terms(model(rows));
                filter_terms(&state);
                rpc.send("capture/items", json!({"command":"capture-missing"}));
            }
            state.set_submitted_terms(Default::default());
            feedback(&state, data["message"].as_str().unwrap_or_default(), false);
        }
        "capture/option-saved" => {
            feedback(&state, data["message"].as_str().unwrap_or_default(), false);
            fetch_options(&state, rpc);
        }
        "capture/auto" => observe_auto(ui, &data),
        "capture/history-updated" => {
            feedback(&state, data["message"].as_str().unwrap_or_default(), false);
            rpc.send("capture/auto", json!({"command":"capture-history"}));
        }
        _ => {}
    }
}

pub(crate) fn error(ui: &Workbench, tag: &str, message: &str) {
    let state = ui.global::<CaptureState>();
    if tag == "capture/committed" {
        state.set_submitted_terms(Default::default());
    }
    if tag == "capture/catalog" {
        state.set_catalog_running(false);
    }
    feedback(&state, message, true);
}
