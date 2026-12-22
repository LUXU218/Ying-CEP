use std::{
    cell::{Cell, RefCell},
    path::PathBuf,
    rc::{Rc, Weak},
    time::Duration,
};

use aelocalizer_platform::startup::UiLease;
use serde_json::{Value, json};
use slint::{CloseRequestResponse, ComponentHandle, Model, ModelRc, Timer, TimerMode, VecModel};

use crate::{
    NamesState, PluginRow, Theme, TranslationState, Workbench, WorkbenchApi,
    background::Background,
    pages::{capture, names, panels, settings, translation},
    picker::Picker,
    platform::{self, Desktop, Event},
    rpc::{CONNECTION, Connection, Reply, Rpc},
};

const GROUPS: &str = "plugins/groups";
const WARMUP: &str = "workbench/state";
const SCAN_START: &str = "plugins/scan-start";
const SCAN_POLL: &str = "plugins/scan-poll";
const VERSION: &str = "plugins/version";
const SELECTION: &str = "plugins/selection";
const SETTINGS: &str = "workbench/settings";
const BACKGROUND: &str = "workbench/background";
const TICK: &str = "engine/tick";
const ENGINE: &str = "engine/state";
const START: &str = "engine/start";
const STOP: &str = "engine/stop";
const CLOSE: &str = "engine/close";
const CHANNEL: &str = "engine/channel";
const ACTION: &str = "engine/action";
const RESCUE: &str = "engine/rescue";
const HIDE: &str = "engine/hide";
const RESTORE_TIMEOUT: &str = "自动恢复超时，点击查看";

pub(crate) fn run(ui: Workbench, root: PathBuf, automatic: bool) -> Result<(), String> {
    let Some(mut lease) = aelocalizer_platform::startup::acquire_ui(&root, automatic) else {
        if !automatic {
            aelocalizer_platform::startup::activate_ui(&root);
        }
        return Ok(());
    };
    let restore = automatic
        && aelocalizer_platform::settings::get(&root, "background_on_ae_startup")
            .and_then(|value| value.as_bool())
            .unwrap_or(false);
    let weak_app = Rc::new(RefCell::new(Weak::<App>::new()));
    let handler = weak_app.clone();
    let desktop = Desktop::new(move |event| {
        let handler = handler.borrow().clone();
        Timer::single_shot(Duration::ZERO, move || {
            if let Some(app) = handler.upgrade() {
                app.native_event(event);
            }
        });
    })
    .map_err(|error| format!("无法创建工作台系统入口：{error}"))?;
    if !lease.publish_window(desktop.hwnd()) {
        return Err("无法注册工作台窗口".into());
    }
    let handler = weak_app.clone();
    let connection = Connection::start(move |reply| {
        if let Some(app) = handler.borrow().upgrade() {
            app.reply(reply);
        }
    })
    .map_err(|error| error.to_string())?;

    let app = Rc::new(App::new(
        ui,
        connection.rpc.clone(),
        desktop,
        lease,
        root,
        restore,
    ));
    weak_app.replace(Rc::downgrade(&app));
    app.bind();
    app.ui.set_tray_available(true);
    let hidden = restore && app.desktop.borrow_mut().show_tray();
    if hidden {
        let app = Rc::downgrade(&app);
        Timer::single_shot(Duration::from_secs(120), move || {
            if let Some(app) = app.upgrade()
                && !app.restored.get()
                && !app.closing.get()
            {
                app.notice(RESTORE_TIMEOUT, true);
                app.desktop.borrow_mut().set_tray_tip(RESTORE_TIMEOUT);
            }
        });
    }
    let result = if hidden { Ok(()) } else { app.show_window() }
        .and_then(|_| slint::run_event_loop_until_quit().map_err(|error| error.to_string()));
    let service_result = connection.finish().map_err(|error| error.to_string());
    result.and(service_result)
}

struct App {
    ui: Workbench,
    rpc: Rpc,
    lease: RefCell<UiLease>,
    desktop: RefCell<Desktop>,
    picker: Rc<Picker>,
    background: Background,
    groups: RefCell<Vec<PluginRow>>,
    shown_groups: Rc<VecModel<PluginRow>>,
    filter: RefCell<String>,
    version: RefCell<String>,
    versions: RefCell<Vec<String>>,
    have_groups: Cell<bool>,
    auto_scan: Cell<Option<bool>>,
    initial_scan: Cell<bool>,
    restore: Cell<bool>,
    restored: Cell<bool>,
    closing: Cell<bool>,
    close_acknowledged: Cell<bool>,
    scan_waiting: Cell<bool>,
    engine_waiting: Cell<bool>,
    rescue_token: RefCell<String>,
    poll: Timer,
    fast: Timer,
}

impl App {
    fn new(
        ui: Workbench,
        rpc: Rpc,
        desktop: Desktop,
        lease: UiLease,
        root: PathBuf,
        restore: bool,
    ) -> Self {
        let shown_groups = Rc::new(VecModel::default());
        ui.set_plugins(ModelRc::from(shown_groups.clone()));
        let picker = Picker::new(root, rpc.clone());
        Self {
            ui,
            rpc,
            lease: RefCell::new(lease),
            desktop: RefCell::new(desktop),
            picker,
            background: Background::default(),
            groups: RefCell::new(Vec::new()),
            shown_groups,
            filter: RefCell::new(String::new()),
            version: RefCell::new(String::new()),
            versions: RefCell::new(Vec::new()),
            have_groups: Cell::new(false),
            auto_scan: Cell::new(None),
            initial_scan: Cell::new(false),
            restore: Cell::new(restore),
            restored: Cell::new(false),
            closing: Cell::new(false),
            close_acknowledged: Cell::new(false),
            scan_waiting: Cell::new(false),
            engine_waiting: Cell::new(false),
            rescue_token: RefCell::new(String::new()),
            poll: Timer::default(),
            fast: Timer::default(),
        }
    }

    fn bind(self: &Rc<Self>) {
        capture::bind(&self.ui, &self.rpc);
        names::bind(&self.ui, &self.rpc);
        panels::bind(&self.ui, &self.rpc);
        settings::bind(&self.ui, &self.rpc);
        translation::bind(&self.ui, &self.rpc);
        let app = Rc::downgrade(self);
        self.ui.global::<NamesState>().on_send_ai(move || {
            if let Some(app) = app.upgrade() {
                let selected = names::selected_names();
                if !selected.is_empty() {
                    app.ui
                        .global::<TranslationState>()
                        .set_selected_names(ModelRc::new(VecModel::from(selected)));
                    app.ui.set_about_open(false);
                    app.ui.set_route(0);
                    app.refresh_route(0);
                }
            }
        });
        let app = Rc::downgrade(self);
        self.ui.on_navigate(move |route| {
            if let Some(app) = app.upgrade()
                && app.ui.get_service_ready()
            {
                app.refresh_route(route);
            }
        });
        let app = Rc::downgrade(self);
        self.ui.on_search_plugins(move |query| {
            if let Some(app) = app.upgrade() {
                app.filter.replace(query.trim().to_lowercase());
                app.refresh_groups();
            }
        });
        let rpc = self.rpc.clone();
        self.ui.on_toggle_plugin(move |id| {
            rpc.send(
                SELECTION,
                json!({"command":"plugin-selection","action":"toggle","id":id.as_str()}),
            );
        });
        let rpc = self.rpc.clone();
        self.ui.on_select_plugins(move |select| {
            let action = if select {
                "select-third-party"
            } else {
                "clear"
            };
            rpc.send(
                SELECTION,
                json!({"command":"plugin-selection","action":action}),
            );
        });
        let rpc = self.rpc.clone();
        self.ui.on_choose_version(move |version| {
            rpc.send(
                VERSION,
                json!({"command":"set-plugin-version","version":version.as_str()}),
            );
        });
        let app = Rc::downgrade(self);
        self.ui.on_scan_plugins(move || {
            if let Some(app) = app.upgrade() {
                app.start_scan();
            }
        });
        let app = Rc::downgrade(self);
        self.ui.on_start_engine(move || {
            if let Some(app) = app.upgrade()
                && app.send(START, "engine-start-async")
            {
                app.ui.set_engine_busy(true);
            }
        });
        let app = Rc::downgrade(self);
        self.ui.on_stop_engine(move || {
            if let Some(app) = app.upgrade() {
                app.restore.set(false);
                app.send(STOP, "engine-stop-async");
            }
        });
        let rpc = self.rpc.clone();
        self.ui.on_channel_toggle(move |kind, on| {
            rpc.send(
                CHANNEL,
                json!({"command":"set-channel-auto","kind":kind.as_str(),"on":on}),
            );
        });
        let app = Rc::downgrade(self);
        self.ui.on_engine_action(move |command| {
            if let Some(app) = app.upgrade() {
                app.send(ACTION, command.as_str());
            }
        });
        let app = Rc::downgrade(self);
        self.ui.on_confirm_rescue(move || {
            if let Some(app) = app.upgrade()
                && !app.rescue_token.borrow().is_empty()
            {
                let token = app.rescue_token.take();
                app.rpc.send(
                    RESCUE,
                    json!({"command":"engine-stop-all","targetToken":token}),
                );
            }
        });
        let rpc = self.rpc.clone();
        self.ui.on_hide_workbench(move || {
            rpc.send(HIDE, json!({"command":"remember-background"}));
        });
        let app = Rc::downgrade(self);
        self.ui.on_picker_settings(move || {
            if let Some(app) = app.upgrade()
                && app.ui.get_service_ready()
            {
                app.picker.show_settings();
            }
        });
        let app = Rc::downgrade(self);
        self.picker.on_shortcut_changed(move || {
            if let Some(app) = app.upgrade() {
                app.sync_hotkey();
            }
        });
        let app = Rc::downgrade(self);
        self.ui.on_dismiss_notice(move || {
            if let Some(app) = app.upgrade() {
                app.notice("", false);
            }
        });
        let app = Rc::downgrade(self);
        self.ui.on_close_workbench(move || {
            if let Some(app) = app.upgrade() {
                app.close();
            }
        });
        let app = Rc::downgrade(self);
        self.ui.window().on_close_requested(move || {
            if let Some(app) = app.upgrade() {
                app.close();
            }
            CloseRequestResponse::KeepWindowShown
        });
        let app = Rc::downgrade(self);
        self.ui
            .global::<WorkbenchApi>()
            .on_request(move |tag, request| {
                if let Some(app) = app.upgrade() {
                    match serde_json::from_str(request.as_str()) {
                        Ok(request) => {
                            app.rpc.send(tag.as_str(), request);
                        }
                        Err(_) => app.notice("无法读取工作台命令", true),
                    };
                }
            });
        let app = Rc::downgrade(self);
        self.ui
            .global::<WorkbenchApi>()
            .on_pick_file(move |tag, save, title, filter| {
                if let Some(app) = app.upgrade() {
                    let api = app.ui.global::<WorkbenchApi>();
                    api.set_file_tag("".into());
                    let path = if tag == "panels/folder" {
                        platform::choose_directory(app.ui.window(), title.as_str())
                    } else {
                        platform::choose_file(
                            app.ui.window(),
                            save,
                            title.as_str(),
                            filter.as_str(),
                        )
                    }
                    .map(|path| path.to_string_lossy().into_owned())
                    .unwrap_or_default();
                    api.set_file_path(path.into());
                    api.set_file_tag(tag);
                }
            });
        let app = Rc::downgrade(self);
        self.poll.start(
            TimerMode::Repeated,
            Duration::from_millis(2500),
            move || {
                if let Some(app) = app.upgrade() {
                    app.request_tick(TICK, "workbench-poll");
                }
            },
        );
    }

    fn sync_fast_timer(self: &Rc<Self>) {
        let active = self.ui.get_service_ready()
            && (self.ui.get_scanning() || self.ui.get_engine_busy() || self.closing.get());
        if !active {
            self.fast.stop();
        } else if !self.fast.running() {
            let app = Rc::downgrade(self);
            self.fast
                .start(TimerMode::Repeated, Duration::from_millis(100), move || {
                    if let Some(app) = app.upgrade() {
                        if app.ui.get_scanning()
                            && !app.scan_waiting.replace(true)
                            && !app.send(SCAN_POLL, "poll-plugin-scan")
                        {
                            app.scan_waiting.set(false);
                        }
                        if app.ui.get_engine_busy() || app.closing.get() {
                            app.request_tick(ENGINE, "engine-state");
                        }
                    }
                });
        }
    }

    fn send(&self, tag: &str, command: &str) -> bool {
        self.rpc.send(tag, json!({"command": command}))
    }

    fn request_tick(&self, tag: &str, command: &str) {
        if self.ui.get_service_ready()
            && !self.engine_waiting.replace(true)
            && !self.send(tag, command)
        {
            self.engine_waiting.set(false);
        }
    }

    fn start_scan(self: &Rc<Self>) {
        let version = self.version.borrow();
        if version.is_empty() {
            return;
        }
        if self.rpc.send(
            SCAN_START,
            json!({"command":"start-plugin-scan","version":version.as_str()}),
        ) {
            self.ui.set_scanning(true);
            self.sync_fast_timer();
        }
    }

    fn start_initial_scan(self: &Rc<Self>) {
        if self.initial_scan.get() || !self.have_groups.get() || self.auto_scan.get().is_none() {
            return;
        }
        self.initial_scan.set(true);
        if self.restore.get() || self.auto_scan.get() == Some(true) {
            self.start_scan();
        }
    }

    fn reply(self: &Rc<Self>, reply: Reply) {
        let tag = reply.tag.as_str();
        if tag == ENGINE || tag == TICK {
            self.engine_waiting.set(false);
        }
        if tag == SCAN_POLL {
            self.scan_waiting.set(false);
        }
        if tag.starts_with("picker/") {
            self.picker.reply(tag, reply.result);
            return;
        }
        let data = match reply.result {
            Ok(data) => data,
            Err(error) => {
                if matches!(tag, SCAN_START | SCAN_POLL) {
                    self.ui.set_scanning(false);
                }
                if matches!(tag, START | STOP | CLOSE) {
                    self.ui.set_engine_busy(false);
                }
                if tag == CONNECTION {
                    self.ui.set_service_ready(false);
                    self.ui.set_scanning(false);
                    self.ui.set_engine_busy(false);
                    self.picker.close();
                    self.sync_hotkey();
                    if self.closing.get() {
                        self.quit();
                    }
                }
                if tag == CLOSE {
                    self.closing.set(false);
                }
                if tag.starts_with("capture/") {
                    capture::error(&self.ui, tag, &error);
                } else if tag.starts_with("names/") || tag.starts_with("dictionary/") {
                    names::error(&self.ui, tag, &error);
                } else if tag.starts_with("panels/") {
                    panels::error(&self.ui, tag, &error);
                } else if tag.starts_with("settings/") {
                    settings::error(&self.ui, tag, &error);
                }
                self.notice(&error, true);
                self.sync_fast_timer();
                return;
            }
        };
        match tag {
            CONNECTION => {
                self.send(WARMUP, "state");
            }
            WARMUP => {
                // The service copies the legacy profile before answering its first request.
                self.picker.load_settings();
                self.ui.set_service_ready(true);
                self.sync_hotkey();
                self.send(GROUPS, "plugin-groups");
                self.send(SETTINGS, "settings-ui");
                self.send(BACKGROUND, "wallpaper-state");
                self.request_tick(TICK, "workbench-poll");
                self.refresh_route(self.ui.get_route());
            }
            GROUPS | VERSION => {
                if tag == VERSION && self.version.borrow().as_str() != string(&data, "aeVersion") {
                    self.restore.set(false);
                    self.ui.set_scanning(false);
                }
                self.set_groups(&data, true);
                if tag == VERSION && self.ui.get_route() == 1 {
                    names::refresh(&self.ui, &self.rpc);
                }
                self.have_groups.set(true);
                self.start_initial_scan();
            }
            SELECTION => self.set_groups(
                &data,
                data["groups"]
                    .as_array()
                    .is_none_or(|groups| groups.len() != 1),
            ),
            SCAN_POLL if data["pending"] != true => {
                self.ui.set_scanning(false);
                if data.get("groups").is_some() {
                    self.set_groups(&data, true);
                    if self.ui.get_route() == 1 {
                        names::refresh(&self.ui, &self.rpc);
                    }
                    if self.restore.replace(false) && !self.closing.get() {
                        self.send(START, "engine-restore-background-async");
                    }
                }
            }
            SETTINGS => {
                self.apply_settings(&data);
                settings::reply(&self.ui, &self.rpc, tag, data);
                self.start_initial_scan();
            }
            BACKGROUND => {
                self.background.apply(&self.ui, &data);
                settings::reply(&self.ui, &self.rpc, tag, data);
            }
            TICK => {
                self.apply_host(&data["host"]);
                self.apply_engine(&data["engine"]);
                capture::observe_auto(&self.ui, &data["capture"]);
            }
            ENGINE | START | STOP | CLOSE | CHANNEL | RESCUE => {
                if tag == CLOSE {
                    self.close_acknowledged.set(true);
                }
                self.apply_engine(&data);
                if tag == CHANNEL {
                    self.send(GROUPS, "plugin-groups");
                }
            }
            ACTION => {
                let confirmation = string(&data, "targetToken");
                if !confirmation.is_empty() {
                    self.rescue_token.replace(confirmation.into());
                    self.ui.set_confirmation(string(&data, "message").into());
                } else {
                    let message = string(&data, "message");
                    if !message.is_empty() {
                        self.notice(message, false);
                    }
                    if data.get("session").is_some() {
                        self.apply_engine(&data);
                    }
                    self.send(GROUPS, "plugin-groups");
                    self.request_tick(ENGINE, "engine-state");
                }
            }
            HIDE => {
                if self.desktop.borrow_mut().show_tray() {
                    let _ = self.ui.hide();
                    self.background.set_visible(false);
                } else {
                    self.notice("当前桌面没有可用的系统托盘", true);
                }
            }
            _ => self.page_reply(tag, data),
        }
        self.sync_fast_timer();
    }

    fn refresh_route(&self, route: i32) {
        match route {
            0 => translation::refresh(&self.ui, &self.rpc),
            1 => names::refresh(&self.ui, &self.rpc),
            3 => capture::refresh(&self.ui, &self.rpc),
            4 => settings::refresh(&self.ui, &self.rpc),
            5 => panels::refresh(&self.ui, &self.rpc),
            _ => {}
        }
    }

    fn page_reply(self: &Rc<Self>, tag: &str, data: Value) {
        if tag.starts_with("translation/") {
            translation::reply(&self.ui, &self.rpc, tag, data);
        } else if tag.starts_with("capture/") {
            capture::reply(&self.ui, &self.rpc, tag, data);
        } else if tag.starts_with("names/") || tag.starts_with("dictionary/") {
            names::reply(&self.ui, &self.rpc, tag, data);
        } else if tag.starts_with("panels/") {
            panels::reply(&self.ui, &self.rpc, tag, data);
        } else if tag.starts_with("settings/") {
            if data.get("appearance").is_some() || data.get("update").is_some() {
                self.apply_settings(&data);
            }
            if data.get("kind").is_some() {
                self.background.apply(&self.ui, &data);
            }
            if data["update"]["exitReady"] == true {
                self.close();
            }
            settings::reply(&self.ui, &self.rpc, tag, data);
        }
    }

    fn apply_settings(&self, data: &Value) {
        let appearance = &data["appearance"];
        if appearance.is_object() {
            let theme = self.ui.global::<Theme>();
            let mode = string(appearance, "theme");
            self.ui.invoke_apply_theme(mode.into());
            theme.set_accent_key(string(appearance, "accent").into());
            theme.set_density(string(appearance, "density").into());
            theme.set_font_scale(string(appearance, "fontScale").into());
            let font = string(appearance, "uiFont");
            theme.set_font_family(
                if font.is_empty() {
                    "Microsoft YaHei UI"
                } else {
                    font
                }
                .into(),
            );
            theme.set_reduce_motion(appearance["reduceMotion"] == true);
            theme.set_plate(appearance["plate"].as_f64().unwrap_or(0.85) as f32);
            let color = settings::color_rgb(string(appearance, "textColor"))
                .map(|rgb| {
                    slint::Color::from_rgb_u8((rgb >> 16) as u8, (rgb >> 8) as u8, rgb as u8)
                })
                .unwrap_or_default();
            theme.set_text_custom(color);
            self.auto_scan
                .set(Some(appearance["autoScan"].as_bool().unwrap_or(true)));
        }
        if let Some(version) = data["version"].as_str() {
            self.ui.set_app_version(version.into());
        }
    }

    fn set_groups(&self, data: &Value, full: bool) {
        let changes = data["groups"]
            .as_array()
            .into_iter()
            .flatten()
            .map(plugin_row);
        if full {
            self.groups.replace(changes.collect());
        } else {
            let mut groups = self.groups.borrow_mut();
            for row in changes {
                if let Some(stored) = groups.iter_mut().find(|stored| stored.id == row.id) {
                    *stored = row;
                }
            }
        }
        self.ui.set_scanned(data["scanned"] == true);
        self.ui.set_selected_count(integer(data, "selectedCount"));
        self.ui.set_selected_files(integer(data, "selectedFiles"));
        if let Some(installs) = data["installs"].as_array() {
            let versions: Vec<_> = installs
                .iter()
                .map(|install| string(install, "version").to_owned())
                .collect();
            if versions != *self.versions.borrow() {
                self.ui.set_versions(ModelRc::new(VecModel::from(
                    versions
                        .iter()
                        .map(|version| version.as_str().into())
                        .collect::<Vec<_>>(),
                )));
                self.versions.replace(versions);
            }
        }
        if let Some(version) = data["aeVersion"].as_str() {
            if version != self.version.borrow().as_str() {
                self.version.replace(version.into());
            }
            let index = self.versions.borrow().iter().position(|row| row == version);
            self.ui
                .set_version_index(index.map_or(-1, |index| index as i32));
        }
        self.refresh_groups();
    }

    fn refresh_groups(&self) {
        let filter = self.filter.borrow();
        let groups = self.groups.borrow();
        let filtered: Vec<_> = groups
            .iter()
            .filter(|row| {
                filter.is_empty()
                    || row.label.to_lowercase().contains(filter.as_str())
                    || row.vendor.to_lowercase().contains(filter.as_str())
            })
            .collect();
        if filtered.len() != self.shown_groups.row_count()
            || filtered.iter().enumerate().any(|(index, row)| {
                self.shown_groups
                    .row_data(index)
                    .is_none_or(|old| old.id != row.id)
            })
        {
            self.shown_groups
                .set_vec(filtered.into_iter().cloned().collect::<Vec<_>>());
            return;
        }
        for (index, row) in filtered.into_iter().enumerate() {
            if self.shown_groups.row_data(index).as_ref() != Some(row) {
                self.shown_groups.set_row_data(index, row.clone());
            }
        }
    }

    fn apply_host(&self, data: &Value) {
        let label = match data["hosts"].as_array() {
            Some(hosts) if !hosts.is_empty() => {
                let best = hosts
                    .iter()
                    .find(|host| host["foreground"] == true)
                    .or_else(|| hosts.iter().find(|host| host["editorVisible"] == true))
                    .unwrap_or(&hosts[0]);
                let version = best["version"].as_str().unwrap_or("已运行");
                if hosts.len() > 1 {
                    format!("运行 AE：{version}（{} 个实例）", hosts.len())
                } else {
                    format!("运行 AE：{version}")
                }
            }
            _ if data.get("error").is_some() => "运行 AE：读取失败".into(),
            _ => "运行 AE：未检测".into(),
        };
        self.ui.set_host_text(label.into());
    }

    fn apply_engine(&self, data: &Value) {
        let session = &data["session"];
        if !session.is_object() {
            return;
        }
        self.ui.set_engine_available(data["available"] == true);
        self.ui.set_engine_running(session["running"] == true);
        self.ui.set_engine_confirmed(session["confirmed"] == true);
        if session["confirmed"] == true && !self.restored.replace(true) {
            self.desktop.borrow_mut().reset_tray_tip();
            if self.ui.get_notice() == RESTORE_TIMEOUT {
                self.notice("", false);
            }
        }
        self.ui.set_engine_starting(session["starting"] == true);
        self.ui.set_engine_stopping(session["stopping"] == true);
        self.ui.set_engine_busy(session["busy"] == true);
        self.ui
            .set_effect_enabled(session["effectRequested"] == true);
        self.ui
            .set_language_enabled(session["languageRequested"] == true);
        self.ui
            .set_engine_summary(string(session, "summary").into());
        self.ui
            .set_effect_status(string(session, "effectStatus").into());
        self.ui
            .set_language_status(string(session, "languageStatus").into());
        self.ui
            .set_profile_directory(string(data, "profileDir").into());
        self.ui.set_fixer_installed(data["fixerInstalled"] == true);
        let start_error = string(session, "startError");
        if !start_error.is_empty() {
            self.notice(start_error, true);
        }
        let stop_error = string(session, "stopError");
        if !stop_error.is_empty() {
            if !self.closing.get() || self.close_acknowledged.get() {
                self.closing.set(false);
            }
            self.notice(stop_error, true);
        } else if self.closing.get()
            && self.close_acknowledged.get()
            && !self.ui.get_engine_running()
            && !self.ui.get_engine_busy()
        {
            self.quit();
        }
        if let Some(message) = data["rescueResult"]["message"].as_str() {
            self.notice(message, data["rescueResult"]["ok"] == false);
        }
    }

    fn notice(&self, message: &str, error: bool) {
        self.ui.set_notice(message.into());
        self.ui.set_notice_error(error);
    }

    fn sync_hotkey(&self) {
        let shortcut = if self.ui.get_service_ready() {
            self.picker.shortcut()
        } else {
            String::new()
        };
        let available = self
            .desktop
            .borrow_mut()
            .sync_hotkey(&shortcut);
        self.picker.shortcut_available(available);
    }

    fn native_event(self: &Rc<Self>, event: Event) {
        match event {
            Event::Open => {
                if self.show_window().is_ok() {
                    if self.ui.get_notice() == RESTORE_TIMEOUT {
                        self.ui.set_route(2);
                    }
                    self.desktop.borrow_mut().hide_tray();
                    platform::focus_window(self.ui.window());
                }
            }
            Event::Exit => self.close(),
            Event::Picker => {
                if self.ui.get_service_ready() {
                    self.picker.open();
                }
            }
            Event::Foreground => self.sync_hotkey(),
            Event::TaskbarCreated => self.desktop.borrow_mut().restore_tray(),
        }
    }

    fn show_window(self: &Rc<Self>) -> Result<(), String> {
        self.ui.show().map_err(|error| error.to_string())?;
        self.background.set_visible(true);
        self.publish_main_window(3);
        Ok(())
    }

    fn publish_main_window(self: &Rc<Self>, attempts: u8) {
        if let Some(hwnd) = self.desktop.borrow_mut().attach_workbench(self.ui.window()) {
            self.lease.borrow_mut().publish_window(hwnd);
        } else if attempts > 0 {
            let app = Rc::downgrade(self);
            Timer::single_shot(Duration::from_millis(20), move || {
                if let Some(app) = app.upgrade() {
                    app.publish_main_window(attempts - 1);
                }
            });
        }
    }

    fn close(self: &Rc<Self>) {
        if self.closing.replace(true) {
            return;
        }
        self.close_acknowledged.set(false);
        self.restore.set(false);
        self.picker.close();
        if !self.ui.get_service_ready() || !self.send(CLOSE, "engine-stop-async") {
            self.quit();
        } else {
            self.sync_fast_timer();
        }
    }

    fn quit(&self) {
        let _ = slint::quit_event_loop();
    }
}

fn plugin_row(data: &Value) -> PluginRow {
    PluginRow {
        id: string(data, "id").into(),
        label: string(data, "label").into(),
        vendor: string(data, "vendor").into(),
        files: integer(data, "fileCount"),
        effects: integer(data, "effects"),
        selected: data["selected"] == true,
        builtin: data["builtinAdobe"] == true,
    }
}

fn string<'a>(data: &'a Value, name: &str) -> &'a str {
    data[name].as_str().unwrap_or_default()
}

fn integer(data: &Value, name: &str) -> i32 {
    data[name]
        .as_i64()
        .and_then(|value| i32::try_from(value).ok())
        .unwrap_or_default()
}
