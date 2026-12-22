use std::{
    cell::RefCell,
    collections::{BTreeMap, BTreeSet},
    rc::Rc,
    time::Duration,
};

use serde_json::{Value, json};
use slint::{ComponentHandle, Model, ModelRc, SharedString, Timer, TimerMode, VecModel};

use crate::{
    DictionaryRow, DictionaryState, EffectNameRow, NamesState, Workbench, WorkbenchApi,
    clipboard::copy_text, rpc::Rpc,
};

const NAMES: &str = "names/list";
const SAVE_NAME: &str = "names/save-name";
const CLEAR_NAMES: &str = "names/clear-selected";
const BATCH_PREVIEW: &str = "names/batch-preview";
const BATCH_WRITE: &str = "names/batch-write";
const DICTIONARY: &str = "names/dictionary";
const DICTIONARY_ADD: &str = "names/dictionary-add";
const DICTIONARY_SAVE: &str = "names/dictionary-save";
const DICTIONARY_SCOPED: &str = "names/dictionary-scoped";
const DICTIONARY_CLEAR: &str = "names/dictionary-clear";
const DICTIONARY_UNDO: &str = "names/dictionary-undo";
const PACK_PREVIEW: &str = "names/pack-preview/";
const PACK_IMPORT: &str = "names/pack-import";
const PACK_EXPORT: &str = "names/pack-export";
const EFFECTS_IMPORT: &str = "names/effects-import";

thread_local! {
    static STATE: RefCell<State> = RefCell::new(State::default());
}

#[derive(Default)]
struct State {
    names: Vec<EffectName>,
    effect_names: BTreeSet<SharedString>,
    dictionary: Vec<DictionaryWord>,
    shown_names: Rc<VecModel<EffectNameRow>>,
    shown_dictionary: Rc<VecModel<DictionaryRow>>,
    selected: BTreeSet<SharedString>,
    vendors: Vec<String>,
    suites: Vec<SharedString>,
    dictionary_visited: bool,
    dictionary_refresh: bool,
    preview_in_flight: Option<(String, String)>,
    pack_id: u64,
    pack_path: Option<String>,
    dictionary_search: Timer,
}

struct EffectName {
    row: EffectNameRow,
    english_folded: String,
    chinese_folded: String,
    translated: bool,
    status: String,
}

impl EffectName {
    fn from_json(data: &Value) -> Self {
        let en = string(data, "en");
        let zh = string(data, "zh");
        Self {
            row: EffectNameRow {
                en: en.into(),
                zh: zh.into(),
                vendor: string(data, "vendor").into(),
                suite: string(data, "suite").into(),
                status: string(data, "statusText").into(),
                slot: count(data, "slot"),
                locked: data["locked"] == true,
                selected: false,
            },
            english_folded: en.to_lowercase(),
            chinese_folded: zh.to_lowercase(),
            translated: zh
                .chars()
                .any(|character| ('\u{4e00}'..='\u{9fff}').contains(&character)),
            status: string(data, "status").into(),
        }
    }
}

struct DictionaryWord {
    row: DictionaryRow,
    english_folded: String,
    chinese_folded: String,
    scope_folded: String,
    hidden_by_effect: bool,
}

impl DictionaryWord {
    fn from_json(data: &Value) -> Self {
        let en = string(data, "key");
        let zh = string(data, "zh");
        let scope_label = string(data, "scopeLabel");
        let layer = match string(data, "layer") {
            "builtin" => "内置",
            "pack" => "词典包",
            "user" => "用户",
            "user_locked" => "已锁定",
            "auto" => "自动补译",
            "auto_locked" => "补译锁定",
            _ => "",
        };
        Self {
            row: DictionaryRow {
                en: en.into(),
                zh: zh.into(),
                layer: layer.into(),
                gauge: string(data, "gauge").into(),
                scope_key: string(data, "scopeKey").into(),
                scope_label: scope_label.into(),
                locked: data["locked"] == true,
            },
            english_folded: en.to_lowercase(),
            chinese_folded: zh.to_lowercase(),
            scope_folded: scope_label.to_lowercase(),
            hidden_by_effect: false,
        }
    }
}

pub(crate) fn bind(ui: &Workbench, rpc: &Rpc) {
    let names = ui.global::<NamesState>();
    let dict = ui.global::<DictionaryState>();
    STATE.with(|state| {
        let state = state.borrow();
        names.set_rows(ModelRc::from(state.shown_names.clone()));
        dict.set_rows(ModelRc::from(state.shown_dictionary.clone()));
    });
    names.set_vendors(strings([SharedString::from("全部厂商")]));
    names.set_suite_index(-1);

    let weak = ui.as_weak();
    names.on_filter(move || {
        if let Some(ui) = weak.upgrade() {
            update_names(&ui);
        }
    });
    let weak = ui.as_weak();
    names.on_toggle(move |name, checked| {
        if let Some(ui) = weak.upgrade() {
            STATE.with(|state| toggle(&mut state.borrow_mut().selected, name, checked));
            update_selection(&ui);
        }
    });
    let weak = ui.as_weak();
    names.on_select_all(move |checked| {
        if let Some(ui) = weak.upgrade() {
            STATE.with(|state| {
                let mut state = state.borrow_mut();
                if checked {
                    let State { selected, shown_names, .. } = &mut *state;
                    selected.extend(shown_names.iter().map(|row| row.en));
                } else {
                    state.selected.clear();
                }
            });
            update_selection(&ui);
        }
    });
    let weak = ui.as_weak();
    names.on_select_suite(move |index, checked| {
        if let Some(ui) = weak.upgrade() {
            STATE.with(|state| {
                let mut state = state.borrow_mut();
                let Some(suite) = usize::try_from(index)
                    .ok()
                    .and_then(|index| state.suites.get(index))
                    .cloned()
                else {
                    return;
                };
                let State { selected, shown_names, .. } = &mut *state;
                for row in shown_names.iter().filter(|row| row.suite == suite) {
                    toggle(selected, row.en, checked);
                }
            });
            update_selection(&ui);
        }
    });
    let command = rpc.clone();
    names.on_save_name(move |en, zh| {
        command.send(
            SAVE_NAME,
            json!({"command":"save-name","key":en.as_str(),"zh":zh.as_str()}),
        );
    });
    let command = rpc.clone();
    names.on_clear_selected(move || {
        let names: Vec<_> = selected_names()
            .into_iter()
            .map(|name| name.to_string())
            .collect();
        if !names.is_empty() {
            command.send(
                CLEAR_NAMES,
                json!({"command":"batch-clear-names","names":names}),
            );
        }
    });
    let weak = ui.as_weak();
    names.on_copy_selection(move |translated| {
        let Some(ui) = weak.upgrade() else { return };
        let text = STATE.with(|state| {
            state
                .borrow()
                .shown_names
                .iter()
                .filter(|row| row.selected)
                .map(|row| {
                    if translated {
                        row.zh.to_string()
                    } else {
                        row.en.to_string()
                    }
                })
                .collect::<Vec<_>>()
                .join("\n")
        });
        copy(&ui, &text);
    });
    let weak = ui.as_weak();
    names.on_open_batch(move || {
        let Some(ui) = weak.upgrade() else { return };
        let names = ui.global::<NamesState>();
        let left = selected_names()
            .iter()
            .map(SharedString::as_str)
            .collect::<Vec<_>>()
            .join("\n");
        names.set_batch_left(left.into());
        names.set_batch_right("".into());
        names.set_batch_preview("粘贴后显示写入预览".into());
        names.set_batch_can_write(false);
    });
    let weak = ui.as_weak();
    let command = rpc.clone();
    names.on_preview_batch(move || {
        if let Some(ui) = weak.upgrade() {
            preview_batch(&ui, &command);
        }
    });
    let weak = ui.as_weak();
    let command = rpc.clone();
    names.on_write_batch(move || {
        let Some(ui) = weak.upgrade() else { return };
        let names = ui.global::<NamesState>();
        if names.get_batch_can_write() {
            command.send(
                BATCH_WRITE,
                json!({"command":"write-batch-names",
                "left":names.get_batch_left().as_str(),"right":names.get_batch_right().as_str()}),
            );
            names.set_batch_can_write(false);
        }
    });
    let weak = ui.as_weak();
    names.on_copy_batch(move || {
        if let Some(ui) = weak.upgrade() {
            copy(&ui, ui.global::<NamesState>().get_batch_left().as_str());
        }
    });
    let weak = ui.as_weak();
    let command = rpc.clone();
    names.on_open_dictionary(move || {
        if let Some(ui) = weak.upgrade() {
            request_dictionary(&ui, &command);
        }
    });
    bind_dictionary(ui, rpc);
}

fn bind_dictionary(ui: &Workbench, rpc: &Rpc) {
    let dict = ui.global::<DictionaryState>();
    let weak = ui.as_weak();
    dict.on_filter(move || {
        let weak = weak.clone();
        STATE.with(|state| {
            state.borrow().dictionary_search.start(
                TimerMode::SingleShot, Duration::from_millis(50), move || {
                    if let Some(ui) = weak.upgrade() { update_dictionary(&ui); }
                },
            );
        });
    });
    let weak = ui.as_weak();
    let command = rpc.clone();
    dict.on_add_entry(move || {
        let Some(ui) = weak.upgrade() else { return };
        let dict = ui.global::<DictionaryState>();
        let en = dict.get_new_en();
        let zh = dict.get_new_zh();
        if !en.trim().is_empty() && !zh.trim().is_empty() {
            dictionary_command(
                &ui,
                &command,
                DICTIONARY_ADD,
                json!({"command":"save-word","key":en.as_str(),"zh":zh.as_str()}),
            );
        }
    });
    let weak = ui.as_weak();
    let command = rpc.clone();
    dict.on_save_entry(move |en, scope, zh| {
        let Some(ui) = weak.upgrade() else { return };
        if scope.is_empty() {
            dictionary_command(
                &ui,
                &command,
                DICTIONARY_SAVE,
                json!({"command":"save-word","key":en.as_str(),"zh":zh.as_str()}),
            );
        } else {
            dictionary_command(
                &ui,
                &command,
                DICTIONARY_SCOPED,
                json!({"command":"save-scoped-word","key":scope.as_str(),"zh":zh.as_str()}),
            );
        }
    });
    let weak = ui.as_weak();
    let command = rpc.clone();
    dict.on_choose_file(move |action| {
        let Some(ui) = weak.upgrade() else {
            return false;
        };
        choose_file(&ui, &command, action.as_str())
    });
    let weak = ui.as_weak();
    let command = rpc.clone();
    dict.on_import_pack(move || {
        let Some(ui) = weak.upgrade() else { return };
        let dict = ui.global::<DictionaryState>();
        if dict.get_pack_preview_ready()
            && dict.get_pack_verified()
            && let Some(path) = STATE.with(|state| state.borrow_mut().pack_path.take())
        {
            dictionary_command(
                &ui,
                &command,
                PACK_IMPORT,
                json!({"command":"import-pack","path":path}),
            );
            dict.set_pack_preview_ready(false);
        }
    });
    let weak = ui.as_weak();
    let command = rpc.clone();
    dict.on_clear_dictionary(move || {
        if let Some(ui) = weak.upgrade() {
            dictionary_command(
                &ui,
                &command,
                DICTIONARY_CLEAR,
                json!({"command":"stop-and-clear-dictionary"}),
            );
        }
    });
    let weak = ui.as_weak();
    let command = rpc.clone();
    dict.on_undo_clear(move || {
        if let Some(ui) = weak.upgrade() {
            dictionary_command(
                &ui,
                &command,
                DICTIONARY_UNDO,
                json!({"command":"undo-clear-dictionary"}),
            );
        }
    });
}

pub(crate) fn selected_names() -> Vec<SharedString> {
    STATE.with(|state| {
        state
            .borrow()
            .shown_names
            .iter()
            .filter(|row| row.selected)
            .map(|row| row.en)
            .collect()
    })
}

pub(crate) fn refresh(ui: &Workbench, rpc: &Rpc) {
    let names = ui.global::<NamesState>();
    names.set_scanned(ui.get_scanned());
    if ui.get_scanned() && !names.get_loading() && rpc.send(NAMES, json!({"command":"names"})) {
        names.set_loading(true);
    } else if !ui.get_scanned() {
        STATE.with(|state| {
            let mut state = state.borrow_mut();
            state.names.clear();
            state.effect_names.clear();
            state.selected.clear();
        });
        update_names(ui);
        refresh_dictionary(ui);
    }
    if STATE.with(|state| state.borrow().dictionary_visited) {
        request_dictionary(ui, rpc);
    }
}

fn request_dictionary(ui: &Workbench, rpc: &Rpc) {
    let dict = ui.global::<DictionaryState>();
    STATE.with(|state| state.borrow_mut().dictionary_visited = true);
    if dict.get_loading() {
        STATE.with(|state| state.borrow_mut().dictionary_refresh = true);
    } else if rpc.send(DICTIONARY, json!({"command":"dictionary"})) {
        dict.set_loading(true);
    }
}

fn dictionary_command(ui: &Workbench, rpc: &Rpc, tag: &str, value: Value) {
    let dict = ui.global::<DictionaryState>();
    if !dict.get_busy() && rpc.send(tag, value) {
        dict.set_busy(true);
        dict.set_notice("".into());
    }
}

pub(crate) fn reply(ui: &Workbench, rpc: &Rpc, tag: &str, data: Value) {
    let names = ui.global::<NamesState>();
    let dict = ui.global::<DictionaryState>();
    if let Some(id) = tag.strip_prefix(PACK_PREVIEW) {
        if id.parse::<u64>().ok() == Some(STATE.with(|state| state.borrow().pack_id)) {
            dict.set_pack_summary(string(&data, "preview").into());
            dict.set_pack_verified(data["verified"] == true);
            dict.set_pack_preview_ready(true);
        }
        return;
    }
    match tag {
        NAMES => {
            names.set_loading(false);
            if ui.get_scanned() { ingest_names(ui, &data); }
        }
        SAVE_NAME => {
            if data["row"].is_object() {
                STATE.with(|state| {
                    let mut state = state.borrow_mut();
                    let updated = EffectName::from_json(&data["row"]);
                    if let Some(row) = state
                        .names
                        .iter_mut()
                        .find(|row| row.row.en == updated.row.en)
                    {
                        *row = updated;
                    }
                });
                update_names(ui);
            }
            names.set_notice(string(&data, "message").into());
        }
        CLEAR_NAMES | BATCH_WRITE => {
            if tag == CLEAR_NAMES {
                STATE.with(|state| state.borrow_mut().selected.clear());
            }
            names.set_notice(string(&data, "message").into());
            refresh(ui, rpc);
        }
        BATCH_PREVIEW => {
            if !take_preview_is_current(ui) {
                preview_batch(ui, rpc);
                return;
            }
            let pairs = count(&data, "pairs");
            let ordered = count(&data, "zhMapped");
            let skipped = count(&data, "zhSkipped");
            let new = count(&data, "pairsUnknown");
            let unknown = count(&data, "unknown");
            let mut parts = Vec::new();
            if ordered > 0 {
                parts.push(format!("按左栏顺序写入 {ordered} 条"));
            }
            if pairs > 0 {
                parts.push(format!("按原名写入 {pairs} 条"));
            }
            if skipped > 0 {
                parts.push(format!("{skipped} 行无对应原名"));
            }
            if new > 0 {
                parts.push(format!("{new} 条仅写入词典"));
            }
            if unknown > 0 {
                parts.push(format!("{unknown} 行无法识别"));
            }
            names.set_batch_can_write(pairs + ordered > 0);
            names.set_batch_preview(if parts.is_empty() {
                "没有可写入的译文".into()
            } else {
                parts.join(" · ").into()
            });
        }
        DICTIONARY | DICTIONARY_ADD | DICTIONARY_SAVE | DICTIONARY_CLEAR | DICTIONARY_UNDO => {
            if tag == DICTIONARY {
                dict.set_loading(false);
            } else {
                dict.set_busy(false);
            }
            ingest_dictionary(ui, &data);
            match tag {
                DICTIONARY_ADD => {
                    dict.set_new_en("".into());
                    dict.set_new_zh("".into());
                    dict.set_notice("已保存词条".into());
                }
                DICTIONARY_SAVE => dict.set_notice("已保存词条".into()),
                DICTIONARY_CLEAR => dict.set_notice("词典已清空".into()),
                DICTIONARY_UNDO => dict.set_notice("已撤销清空".into()),
                _ => {}
            }
            if matches!(tag, DICTIONARY_CLEAR | DICTIONARY_UNDO)
                && ui.get_scanned()
                && !names.get_loading()
                && rpc.send(NAMES, json!({"command":"names"}))
            {
                names.set_loading(true);
            }
            if tag == DICTIONARY
                && STATE.with(|state| std::mem::take(&mut state.borrow_mut().dictionary_refresh))
            {
                request_dictionary(ui, rpc);
            }
        }
        DICTIONARY_SCOPED | EFFECTS_IMPORT | PACK_IMPORT => {
            dict.set_busy(false);
            if tag == PACK_IMPORT {
                dict.set_notice(format!("已导入 {}", string(&data["pack"], "name")).into());
            } else {
                dict.set_notice(string(&data, "message").into());
            }
            if tag == DICTIONARY_SCOPED {
                request_dictionary(ui, rpc);
            } else {
                refresh(ui, rpc);
            }
        }
        PACK_EXPORT => {
            dict.set_busy(false);
            dict.set_notice(format!("已导出到 {}", string(&data, "path")).into());
        }
        _ => {}
    }
}

pub(crate) fn error(ui: &Workbench, tag: &str, message: &str) {
    let names = ui.global::<NamesState>();
    let dict = ui.global::<DictionaryState>();
    if let Some(id) = tag.strip_prefix(PACK_PREVIEW) {
        if id.parse::<u64>().ok() == Some(STATE.with(|state| state.borrow().pack_id)) {
            dict.set_pack_summary(message.into());
            dict.set_pack_preview_ready(false);
            dict.set_pack_verified(false);
        }
        return;
    }
    match tag {
        NAMES => {
            names.set_loading(false);
            names.set_notice(message.into());
        }
        BATCH_PREVIEW => {
            take_preview_is_current(ui);
            names.set_batch_can_write(false);
            names.set_batch_preview(message.into());
        }
        SAVE_NAME | CLEAR_NAMES | BATCH_WRITE => names.set_notice(message.into()),
        DICTIONARY => {
            dict.set_loading(false);
            STATE.with(|state| state.borrow_mut().dictionary_refresh = false);
            dict.set_notice(message.into());
        }
        DICTIONARY_ADD | DICTIONARY_SAVE | DICTIONARY_SCOPED | DICTIONARY_CLEAR
        | DICTIONARY_UNDO | EFFECTS_IMPORT | PACK_IMPORT | PACK_EXPORT => {
            dict.set_busy(false);
            dict.set_notice(message.into());
        }
        _ => {}
    }
}

fn choose_file(ui: &Workbench, rpc: &Rpc, action: &str) -> bool {
    let (title, filter) = match action {
        "effects" => (
            "选择效果名词典（JSON）",
            "效果名词典 (*.json)|*.json|所有文件|*.*",
        ),
        "import" => ("选择词典包", "词典包 (*.aeloc)|*.aeloc|所有文件|*.*"),
        "export" => ("导出词典", "词典包 (*.aeloc)|*.aeloc"),
        _ => return false,
    };
    let api = ui.global::<WorkbenchApi>();
    let tag = format!("names/{action}");
    api.invoke_pick_file(
        tag.as_str().into(),
        action == "export",
        title.into(),
        filter.into(),
    );
    if api.get_file_tag().as_str() != tag {
        return false;
    }
    let path = api.get_file_path();
    if path.is_empty() {
        return false;
    }
    if action == "export" && !path.to_ascii_lowercase().ends_with(".aeloc") {
        let dict = ui.global::<DictionaryState>();
        dict.set_notice("请在保存对话框中为词典输入 .aeloc 扩展名".into());
        return false;
    }
    match action {
        "effects" => dictionary_command(
            ui,
            rpc,
            EFFECTS_IMPORT,
            json!({"command":"import-effect-names","path":path.as_str()}),
        ),
        "export" => dictionary_command(
            ui,
            rpc,
            PACK_EXPORT,
            json!({"command":"export-pack","path":path.as_str()}),
        ),
        "import" => {
            let ticket = STATE.with(|state| {
                let mut state = state.borrow_mut();
                state.pack_id = state.pack_id.wrapping_add(1);
                state.pack_path = Some(path.to_string());
                state.pack_id
            });
            let dict = ui.global::<DictionaryState>();
            dict.set_pack_preview_ready(false);
            dict.set_pack_verified(false);
            dict.set_pack_summary("正在校验词典包…".into());
            return rpc.send(
                &format!("{PACK_PREVIEW}{ticket}"),
                json!({"command":"preview-pack","path":path.as_str()}),
            );
        }
        _ => {}
    }
    true
}

fn preview_batch(ui: &Workbench, rpc: &Rpc) {
    let names = ui.global::<NamesState>();
    names.set_batch_can_write(false);
    let left = names.get_batch_left();
    let right = names.get_batch_right();
    if right.trim().is_empty() {
        names.set_batch_preview("粘贴后显示写入预览".into());
        return;
    }
    names.set_batch_preview("正在生成写入预览…".into());
    STATE.with(|state| {
        let mut state = state.borrow_mut();
        if state.preview_in_flight.is_none()
            && rpc.send(BATCH_PREVIEW, json!({"command":"preview-batch-names","left":left.as_str(),"right":right.as_str()}))
        {
            state.preview_in_flight = Some((left.to_string(), right.to_string()));
        }
    });
}

fn take_preview_is_current(ui: &Workbench) -> bool {
    let names = ui.global::<NamesState>();
    STATE
        .with(|state| state.borrow_mut().preview_in_flight.take())
        .is_some_and(|(left, right)| {
            left == names.get_batch_left().as_str() && right == names.get_batch_right().as_str()
        })
}

fn ingest_names(ui: &Workbench, data: &Value) {
    let names = ui.global::<NamesState>();
    STATE.with(|state| {
        let mut state = state.borrow_mut();
        let selected_vendor = usize::try_from(names.get_vendor_index())
            .ok()
            .and_then(|index| state.vendors.get(index))
            .cloned();
        state.names = rows(data, "rows").map(EffectName::from_json).collect();
        let valid: BTreeSet<_> = state.names.iter().map(|name| name.row.en.clone()).collect();
        state.selected.retain(|name| valid.contains(name));
        state.effect_names = valid;
        let mut vendors = vec![SharedString::from("全部厂商")];
        state.vendors = vec![String::new()];
        for row in rows(data, "vendors") {
            let value = string(row, "value");
            if !value.is_empty() {
                state.vendors.push(value.into());
                vendors.push(format!("{value} · {}", count(row, "count")).into());
            }
        }
        names.set_vendors(strings(vendors));
        let index = selected_vendor
            .and_then(|vendor| {
                state
                    .vendors
                    .iter()
                    .position(|candidate| *candidate == vendor)
            })
            .unwrap_or(0);
        names.set_vendor_index(index as i32);
    });
    update_names(ui);
    refresh_dictionary(ui);
}

fn update_names(ui: &Workbench) {
    let names = ui.global::<NamesState>();
    let query = names.get_query().trim().to_lowercase();
    let only_translated = names.get_only_translated();
    STATE.with(|state| {
        let mut state = state.borrow_mut();
        let vendor = usize::try_from(names.get_vendor_index())
            .ok()
            .and_then(|index| state.vendors.get(index))
            .map(String::as_str)
            .unwrap_or("");
        let chosen_suite = usize::try_from(names.get_suite_index())
            .ok()
            .and_then(|index| state.suites.get(index))
            .cloned();
        let mut suites = BTreeMap::<SharedString, usize>::new();
        let mut shown = Vec::new();
        let mut selected_count = 0;
        let mut translated = 0;
        let mut untranslated = 0;
        let mut too_long = 0;
        for value in &state.names {
            match value.status.as_str() {
                "ok" | "same" => translated += 1,
                "empty" => untranslated += 1,
                "long" => too_long += 1,
                _ => {}
            }
            if (!only_translated || value.translated)
                && (vendor.is_empty() || value.row.vendor.as_str() == vendor)
                && (query.is_empty()
                    || value.english_folded.contains(&query)
                    || value.chinese_folded.contains(&query))
            {
                let mut row = value.row.clone();
                row.selected = state.selected.contains(&row.en);
                selected_count += i32::from(row.selected);
                if !row.suite.is_empty() {
                    *suites.entry(row.suite.clone()).or_default() += 1;
                }
                shown.push(row);
            }
        }
        names.set_selected_count(selected_count);
        names.set_stats(
            format!(
                "{} 个效果名 · 已译 {translated} · 未译 {untranslated} · 超长 {too_long}",
                state.names.len()
            )
            .into(),
        );
        names.set_suites(strings(
            suites
                .iter()
                .map(|(suite, count)| format!("{suite} · {count}").into()),
        ));
        state.suites = suites.into_keys().collect();
        names.set_suite_index(
            chosen_suite
                .and_then(|suite| state.suites.iter().position(|entry| *entry == suite))
                .map_or(if state.suites.is_empty() { -1 } else { 0 }, |index| {
                    index as i32
                }),
        );
        sync_rows(&state.shown_names, shown, |old, new| old.en == new.en);
    });
}

// Replacing the model resets the editor. Keep it in place when row identities are stable.
fn sync_rows<T: Clone + PartialEq + 'static>(
    model: &VecModel<T>,
    rows: Vec<T>,
    same_key: impl Fn(&T, &T) -> bool,
) {
    if model.row_count() != rows.len() {
        model.set_vec(rows);
        return;
    }
    let mut changes = Vec::new();
    for (index, (old, new)) in model.iter().zip(&rows).enumerate() {
        if !same_key(&old, new) {
            model.set_vec(rows);
            return;
        }
        if old != *new {
            changes.push(index);
        }
    }
    for index in changes {
        model.set_row_data(index, rows[index].clone());
    }
}

fn update_selection(ui: &Workbench) {
    let names = ui.global::<NamesState>();
    STATE.with(|state| {
        let state = state.borrow();
        let mut count = 0;
        for (index, mut row) in state.shown_names.iter().enumerate() {
            let selected = state.selected.contains(&row.en);
            count += i32::from(selected);
            if row.selected != selected {
                row.selected = selected;
                state.shown_names.set_row_data(index, row);
            }
        }
        names.set_selected_count(count);
    });
}

fn ingest_dictionary(ui: &Workbench, data: &Value) {
    if !data["rows"].is_array() {
        return;
    }
    STATE.with(|state| {
        state.borrow_mut().dictionary = rows(data, "rows").map(DictionaryWord::from_json).collect()
    });
    ui.global::<DictionaryState>()
        .set_can_undo(data["canUndoClear"] == true);
    refresh_dictionary(ui);
}

// Only the two source lists change which global terms belong on the effects page.
// Scoped terms remain editable even if their English label matches an effect.
fn refresh_dictionary(ui: &Workbench) {
    STATE.with(|state| {
        let mut state = state.borrow_mut();
        let State { effect_names, dictionary, .. } = &mut *state;
        let mut count = 0;
        for word in dictionary {
            word.hidden_by_effect =
                word.row.scope_key.is_empty() && effect_names.contains(&word.row.en);
            count += i32::from(!word.hidden_by_effect);
        }
        ui.global::<DictionaryState>().set_count(count);
    });
    update_dictionary(ui);
}

fn update_dictionary(ui: &Workbench) {
    let query = ui.global::<DictionaryState>().get_query().trim().to_lowercase();
    STATE.with(|state| {
        let state = state.borrow();
        let shown = state.dictionary.iter()
            .filter(|word| !word.hidden_by_effect)
            .filter(|word| query.is_empty()
                || word.english_folded.contains(&query)
                || word.chinese_folded.contains(&query)
                || word.scope_folded.contains(&query))
            .map(|word| word.row.clone())
            .collect();
        sync_rows(&state.shown_dictionary, shown, |old, new| {
            old.en == new.en && old.scope_key == new.scope_key
        });
    });
}

fn toggle(selected: &mut BTreeSet<SharedString>, name: SharedString, checked: bool) {
    if checked {
        selected.insert(name);
    } else {
        selected.remove(&name);
    }
}

fn copy(ui: &Workbench, content: &str) {
    if let Err(error) = copy_text(content) {
        ui.global::<NamesState>().set_notice(error.into());
    }
}

fn strings(values: impl IntoIterator<Item = SharedString>) -> ModelRc<SharedString> {
    ModelRc::new(VecModel::from(values.into_iter().collect::<Vec<_>>()))
}

fn rows<'a>(value: &'a Value, key: &str) -> impl Iterator<Item = &'a Value> {
    value[key].as_array().into_iter().flatten()
}

fn string<'a>(value: &'a Value, key: &str) -> &'a str {
    value[key].as_str().unwrap_or_default()
}

fn count(value: &Value, key: &str) -> i32 {
    value[key]
        .as_u64()
        .and_then(|count| i32::try_from(count).ok())
        .unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dictionary_tracks_effects_and_keeps_scoped_translations() {
        i_slint_backend_testing::init_no_event_loop();
        let ui = Workbench::new().unwrap();
        let dict = ui.global::<DictionaryState>();
        let data = json!({"rows":[
            {"key":"Glow","zh":"发光"},
            {"key":"Glow","zh":"辉光","scopeKey":"lens","scopeLabel":"Lens"},
            {"key":"Blur","zh":"模糊"}
        ]});
        let shown = || STATE.with(|s| {
            s.borrow().shown_dictionary.iter()
                .map(|row| row.zh.to_string()).collect::<Vec<_>>()
        });
        ingest_dictionary(&ui, &data);
        assert_eq!(shown(), ["发光", "辉光", "模糊"]);
        ingest_names(&ui, &json!({"rows":[{"en":"Glow"}]}));
        assert_eq!(dict.get_count(), 2);
        assert_eq!(shown(), ["辉光", "模糊"]);
        dict.set_query("LENS".into());
        update_dictionary(&ui);
        assert_eq!(shown(), ["辉光"]);
        let mut edited = data;
        edited["rows"][1]["zh"] = json!("光晕");
        ingest_dictionary(&ui, &edited);
        assert_eq!(shown(), ["光晕"]);
        dict.set_query("模糊".into());
        update_dictionary(&ui);
        assert_eq!(shown(), ["模糊"]);
        dict.set_query("".into());
        ingest_names(&ui, &json!({"rows":[]}));
        assert_eq!(dict.get_count(), 3);
        assert_eq!(shown(), ["发光", "光晕", "模糊"]);
    }
}
