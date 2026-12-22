use std::{
    cell::{Cell, RefCell},
    fs, io,
    path::{Path, PathBuf},
    rc::Rc,
    time::Duration,
};

use serde_json::{Value, json};
use slint::{
    CloseRequestResponse, ComponentHandle, ModelRc, Timer, TimerMode, VecModel, platform::Key,
};

use crate::{EffectPicker, PickerRow, platform, rpc::Rpc};

pub(crate) struct Picker {
    root: PathBuf,
    rpc: Rpc,
    settings: RefCell<Value>,
    window: RefCell<Option<EffectPicker>>,
    generation: Cell<u64>,
    remote_open: Cell<bool>,
    view_pending: Cell<bool>,
    refresh_needed: Cell<bool>,
    shortcut_ok: Cell<bool>,
    shortcut_changed: RefCell<Option<Box<dyn Fn()>>>,
    timer: Timer,
}

impl Picker {
    pub(crate) fn new(root: PathBuf, rpc: Rpc) -> Rc<Self> {
        Rc::new(Self {
            root,
            rpc,
            settings: RefCell::new(json!({})),
            window: RefCell::new(None),
            generation: Cell::new(0),
            remote_open: Cell::new(false),
            view_pending: Cell::new(false),
            refresh_needed: Cell::new(false),
            shortcut_ok: Cell::new(true),
            shortcut_changed: RefCell::new(None),
            timer: Timer::default(),
        })
    }

    pub(crate) fn load_settings(&self) {
        self.settings.replace(read_settings(&self.root));
    }

    pub(crate) fn shortcut(&self) -> String {
        self.settings.borrow()["hotkey"]
            .as_str()
            .unwrap_or("Ctrl+Alt+Space")
            .into()
    }

    pub(crate) fn on_shortcut_changed(&self, changed: impl Fn() + 'static) {
        self.shortcut_changed.replace(Some(Box::new(changed)));
    }

    pub(crate) fn shortcut_available(&self, available: bool) {
        self.shortcut_ok.set(available);
        if let Some(ui) = self
            .window
            .borrow()
            .as_ref()
            .filter(|ui| ui.get_settings_only())
        {
            if available {
                if ui.get_status().as_str() == "快捷键已被占用" {
                    ui.set_status("".into());
                }
            } else {
                ui.set_status("快捷键已被占用".into());
                ui.set_error(true);
            }
        }
    }

    fn ensure_window(self: &Rc<Self>) -> Option<EffectPicker> {
        if let Some(window) = self.window.borrow().as_ref() {
            return Some(window.clone_strong());
        }
        let ui = EffectPicker::new().ok()?;
        let state = Rc::downgrade(self);
        ui.on_refresh(move || {
            if let Some(picker) = state.upgrade() {
                picker.refresh();
            }
        });
        let state = Rc::downgrade(self);
        ui.on_save_filters(move || {
            if let Some(picker) = state.upgrade() {
                picker.save_filters();
            }
        });
        let state = Rc::downgrade(self);
        ui.on_dismiss(move || {
            if let Some(picker) = state.upgrade() {
                picker.close();
            }
        });
        let state = Rc::downgrade(self);
        ui.on_save_settings(move || {
            if let Some(picker) = state.upgrade() {
                picker.save_controls();
            }
        });
        ui.on_record_hotkey(|key, ctrl, alt, shift, win| {
            shortcut_from_key(key.as_str(), ctrl, alt, shift, win)
                .unwrap_or_default()
                .into()
        });
        let state = Rc::downgrade(self);
        ui.on_favorite(move |id| {
            if let Some(picker) = state.upgrade() {
                picker.favorite(id.as_str());
            }
        });
        let state = Rc::downgrade(self);
        ui.on_add_effect(move |id| {
            if let Some(picker) = state.upgrade() {
                picker.edit(
                    "picker-add",
                    json!({"command":"picker-add","id":id.as_str()}),
                );
            }
        });
        let state = Rc::downgrade(self);
        ui.on_remove_effect(move |index| {
            if let Some(picker) = state.upgrade()
                && index >= 0
            {
                picker.edit(
                    "picker-remove",
                    json!({"command":"picker-remove","index":index}),
                );
            }
        });
        let state = Rc::downgrade(self);
        ui.window().on_close_requested(move || {
            if let Some(picker) = state.upgrade() {
                picker.close();
            }
            CloseRequestResponse::HideWindow
        });
        self.window.replace(Some(ui.clone_strong()));
        Some(ui)
    }

    fn ui(&self) -> Option<EffectPicker> {
        self.window
            .borrow()
            .as_ref()
            .map(ComponentHandle::clone_strong)
    }

    pub(crate) fn open(self: &Rc<Self>) {
        self.close();
        let Some(ui) = self.ensure_window() else {
            return;
        };
        self.load_controls(&ui);
        ui.set_settings_only(false);
        ui.set_error(false);
        ui.set_busy(true);
        ui.set_status("正在读取 AE 效果…".into());
        self.remote_open.set(true);
        if self.send("open", json!({"command":"picker-open"})) {
            let state = Rc::downgrade(self);
            self.timer
                .start(TimerMode::Repeated, Duration::from_millis(125), move || {
                    if let Some(picker) = state.upgrade()
                        && picker.ui().is_some_and(|ui| ui.get_busy())
                    {
                        picker.refresh();
                    }
                });
        } else {
            self.close();
        }
    }

    pub(crate) fn show_settings(self: &Rc<Self>) {
        self.close();
        let Some(ui) = self.ensure_window() else {
            return;
        };
        self.load_controls(&ui);
        ui.set_settings_only(true);
        ui.set_error(!self.shortcut_ok.get());
        ui.set_status(
            if self.shortcut_ok.get() {
                ""
            } else {
                "快捷键已被占用"
            }
            .into(),
        );
        show(&ui);
    }

    pub(crate) fn close(&self) {
        self.generation.set(self.generation.get().wrapping_add(1));
        self.timer.stop();
        if self.remote_open.replace(false) {
            self.send("dismiss", json!({"command":"picker-dismiss"}));
        }
        self.view_pending.set(false);
        self.refresh_needed.set(false);
        if let Some(ui) = self.ui() {
            ui.set_query("".into());
            ui.set_busy(false);
            ui.set_can_apply(false);
            ui.set_layer_mode(false);
            ui.set_rows(ModelRc::default());
            ui.set_current_index(-1);
            let _ = ui.hide();
        }
    }

    fn load_controls(&self, ui: &EffectPicker) {
        let saved = self.settings.borrow();
        ui.set_hotkey(saved["hotkey"].as_str().unwrap_or("Ctrl+Alt+Space").into());
        ui.set_selected_only(saved["selectedOnly"] == true);
        ui.set_favorites_only(saved["favoritesOnly"] == true);
        ui.set_english_first(saved["englishFirst"] == true);
        ui.set_theme_mode(saved["themeMode"].as_str().unwrap_or("dark").into());
        ui.set_accent_key(saved["accentKey"].as_str().unwrap_or("blue").into());
    }

    fn save_controls(&self) {
        let Some(ui) = self.ui() else { return };
        let key = ui.get_hotkey();
        if platform::parse_hotkey(key.as_str()).is_none() {
            ui.set_status("快捷键无效，请重新录入。".into());
            ui.set_error(true);
            return;
        }
        {
            let mut setting = self.settings.borrow_mut();
            setting["hotkey"] = json!(key.as_str());
            setting["selectedOnly"] = json!(ui.get_selected_only());
            setting["favoritesOnly"] = json!(ui.get_favorites_only());
            setting["englishFirst"] = json!(ui.get_english_first());
            setting["themeMode"] = json!(ui.get_theme_mode().as_str());
            setting["accentKey"] = json!(ui.get_accent_key().as_str());
        }
        if let Err(error) = self.persist() {
            ui.set_status(format!("无法保存快速找效果设置：{error}").into());
            ui.set_error(true);
            return;
        }
        if let Some(changed) = self.shortcut_changed.borrow().as_ref() {
            changed();
        }
        if self.shortcut_ok.get() {
            self.close();
        }
    }

    fn persist(&self) -> io::Result<()> {
        let path = self.root.join("quick-effects-slint.json");
        fs::create_dir_all(&self.root)?;
        let temporary = path.with_extension("tmp");
        fs::write(
            &temporary,
            serde_json::to_vec_pretty(&*self.settings.borrow())?,
        )?;
        fs::rename(temporary, path)
    }

    fn save_filters(&self) {
        let Some(ui) = self.ui() else { return };
        {
            let mut settings = self.settings.borrow_mut();
            settings["selectedOnly"] = json!(ui.get_selected_only());
            settings["favoritesOnly"] = json!(ui.get_favorites_only());
        }
        let _ = self.persist();
        self.refresh();
    }

    fn favorite(&self, id: &str) {
        if id.is_empty() {
            return;
        }
        {
            let mut state = self.settings.borrow_mut();
            let mut favorites = array(&state, "favorites");
            if favorites.iter().any(|effect| effect == id) {
                favorites.retain(|effect| effect != id);
            } else {
                favorites.insert(0, id.to_owned());
            }
            state["favorites"] = json!(favorites);
        }
        let _ = self.persist();
        self.refresh();
    }

    fn send(&self, suffix: &str, request: Value) -> bool {
        self.rpc.send(
            &format!("picker/{}/{suffix}", self.generation.get()),
            request,
        )
    }

    fn edit(&self, operation: &str, command: Value) {
        let Some(ui) = self.ui() else { return };
        if !self.remote_open.get()
            || !ui.window().is_visible()
            || !ui.get_can_apply()
            || ui.get_busy()
        {
            return;
        }
        if self.send(operation, command) {
            ui.set_busy(true);
        }
    }

    fn refresh(&self) {
        let Some(ui) = self.ui() else { return };
        if !self.remote_open.get() {
            return;
        }
        if self.view_pending.replace(true) {
            self.refresh_needed.set(true);
            return;
        }
        let saved = self.settings.borrow();
        let request = json!({
            "command": "picker-view",
            "query": ui.get_query().as_str(),
            "selected": ui.get_selected_only(),
            "favorites_only": ui.get_favorites_only(),
            "layer": ui.get_layer_mode(),
            "favorites": array(&saved, "favorites"),
            "recent": array(&saved, "recent"),
        });
        if !self.send("view", request) {
            self.view_pending.set(false);
        }
    }

    pub(crate) fn reply(&self, tag: &str, result: Result<Value, String>) {
        let Some((generation, handle)) = tag
            .strip_prefix("picker/")
            .and_then(|tag| tag.split_once('/'))
        else {
            return;
        };
        if generation.parse::<u64>().ok() != Some(self.generation.get()) || handle == "dismiss" {
            return;
        }
        let Some(ui) = self.ui() else { return };
        if handle == "view" {
            self.view_pending.set(false);
        }
        let data = match result {
            Ok(data) => data,
            Err(error) => {
                ui.set_status(error.into());
                ui.set_error(true);
                ui.set_busy(false);
                if !ui.window().is_visible() {
                    show(&ui);
                }
                return;
            }
        };
        if handle != "view" {
            self.refresh();
            return;
        }
        if let Some(applied) = data["applied"].as_str() {
            {
                let mut state = self.settings.borrow_mut();
                let mut recent = array(&state, "recent");
                recent.retain(|id| id != applied);
                recent.insert(0, applied.into());
                recent.truncate(20);
                state["recent"] = json!(recent);
            }
            let _ = self.persist();
            self.close();
            return;
        }
        ui.set_busy(data["busy"] == true);
        ui.set_can_apply(data["canApply"] == true);
        ui.set_error(data["error"] == true);
        ui.set_status(value_string(&data, "status").into());
        if self.refresh_needed.replace(false) {
            self.refresh();
        } else {
            use slint::Model;
            let rows: Vec<_> = data["results"]
                .as_array()
                .into_iter()
                .flatten()
                .map(picker_row)
                .collect();
            let model = ui.get_rows();
            if model.row_count() != rows.len() || model.iter().ne(rows.iter().cloned()) {
                ui.set_current_index(if rows.is_empty() || ui.get_layer_mode() {
                    -1
                } else {
                    0
                });
                ui.set_rows(ModelRc::new(VecModel::from(rows)));
            }
        }
        if !ui.get_busy() && !ui.window().is_visible() {
            show(&ui);
        }
    }
}

fn show(ui: &EffectPicker) {
    platform::position_near_cursor(
        ui.window(),
        464,
        if ui.get_settings_only() { 280 } else { 440 },
    );
    if ui.show().is_ok() {
        platform::focus_window(ui.window());
        ui.invoke_focus_initial();
    }
}

fn shortcut_from_key(key: &str, ctrl: bool, alt: bool, shift: bool, win: bool) -> Option<String> {
    let mut chars = key.chars();
    let key = chars.next()?;
    if chars.next().is_some() {
        return None;
    }
    let first_function = char::from(Key::F1) as u32;
    let last_function = char::from(Key::F24) as u32;
    let key_name = match key {
        key if key.is_ascii_alphanumeric() => key.to_ascii_uppercase().to_string(),
        key if (first_function..=last_function).contains(&(key as u32)) => {
            format!("F{}", key as u32 - first_function + 1)
        }
        key => [
            (Key::Space, "Space"),
            (Key::Tab, "Tab"),
            (Key::Backtab, "Tab"),
            (Key::Return, "Enter"),
            (Key::Backspace, "Backspace"),
            (Key::Insert, "Ins"),
            (Key::Delete, "Del"),
            (Key::Home, "Home"),
            (Key::End, "End"),
            (Key::PageUp, "PgUp"),
            (Key::PageDown, "PgDown"),
            (Key::LeftArrow, "Left"),
            (Key::UpArrow, "Up"),
            (Key::RightArrow, "Right"),
            (Key::DownArrow, "Down"),
        ]
        .into_iter()
        .find_map(|(candidate, name)| (char::from(candidate) == key).then_some(name))?
        .into(),
    };
    let mut result = String::new();
    for (pressed, name) in [
        (ctrl, "Ctrl+"),
        (alt, "Alt+"),
        (shift || key == char::from(Key::Backtab), "Shift+"),
        (win, "Win+"),
    ] {
        if pressed {
            result.push_str(name);
        }
    }
    result.push_str(&key_name);
    Some(result)
}

fn read_settings(root: &Path) -> Value {
    let mut settings = fs::read(root.join("quick-effects-slint.json"))
        .ok()
        .and_then(|data| serde_json::from_slice::<serde_json::Map<String, Value>>(&data).ok())
        .unwrap_or_default();
    let legacy = fs::read_to_string(root.join("quick-effects.ini")).unwrap_or_default();
    import_legacy_settings(&mut settings, &legacy);
    Value::Object(settings)
}

fn import_legacy_settings(settings: &mut serde_json::Map<String, Value>, ini: &str) {
    let mut general = true;
    for line in ini.trim_start_matches('\u{feff}').lines().map(str::trim) {
        if line.starts_with('[') {
            general = line == "[General]";
            continue;
        }
        let Some((key, value)) = line.split_once('=').filter(|_| general) else {
            continue;
        };
        let key = key.trim();
        if settings.contains_key(key) {
            continue;
        }
        let value = value.trim();
        let parsed = match key {
            "hotkey" if platform::parse_hotkey(value).is_some() => json!(value),
            "themeMode" if matches!(value, "dark" | "light" | "system") => json!(value),
            "accentKey"
                if matches!(
                    value,
                    "blue" | "indigo" | "violet" | "teal" | "amber" | "rose" | "slate"
                ) =>
            {
                json!(value)
            }
            "selectedOnly" | "favoritesOnly" | "englishFirst" => json!(value == "true"),
            "favorites" | "recent" => json!(legacy_list(value)),
            _ => continue,
        };
        settings.insert(key.into(), parsed);
    }
}

fn legacy_list(value: &str) -> Vec<String> {
    // QSettings writes multi-item lists as INI tokens and one-item QVariantLists as a QDataStream.
    let single_value = value
        .strip_prefix('"')
        .and_then(|value| value.strip_suffix('"'))
        .unwrap_or(value);
    if let Some(variant) = single_value
        .strip_prefix("@Variant(")
        .and_then(|s| s.strip_suffix(')'))
    {
        return qt_variant_list(variant).unwrap_or_default();
    }
    if matches!(value, "" | "@Invalid()") {
        return Vec::new();
    }
    let mut chars = value.char_indices();
    let mut quoted = false;
    let mut start = 0;
    let mut entries = Vec::new();
    while let Some((offset, ch)) = chars.next() {
        match ch {
            '\\' => {
                chars.next();
            }
            '"' => quoted = !quoted,
            ',' if !quoted => {
                entries.push(qt_ini_bytes(value[start..offset].trim(), false));
                start = offset + 1;
            }
            _ => {}
        }
    }
    entries.push(qt_ini_bytes(value[start..].trim(), false));
    entries
        .into_iter()
        .filter_map(|entry| String::from_utf8(entry).ok())
        .filter(|entry| !entry.is_empty())
        .map(|mut entry| {
            if entry.starts_with("@@") {
                entry.remove(0);
            }
            entry
        })
        .collect()
}

fn qt_ini_bytes(token: &str, binary: bool) -> Vec<u8> {
    let mut bytes = Vec::new();
    let mut chars = token.chars().peekable();
    while let Some(ch) = chars.next() {
        let decoded = match ch {
            '"' => continue,
            '\\' => match chars.next() {
                Some('x') => {
                    let mut code = 0u32;
                    while let Some(hex) = chars.peek().and_then(|ch| ch.to_digit(16)) {
                        chars.next();
                        code = code.saturating_mul(16).saturating_add(hex);
                    }
                    char::from_u32(code).unwrap_or(char::REPLACEMENT_CHARACTER)
                }
                Some('0') => '\0',
                Some('t') => '\t',
                Some('r') => '\r',
                Some('n') => '\n',
                Some(ch) => ch,
                None => break,
            },
            ch => ch,
        };
        if binary {
            bytes.push(decoded as u8);
        } else {
            bytes.extend_from_slice(decoded.encode_utf8(&mut [0; 4]).as_bytes());
        }
    }
    bytes
}

fn qt_variant_list(variant: &str) -> Option<Vec<String>> {
    let bytes = qt_ini_bytes(variant, true);
    let mut input = bytes.as_slice();
    let word = |input: &mut &[u8]| -> Option<u32> {
        let (head, rest) = input.split_at_checked(4)?;
        *input = rest;
        Some(u32::from_be_bytes(head.try_into().ok()?))
    };
    if word(&mut input)? != 9 {
        // QVariantList
        return None;
    }
    let count = word(&mut input)?;
    let mut result = Vec::new();
    for _ in 0..count {
        if word(&mut input)? != 10 {
            // QString
            return None;
        }
        let len = word(&mut input)? as usize;
        let (text, rest) = input.split_at_checked(len)?;
        input = rest;
        let (pairs, remainder) = text.as_chunks::<2>();
        if !remainder.is_empty() {
            return None;
        }
        let units = pairs.iter().copied().map(u16::from_be_bytes);
        result.push(char::decode_utf16(units).collect::<Result<String, _>>().ok()?);
    }
    Some(result)
}

#[cfg(test)]
#[test]
fn imports_qt_quick_effects_and_keeps_explicit_slint_settings() {
    let mut settings = serde_json::Map::new();
    settings.insert("selectedOnly".into(), json!(false));
    import_legacy_settings(
        &mut settings,
        r#"[General]
hotkey=Ctrl+Win+F12
themeMode=light
accentKey=teal
selectedOnly=true
favoritesOnly=true
favorites=ADBE Gaussian Blur 2, "厂商,Quoted \"opaque\"", with\\escape, @@prefix
recent=@Variant(\0\0\0\t\0\0\0\x1\0\0\0\n\0\0\0\x18\0\x41\0\x44\0\x42\0\x45\0 \0\x43\0\x43\0 \0J\0\x61\0w\0s)
[Unrelated]
englishFirst=true
"#,
    );
    assert_eq!(
        settings["favorites"],
        json!([
            "ADBE Gaussian Blur 2",
            "厂商,Quoted \"opaque\"",
            r"with\escape",
            "@prefix"
        ])
    );
    assert_eq!(settings["recent"], json!(["ADBE CC Jaws"]));
    assert_eq!(settings["hotkey"], "Ctrl+Win+F12");
    assert_eq!(settings["themeMode"], "light");
    assert_eq!(settings["accentKey"], "teal");
    assert_eq!(settings["selectedOnly"], false);
    assert_eq!(settings["favoritesOnly"], true);
    assert!(!settings.contains_key("englishFirst"));
    settings.insert("favorites".into(), json!([]));
    import_legacy_settings(&mut settings, "[General]\nfavorites=Old Favorite\n");
    assert_eq!(settings["favorites"], json!([]));
    assert!(legacy_list("@Invalid()").is_empty());
    assert_eq!(
        legacy_list("\"Vendor, effect (测试)\""),
        ["Vendor, effect (测试)"]
    );
    assert_eq!(
        legacy_list(r#""@Variant(\0\0\0\t\0\0\0\x1\0\0\0\n\0\0\0\x6\0\x42\0,h7)""#),
        ["B,样"]
    );
}

#[cfg(test)]
#[test]
fn picker_routes_keys_to_search_or_layer_list() {
    use slint::platform::WindowEvent;
    i_slint_backend_testing::init_no_event_loop();
    let ui = EffectPicker::new().unwrap();
    ui.set_rows(ModelRc::new(VecModel::from(vec![
        PickerRow {
            match_id: "first".into(),
            instance: 7,
            ..Default::default()
        },
        PickerRow {
            match_id: "second".into(),
            instance: 9,
            ..Default::default()
        },
    ])));
    ui.set_current_index(0);
    ui.set_can_apply(true);
    let added = Rc::new(RefCell::new(Vec::new()));
    let removed = Rc::new(RefCell::new(Vec::new()));
    let added_by_picker = added.clone();
    ui.on_add_effect(move |id| added_by_picker.borrow_mut().push(id));
    let removed_by_picker = removed.clone();
    ui.on_remove_effect(move |index| removed_by_picker.borrow_mut().push(index));
    ui.show().unwrap();
    ui.invoke_focus_initial();
    let window = ui.window();
    let press = |key: Key| {
        window.dispatch_event(WindowEvent::KeyPressed { text: key.into() });
        window.dispatch_event(WindowEvent::KeyReleased { text: key.into() });
    };
    window.dispatch_event(WindowEvent::KeyPressed { text: "a".into() });
    assert_eq!(ui.get_query(), "a");
    press(Key::Backspace);
    assert!(ui.get_query().is_empty());
    press(Key::Return);
    assert_eq!(added.borrow().as_slice(), ["first"]);

    ui.set_layer_mode(true);
    ui.set_current_index(-1);
    press(Key::DownArrow);
    assert_eq!(ui.get_current_index(), 0);
    press(Key::DownArrow);
    assert_eq!(ui.get_current_index(), 1);
    press(Key::UpArrow);
    assert_eq!(ui.get_current_index(), 0);
    press(Key::Return);
    window.dispatch_event(WindowEvent::KeyPressRepeated {
        text: Key::Backspace.into(),
    });
    window.dispatch_event(WindowEvent::KeyPressed {
        text: Key::Control.into(),
    });
    press(Key::Backspace);
    window.dispatch_event(WindowEvent::KeyReleased {
        text: Key::Control.into(),
    });
    assert!(removed.borrow().is_empty());
    press(Key::Backspace);
    assert_eq!(removed.borrow().as_slice(), [7]);
    ui.invoke_focus_initial();
    window.dispatch_event(WindowEvent::KeyPressed { text: "a".into() });
    press(Key::Backspace);
    assert!(ui.get_query().is_empty());
    assert_eq!(removed.borrow().as_slice(), [7]);

    let workbench = crate::Workbench::new().unwrap();
    workbench.global::<crate::Theme>().set_mode("dark".into());
    ui.set_theme_mode("light".into());
    ui.set_accent_key("teal".into());
    i_slint_backend_testing::mock_elapsed_time(Duration::from_millis(20));
    assert_eq!(ui.global::<crate::Theme>().get_mode(), "light");
    assert_eq!(ui.global::<crate::Theme>().get_accent_key(), "teal");
    assert_eq!(workbench.global::<crate::Theme>().get_mode(), "dark");

    let key: slint::SharedString = Key::F8.into();
    assert_eq!(
        shortcut_from_key(key.as_str(), true, false, false, false).as_deref(),
        Some("Ctrl+F8")
    );
}

fn array(data: &Value, key: &str) -> Vec<String> {
    data[key]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .map(str::to_owned)
        .collect()
}

fn value_string<'a>(data: &'a Value, key: &str) -> &'a str {
    data[key].as_str().unwrap_or_default()
}

fn picker_row(data: &Value) -> PickerRow {
    PickerRow {
        match_id: value_string(data, "match").into(),
        en: value_string(data, "en").into(),
        zh: value_string(data, "zh").into(),
        detail: value_string(data, "detail").into(),
        group: value_string(data, "group").into(),
        favorite: data["favorite"] == true,
        instance: data["instance"]
            .as_i64()
            .and_then(|value| i32::try_from(value).ok())
            .unwrap_or(-1),
    }
}
