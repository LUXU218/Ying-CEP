use std::{collections::HashMap, path::PathBuf};

use serde_json::{Value, json};
use slint::{ComponentHandle, Model, ModelRc, SharedString, VecModel};

use crate::{PanelDraft, PanelWord, PanelsState, Workbench, WorkbenchApi, rpc::Rpc};

pub(crate) fn bind(ui: &Workbench, rpc: &Rpc) {
    let state = ui.global::<PanelsState>();
    let weak = ui.as_weak();
    let channel = rpc.clone();
    state.on_action(move |action| {
        if let Some(ui) = weak.upgrade() {
            perform(&ui, &channel, action.as_str());
        }
    });
    let weak = ui.as_weak();
    let channel = rpc.clone();
    state.on_select_target(move |index| {
        if let Some(ui) = weak.upgrade() {
            let state = ui.global::<PanelsState>();
            if !state.get_busy()
                && state.get_preview_mode().is_empty()
                && index >= 0
                && index != state.get_target_index()
            {
                remember(&state);
                request(
                    &state,
                    &channel,
                    "panels/action",
                    "select",
                    json!({"index":index}),
                );
            }
        }
    });
    let weak = ui.as_weak();
    state.on_select_word(move |index, selected| {
        if let Some(ui) = weak.upgrade() {
            edit_word(&ui.global::<PanelsState>(), index, |word| {
                word.selected = selected
            });
        }
    });
    let weak = ui.as_weak();
    state.on_edit_word(move |index, text| {
        if let Some(ui) = weak.upgrade() {
            edit_word(&ui.global::<PanelsState>(), index, |word| {
                word.target = text
            });
        }
    });
    let weak = ui.as_weak();
    state.on_choose_file(move |tag| {
        if let Some(ui) = weak.upgrade() {
            let (save, title, filter) = match tag.as_str() {
                "panels/folder" => (false, "选择含 CSXS/manifest.xml 的扩展目录", ""),
                "panels/jsx" => (false, "选择明文 JSX 脚本", "明文 JSX (*.jsx)|*.jsx"),
                "panels/export" => (true, "保存汉化 JSX 副本", "明文 JSX (*.jsx)|*.jsx"),
                "panels/signer" | "panels/signer-preview" => (
                    false,
                    "选择 Adobe ZXPSignCmd 4.1.103（Windows 64 位）",
                    "Adobe ZXPSignCmd (ZXPSignCmd.exe)|ZXPSignCmd.exe",
                ),
                _ => return,
            };
            ui.global::<WorkbenchApi>()
                .invoke_pick_file(tag, save, title.into(), filter.into());
        }
    });
    let weak = ui.as_weak();
    let channel = rpc.clone();
    state.on_file_selected(move |tag, path| {
        if let Some(ui) = weak.upgrade() {
            let state = ui.global::<PanelsState>();
            if path.is_empty() || state.get_busy() || !state.get_preview_mode().is_empty() {
                return;
            }
            match tag.as_str() {
                "panels/folder" | "panels/jsx" => {
                    remember(&state);
                    request(
                        &state,
                        &channel,
                        "panels/action",
                        "scan",
                        json!({"path":path.as_str()}),
                    );
                }
                "panels/export" => {
                    let mut output = PathBuf::from(path.as_str());
                    if output.extension().is_none() {
                        output.set_extension("jsx");
                    }
                    preview(&state, &channel, Some(output));
                }
                "panels/signer" | "panels/signer-preview" => {
                    request(
                        &state,
                        &channel,
                        tag.as_str(),
                        "choose-signer",
                        json!({"path":path.as_str()}),
                    );
                }
                _ => {}
            }
        }
    });
}

pub(crate) fn refresh(_: &Workbench, rpc: &Rpc) {
    rpc.send("panels/state", json!({"command":"panel","action":"state"}));
}

fn perform(ui: &Workbench, rpc: &Rpc, action: &str) {
    let state = ui.global::<PanelsState>();
    if action == "state" {
        refresh(ui, rpc);
        return;
    }
    if state.get_busy() {
        return;
    }
    if !state.get_preview_mode().is_empty() && !matches!(action, "commit" | "cancel-review") {
        return;
    }
    match action {
        "scan" | "extract" | "restore" => {
            remember(&state);
            request(&state, rpc, "panels/action", action, json!({}));
        }
        "select-all" | "select-none" => {
            let selected = action == "select-all";
            let rows: Vec<_> = state
                .get_words()
                .iter()
                .map(|mut row| {
                    row.selected = selected;
                    row
                })
                .collect();
            state.set_words(model(rows));
            recount(&state);
        }
        "translate" => {
            let labels: Vec<_> = state
                .get_words()
                .iter()
                .filter(|row| row.selected)
                .map(|row| row.source.to_string())
                .collect();
            if !labels.is_empty() {
                request(
                    &state,
                    rpc,
                    "panels/action",
                    action,
                    json!({"labels":labels}),
                );
            }
        }
        "save" => {
            remember(&state);
            request(
                &state,
                rpc,
                "panels/action",
                action,
                json!({"words":translations(&state, false)}),
            );
        }
        "preview" => preview(&state, rpc, None),
        "commit" | "cancel-review" if !state.get_preview_mode().is_empty() => {
            remember(&state);
            request(
                &state,
                rpc,
                if action == "commit" {
                    "panels/commit"
                } else {
                    "panels/cancel-review"
                },
                action,
                json!({}),
            );
        }
        _ => {}
    }
}

fn request(state: &PanelsState, rpc: &Rpc, tag: &str, action: &str, fields: Value) {
    let mut payload = match fields {
        Value::Object(fields) => fields,
        _ => serde_json::Map::new(),
    };
    payload.insert("command".into(), json!("panel"));
    payload.insert("action".into(), json!(action));
    if rpc.send(tag, Value::Object(payload)) {
        state.set_busy(true);
        state.set_status_error(false);
    }
}

fn preview(state: &PanelsState, rpc: &Rpc, output: Option<PathBuf>) {
    if state.get_translated_count() == 0 || !state.get_blocked_reason().is_empty() {
        return;
    }
    request(
        state,
        rpc,
        "panels/action",
        "preview",
        json!({
            "selected":translations(state, true),
            "words":translations(state, false),
            "output":output,
        }),
    );
}

fn model<T: Clone + 'static>(items: Vec<T>) -> ModelRc<T> {
    ModelRc::new(VecModel::from(items))
}

fn text(value: &Value) -> SharedString {
    value.as_str().unwrap_or_default().into()
}

fn translations(state: &PanelsState, selected_only: bool) -> HashMap<String, String> {
    state
        .get_words()
        .iter()
        .filter(|row| !selected_only || row.selected)
        .map(|row| (row.source.to_string(), row.target.to_string()))
        .collect()
}

fn remember(state: &PanelsState) {
    let key = state.get_target_key();
    let rows = state.get_words();
    if key.is_empty() || rows.row_count() == 0 {
        return;
    }
    let mut drafts: Vec<_> = state
        .get_drafts()
        .iter()
        .filter(|draft| draft.target_key != key)
        .collect();
    drafts.push(PanelDraft {
        target_key: key,
        words: model(rows.iter().collect()),
    });
    state.set_drafts(model(drafts));
}

fn edit_word(state: &PanelsState, index: i32, change: impl FnOnce(&mut PanelWord)) {
    if state.get_busy() || !state.get_preview_mode().is_empty() {
        return;
    }
    let rows = state.get_words();
    if let Ok(index) = usize::try_from(index)
        && let Some(mut row) = rows.row_data(index)
    {
        change(&mut row);
        rows.set_row_data(index, row);
        recount(state);
    }
}

fn recount(state: &PanelsState) {
    let mut selected = 0;
    let mut translated = 0;
    for row in state.get_words().iter().filter(|row| row.selected) {
        selected += 1;
        let target = row.target.trim();
        if !target.is_empty() && target != row.source.as_str() {
            translated += 1;
        }
    }
    state.set_selected_count(selected);
    state.set_translated_count(translated);
}

fn restore_draft(state: &PanelsState, rows: &[Value]) {
    let draft: HashMap<_, _> = state
        .get_drafts()
        .iter()
        .find(|draft| draft.target_key == state.get_target_key())
        .map(|draft| {
            draft
                .words
                .iter()
                .map(|word| (word.source.to_string(), word))
                .collect()
        })
        .unwrap_or_default();
    let words = rows
        .iter()
        .map(|row| {
            let source = text(&row["sourceText"]);
            let saved = draft.get(source.as_str());
            PanelWord {
                source,
                origin: text(&row["origin"]),
                target: saved
                    .map(|word| word.target.clone())
                    .unwrap_or_else(|| text(&row["translation"])),
                selected: saved.map_or_else(|| row["selected"] == true, |word| word.selected),
            }
        })
        .collect();
    state.set_words(model(words));
    recount(state);
}

pub(crate) fn reply(ui: &Workbench, rpc: &Rpc, tag: &str, data: Value) {
    let state = ui.global::<PanelsState>();
    let target = text(&data["targetKey"]);
    let changed_target = state.get_target_key() != target;
    state.set_target_key(target);
    state.set_target_index(data["targetIndex"].as_i64().unwrap_or(-1) as i32);
    state.set_target_labels(model(
        data["targets"]
            .as_array()
            .into_iter()
            .flatten()
            .map(|row| text(&row["label"]))
            .collect(),
    ));
    state.set_target_path(text(&data["targetPath"]));
    state.set_blocked_reason(text(&data["blockedReason"]));
    state.set_signed_copy(data["usesSignedCopy"] == true);
    state.set_has_signer(data["hasCepSigner"] == true);
    state.set_is_script(data["isScript"] == true);
    state.set_can_read(data["canRead"] == true);
    state.set_can_restore(data["canRestore"] == true);
    state.set_busy(data["busy"] == true);
    state.set_status_text(text(&data["statusText"]));
    state.set_status_error(data["error"] == true);
    if changed_target || matches!(tag, "panels/commit" | "panels/cancel-review") {
        state.set_preview_mode(Default::default());
        state.set_preview_files(Default::default());
    }
    if changed_target {
        state.set_words(Default::default());
        recount(&state);
    }
    if let Some(rows) = data["rows"].as_array() {
        restore_draft(&state, rows);
    }
    if let Some(translations) = data["translations"].as_object() {
        let rows: Vec<_> = state
            .get_words()
            .iter()
            .map(|mut row| {
                if let Some(translation) = translations.get(row.source.as_str()) {
                    row.target = text(translation);
                }
                row
            })
            .collect();
        state.set_words(model(rows));
        recount(&state);
        remember(&state);
    }
    if let Some(review) = data.get("preview") {
        let mode = review["mode"].as_str().unwrap_or_default();
        if matches!(mode, "apply" | "install" | "export") {
            state.set_preview_mode(mode.into());
            state.set_preview_target(text(&review["targetName"]));
            state.set_preview_count(review["termCount"].as_i64().unwrap_or_default() as i32);
            state.set_preview_files(model(
                review["files"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .map(text)
                    .collect(),
            ));
        }
    }
    if tag == "panels/signer-preview" && state.get_has_signer() && !state.get_status_error() {
        preview(&state, rpc, None);
    }
}

pub(crate) fn error(ui: &Workbench, _tag: &str, message: &str) {
    let state = ui.global::<PanelsState>();
    state.set_busy(false);
    state.set_status_text(message.into());
    state.set_status_error(true);
}
