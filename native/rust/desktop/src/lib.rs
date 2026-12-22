//! Standalone desktop application services.

mod auto_translation;
mod capture;
mod commands;
mod corpus;
mod cep_inventory;
mod dictionary;
mod effect_picker;
mod engine_start;
mod inventory;
mod live_engine;
mod names;
mod panel_ui;
mod session;
mod settings_ui;
mod translation;
mod translation_profile;
mod wallpaper_media;
mod wallpaper_ui;

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, mpsc::{self, Receiver}};
use std::thread;
use std::time::Instant;

use aelocalizer_core::inventory::{AeInstall, Inventory, ae_installs};

use aelocalizer_engine_api::{EngineBackend, EngineError, HostIdentity, RustGuardBackend};
use aelocalizer_guard_runtime::sys;
use aelocalizer_platform::{hosts, maintenance, settings, updater};
use aelocalizer_translation::CancellationToken;
pub use commands::{CapturedPair, Command, NameQuery, PluginSelection, execute, execute_into};
use serde_json::{Value, json};

use dictionary::Dictionary;
use panel_ui::{PanelCommand, PanelUi};
use settings_ui::SettingsUi;
use translation::Translation;
use wallpaper_ui::WallpaperUi;

#[derive(Debug, thiserror::Error)]
pub enum Error {
    #[error("{0}")]
    Input(&'static str),
    #[error(transparent)]
    Io(#[from] std::io::Error),
    #[error(transparent)]
    Json(#[from] serde_json::Error),
    #[error(transparent)]
    Dictionary(#[from] aelocalizer_dictionary::Error),
    #[error(transparent)]
    Translation(#[from] aelocalizer_translation::AiError),
    #[error(transparent)]
    Panel(#[from] aelocalizer_panels::Error),
    #[error("{0}")]
    Settings(String),
    #[error("{0}")]
    Engine(String),
}

impl From<EngineError> for Error {
    fn from(error: EngineError) -> Self { Self::Engine(error.to_string()) }
}

pub struct Workbench {
    root: PathBuf,
    installs: Vec<AeInstall>,
    include_common: bool,
    version: Option<String>,
    inventory: Option<Inventory>,
    plugin_scan: inventory::PluginScan,
    dictionary: Dictionary,
    translation: Translation,
    auto_translation: auto_translation::AutoTranslation,
    picker: effect_picker::Picker,
    catalog_job: Option<BridgeJob>,
    effect_scopes: Option<Arc<auto_translation::EffectScopes>>,
    settings_ui: SettingsUi,
    panel: PanelUi,
    wallpaper_ui: WallpaperUi,
    engine_generation: u64,
    engine_requested: bool,
    failed_reconnects: BTreeMap<(u32, u64), Instant>,
    engine_job: Option<EngineJob>,
    last_start: Option<engine_start::StartReceipt>,
    start_error: Option<String>,
    stop_error: Option<String>,
    rescue_result: Option<Value>,
    rescue_target: Option<(String, hosts::AeHost)>,
    cep_host: Option<hosts::AeHost>,
    cep_guard: Option<engine_start::LaunchedGuard>,
    cep_restored: bool,
    cep_project: Option<commands::CepProject>,
    cep_index: Option<session::MenuPreparation>,
    cep_guard_check: Option<live_engine::GuardCheck>,
    cep_standby_request: Option<String>,
}

enum EngineJob {
    Start(StartJob),
    Stop { result: Receiver<Result<(), Error>>, rescue_pid: Option<u32> },
}

struct StartJob {
    result: Receiver<Result<Option<engine_start::PreparedStart>, Error>>,
    cancel: CancellationToken,
    next: AfterStart,
    show_error: bool,
    launched: Option<engine_start::LaunchedGuard>,
    reconnect_target: Option<HostIdentity>,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum AfterStart {
    None,
    Refresh,
    Stop,
    Abort,
}

fn worker<T: Send + 'static>(name: &str, run: impl FnOnce() -> T + Send + 'static)
    -> std::io::Result<Receiver<T>>
{
    let (send, receive) = mpsc::channel();
    thread::Builder::new().name(name.into()).spawn(move || {
        // A replaced scan or cancelled request drops its receiver.
        let _ = send.send(run());
    })?;
    Ok(receive)
}

// Empty means a worker may still reply. Disconnection completes the request with an error.
fn poll_worker<T, E>(reply: &Receiver<Result<T, E>>, interrupted: impl FnOnce() -> E) -> Option<Result<T, E>> {
    match reply.try_recv() {
        Ok(result) => Some(result),
        Err(mpsc::TryRecvError::Empty) => None,
        Err(mpsc::TryRecvError::Disconnected) => Some(Err(interrupted())),
    }
}

struct BridgeJob {
    cancel: CancellationToken,
    reply: Receiver<std::io::Result<Value>>,
}

impl BridgeJob {
    fn start(root: &Path, host: hosts::AeHost, action: &'static str, fields: Value,
        foreground: bool) -> Result<Self, Error>
    {
        let root = root.to_owned();
        let cancel = CancellationToken::default();
        let token = cancel.clone();
        let reply = worker("aelocalizer-bridge", move || {
            aelocalizer_platform::bridge::request(&root, &host, action, fields, foreground,
                || token.is_cancelled())
        })?;
        Ok(Self { cancel, reply })
    }

    fn poll(&self, interrupted: &str) -> Option<std::io::Result<Value>> {
        poll_worker(&self.reply, || std::io::Error::other(interrupted.to_owned()))
    }
}

impl Drop for BridgeJob {
    fn drop(&mut self) {
        self.cancel.cancel();
    }
}

impl Drop for Workbench {
    fn drop(&mut self) {
        self.drain_engine_job();
    }
}

impl Workbench {
    pub fn local(root: PathBuf) -> Self { Self::with_installs(root, ae_installs(), true) }

    pub fn for_workbench_process(pid: u32) -> Result<Self, Error> {
        let executable = std::env::current_exe()?.with_file_name("AeLocalizer.exe");
        let expected = sys::normalize_image(&executable.to_string_lossy());
        let owner = sys::process_identity(pid).ok().flatten();
        if !owner.is_some_and(|owner| owner.image == expected) {
            return Err(Error::Input("工作台进程与本服务的安装目录不匹配"));
        }
        let root = settings::prepare_data_root()
            .map_err(|error| Error::Settings(format!("无法初始化 Rust 配置：{error}")))?;
        let mut app = Self::local(root);
        app.settings_ui.bind_workbench_process(executable, pid);
        Ok(app)
    }

    pub fn for_cep_host(build: &str) -> Result<Self, Error> {
        let ancestry = hosts::cep_ancestry()?;
        let processes: Option<Vec<_>> = ancestry.iter()
            .map(|&pid| sys::process_identity(pid).ok().flatten()).collect();
        let processes = processes.ok_or(Error::Input("无法确认 CEP 宿主的进程来源"))?;
        let parent = processes.last().filter(|_| {
            processes.len() >= 3 && processes.windows(2).all(|pair| pair[0].ctime >= pair[1].ctime)
                && processes[1..processes.len() - 1].iter().all(|process| {
                    Path::new(&process.image).file_name()
                        .is_some_and(|name| name.eq_ignore_ascii_case("CEPHtmlEngine.exe"))
                })
        }).ok_or(Error::Input("无法确认 CEP 宿主的进程来源"))?;
        let host = hosts::discover()?.into_iter().find(|host| {
            host.pid == parent.pid && host.creation_time == parent.ctime
                && sys::normalize_image(&host.image.to_string_lossy()) == parent.image
                && host.editor_visible
        }).ok_or(Error::Input("未找到 CEP 所属的 AE 编辑窗口"))?;
        if host.version.as_deref() != Some(build) {
            return Err(Error::Input("CEP 与本机服务报告的 AE 构建号不一致"));
        }
        let year = aelocalizer_engine::year_of(build);
        if year.is_empty() { return Err(Error::Input("无法确认当前 AE 受支持的完整构建号")); }
        let support = host.image.parent().filter(|folder| {
            folder.file_name().is_some_and(|name| name.eq_ignore_ascii_case("Support Files"))
        }).ok_or(Error::Input("无法确认当前 AE 的安装目录"))?;
        let install = AeInstall {
            version: year.to_owned(),
            root: support.parent().ok_or(Error::Input("无法确认当前 AE 的安装目录"))?.into(),
        };
        let root = settings::prepare_data_root()?;
        let mut app = Self::with_installs(root, vec![install], true);
        app.cep_host = Some(host);
        app.translation.enable_cep_mode();
        app.start_plugin_scan(year)?;
        app.cep_guard_check = live_engine::GuardPackage::begin_check();
        Ok(app)
    }

    pub fn shutdown_service(&mut self) -> Result<(), Error> {
        self.translation.cancel_job();
        self.auto_translation.reset();
        self.catalog_job = None;
        if self.engine_requested || self.engine_job.is_some() || self.stop_error.is_some()
            || self.cep_guard.is_some() {
            self.stop_and_wait()?;
        }
        Ok(())
    }

    pub fn with_installs(root: PathBuf, installs: Vec<AeInstall>, include_common: bool) -> Self {
        let saved = settings::load(&root);
        Self {
            dictionary: Dictionary::new(&root),
            translation: Translation::new(&root, &saved),
            auto_translation: auto_translation::AutoTranslation::new(&saved),
            picker: effect_picker::Picker::default(),
            catalog_job: None,
            effect_scopes: None,
            settings_ui: SettingsUi::new(&root),
            panel: PanelUi::new(&root),
            wallpaper_ui: WallpaperUi::new(&root),
            engine_generation: 0,
            engine_requested: false,
            failed_reconnects: BTreeMap::new(),
            engine_job: None,
            last_start: None,
            start_error: None,
            stop_error: None,
            rescue_result: None,
            rescue_target: None,
            cep_host: None,
            cep_guard: None,
            cep_restored: false,
            cep_project: None,
            cep_index: None,
            cep_guard_check: None,
            cep_standby_request: None,
            root,
            installs,
            include_common,
            version: None,
            inventory: None,
            plugin_scan: inventory::PluginScan::Idle,
        }
    }

    pub fn root(&self) -> &Path { &self.root }

    pub fn handle(&mut self, command: Command) -> Result<Value, Error> {
        let refresh = command.updates_dictionary();
        let invalidate = (refresh && !matches!(command, Command::AcceptDraft))
            || matches!(command, Command::StopAndClearDictionary);
        let result = self.dispatch(command)?;
        if invalidate {
            self.translation.invalidate();
        }
        if refresh {
            self.reload_active_engine()?;
        }
        Ok(result)
    }

    fn dispatch(&mut self, command: Command) -> Result<Value, Error> {
        use Command as C;
        let cep = self.cep_host.is_some();
        match command {
            C::PluginGroups => Ok(self.inventory_view(None)),
            C::StartPluginScan { version } => self.start_plugin_scan(&version),
            C::PollPluginScan => self.poll_plugin_scan(),
            C::PluginSelection { action } => {
                let id = self.apply_plugin_selection(action)?;
                Ok(self.inventory_view(id.as_deref()))
            }
            C::SetPluginChannels { id, effect, language } => {
                self.update_selection(|inventory| {
                    let group = inventory.groups.iter_mut().find(|g| g.id == id)
                        .ok_or(Error::Input("找不到插件组，请重新扫描"))?;
                    group.channels = aelocalizer_core::inventory::Channels { effect, language };
                    Ok(())
                })?;
                Ok(self.inventory_view(None))
            }
            C::SetChannels { effect, language } => {
                self.update_selection(|inventory| {
                    inventory.set_all_channels(effect, language);
                    Ok(())
                })?;
                Ok(self.state())
            }
            C::Dictionary { query } => self.dictionary.view_with_titles(&query, cep),
            C::CepDictionary { query } => self.dictionary.query_rows(&query, true, 100),
            C::SaveWord { key, zh } => {
                self.dictionary.save_word(&key, &zh)?;
                if cep {
                    return Ok(json!({ "message": "已保存" }));
                }
                self.dictionary.view("")
            }
            C::SaveScopedWord { key, zh } => self.dictionary.save_scoped(&key, &zh),
            C::Names { query, only_zh, vendor } => self.names(&query, only_zh, &vendor),
            C::SaveName { key, zh } => self.save_name(&key, &zh),
            C::PreviewPack { path } => self.dictionary.preview_pack(&path),
            C::ImportPack { path } => self.dictionary.import_pack(&path),
            C::ExportPack { path } => self.dictionary.export_pack(&path),
            C::ExportDictionaryBackup { path } => self.dictionary.export_backup(&path),
            C::ImportDictionaryBackup { path } => self.dictionary.import_backup(&path),
            C::ImportTranslationProfile { path } => {
                if self.translation.running() || self.panel.busy() || self.auto_translation.is_running() {
                    return Err(Error::Input("请等当前翻译任务结束后再迁入设置"));
                }
                let result = self.translation.import_profile(&path)?;
                Ok(self.finish_translation_save(result))
            }
            C::Panel { action } => {
                if self.settings_ui.installing_update() && !matches!(action, PanelCommand::State) {
                    return Err(Error::Input("正在准备更新安装"));
                }
                self.panel.handle(action, || self.installs.iter()
                    .map(|i| i.root.join("Support Files/AfterFX.exe")).collect(),
                    || self.translation.resolved_config(), cep)
            }
            C::ClearDictionary => self.dictionary.clear(),
            C::UndoClearDictionary => self.dictionary.undo_clear(),
            C::TranslationSettings => {
                let mut view = self.translation.settings();
                if cep {
                    view["bundledSelected"] = json!(self.translation.uses_bundled());
                }
                Ok(view)
            }
            C::ConfigureCepBundled { base_url, model, key } => {
                if !cep { return Err(Error::Input("仅 CEP 服务可配置随包翻译模型")); }
                self.translation.configure_bundled(base_url, model, key)?;
                self.auto_translation.reconfigured();
                Ok(self.translation.settings())
            }
            C::TestTranslationConnection => self.translation.test_connection(),
            C::TranslationConnectionState => Ok(self.translation.connection_state()),
            C::SaveTranslationSettings { config, key } => {
                let result = self.translation.save_settings(config, key)?;
                Ok(self.finish_translation_save(result))
            }
            C::Translate { names } => self.translate(names),
            C::PollTranslation => Ok(self.translation.poll()),
            C::CancelTranslation => Ok(self.translation.cancel()),
            C::DiscardDraft => Ok(self.translation.discard()),
            C::RestoreTranslationKey => self.translation.restore_key(),
            C::EditDraft { key, zh } => self.translation.edit(&key, &zh),
            C::AcceptDraft => self.translation.accept(&mut self.dictionary),
            C::EngineState => Ok(self.engine_view()),
            C::CepToggle { enabled, project } => self.cep_toggle(enabled, Some(project)),
            C::CepObserve { project } => self.observe_cep_project(project),
            C::CepHost { project } => {
                if let Some(project) = project { self.prepare_cep_index(project); }
                let host = self.cep_host.as_ref().ok_or(Error::Input("服务未绑定 CEP 宿主"))?;
                Ok(json!({ "pid": host.pid, "build": host.version }))
            }
            C::SetChannelAuto { kind, on } => self.set_channel_auto(&kind, on),
            C::EngineStartAsync => {
                if cep { return self.cep_toggle(true, None); }
                self.start_engine_async(true)?;
                Ok(self.engine_status_view())
            }
            C::EngineStopAsync => self.engine_stop_async(),
            C::EffectOptions { include_verified } => {
                let snapshot = self.capture_snapshot()?;
                Ok(capture::effect_options(self.dictionary.store()?, &self.root, include_verified, &snapshot))
            }
            C::SaveEffectOption { effect, parameter, en, zh } => {
                let snapshot = self.capture_snapshot()?;
                self.dictionary.write(|store, path| {
                    capture::save_effect_option(store, path, &self.root, (&effect, &parameter, &en), &zh, &snapshot)
                })
            }
            C::CapturePoll { history } => self.capture_poll(history),
            C::SetAutoTranslation { enabled, history } => {
                self.auto_translation.enable(&self.root, enabled)?;
                self.capture_poll(history.unwrap_or(true))
            }
            C::TranslateComposition { history } => {
                self.update_auto_session(Self::capture_available())?;
                let diag = self.diagnostics_path();
                self.auto_translation.translate_now(&self.root, &self.dictionary,
                    self.translation.resolved_config(), &diag)?;
                self.capture_poll(history.unwrap_or(true))
            }
            C::PickerCatalog { effects } => {
                let host = self.cep_host.as_ref().ok_or(Error::Input("请从 AE 面板读取效果目录"))?;
                effect_picker::catalog(host, &effects, self.inventory.as_ref(), self.dictionary.store()?.resolve())
            }
            C::PickerOpen => {
                if let Some(host) = &self.cep_host {
                    self.picker.open_for_host(&self.root, host.clone(), false)?;
                } else {
                    self.picker.open(&self.root)?;
                }
                Ok(json!({}))
            }
            C::PickerDismiss => {
                self.picker.dismiss();
                Ok(json!({}))
            }
            C::PickerAdd { id } => {
                self.picker.add(&self.root, &id)?;
                Ok(json!({}))
            }
            C::PickerRemove { index } => {
                self.picker.remove(&self.root, index)?;
                Ok(json!({}))
            }
            C::PickerView { query, selected, favorites_only, layer, favorites, recent } => {
                self.picker.poll(self.inventory.as_ref(), self.dictionary.store()?.resolve());
                Ok(self.picker.view(&query, selected, favorites_only, layer, &favorites, &recent))
            }
            C::LockAutoTranslation { batch_id, kind, effect, parameter, en, zh } => self.dictionary.write(
                |store, path| capture::lock_history_row(store, path, &batch_id, &kind, (&effect, &parameter, &en), &zh)
            ),
            C::UndoAutoTranslation { batch_id } => self.dictionary.write(
                |store, path| capture::undo_history_batch(store, path, &batch_id)
            ),

            // Only the arms above are exposed to the CEP host.
            _ if cep => Err(Error::Input("CEP 本机服务不支持此命令")),

            C::State => Ok(self.state()),
            C::SetPluginVersion { version } => {
                self.set_version(&version)?;
                Ok(self.inventory_view(None))
            }
            C::SetVersion { version } => {
                self.set_version(&version)?;
                Ok(self.state())
            }
            C::Scan { version } => {
                self.scan(&version)?;
                Ok(self.state())
            }
            C::TogglePlugin { id } => {
                self.apply_plugin_selection(PluginSelection::Toggle { id })?;
                Ok(self.state())
            }
            C::SelectThirdParty => {
                self.apply_plugin_selection(PluginSelection::SelectThirdParty)?;
                Ok(self.state())
            }
            C::ClearSelection => {
                self.apply_plugin_selection(PluginSelection::Clear)?;
                Ok(self.state())
            }
            C::ImportEffectNames { path } => self.dictionary.import_effect_names(&path),
            C::BatchClearNames { names } => self.batch_clear_names(&names),
            C::PreviewBatchNames { left, right } => {
                Ok(names::batch_write(&left, &right, &names::known_names(self.inventory.as_ref())).preview)
            }
            C::WriteBatchNames { left, right } => self.write_batch_names(&left, &right),
            C::StopAndClearDictionary => {
                self.stop_and_wait()?;
                self.dictionary.clear()
            }
            C::SettingsUi => Ok(self.settings_ui.snapshot()),
            C::SetUiTheme { .. } | C::SetAccent { .. } | C::SetDensity { .. }
            | C::SetFontScale { .. } | C::SetUiFont { .. } | C::SetTextColor { .. }
            | C::SetReduceMotion { .. } | C::SetAutoScan { .. } | C::SetPlate { .. }
            | C::ResetAppearance => self.settings_ui.customize(command),
            C::WallpaperState => Ok(self.wallpaper_ui.state()),
            C::WallpaperLocal { path } => self.wallpaper_ui.set_local(&path),
            C::WallpaperClear => self.wallpaper_ui.clear(),
            C::WallpaperAdjust { name, value } => self.wallpaper_ui.adjust(&name, &value),
            C::WallpaperPreset { name } => {
                let state = self.wallpaper_ui.preset(&name)?;
                if let Some(plate) = state["plate"].as_f64() {
                    self.settings_ui.sync_plate(plate);
                }
                Ok(state)
            }
            C::SetStartup { enabled } => self.settings_ui.set_startup_with_ae(enabled),
            C::DataUsage => Ok(json!({ "text": self.settings_ui.data_usage() })),
            C::OpenDataDir => {
                self.settings_ui.open_data_dir()?;
                Ok(json!({}))
            }
            C::ClearAiCache => Ok(self.settings_ui.clear_ai_cache()),
            C::Diagnostic => Ok(self.diagnostic()),
            C::OpenEngineLog => {
                let path = self.engine_runtime().paths().log.clone();
                if !path.is_file() { return Err(Error::Input("尚未生成引擎日志")); }
                std::process::Command::new("notepad.exe").arg(&path).spawn()?;
                Ok(json!({}))
            }
            C::SetUpdateRepository { repository } => {
                Ok(self.settings_ui.set_update_repository(&repository))
            }
            C::UpdateCheck => Ok(self.settings_ui.check_update()),
            C::UpdateDownload => Ok(self.settings_ui.download_update()),
            C::UpdateInstall => {
                if self.engine_job.is_some() || self.translation.running() || self.panel.busy() {
                    return Err(Error::Input("请等待当前操作完成"));
                }
                Ok(self.settings_ui.install_update())
            }
            C::OpenUpdateFolder => {
                self.settings_ui.open_update_folder()?;
                Ok(json!({}))
            }
            C::HostState => Ok(host_state_view(hosts::discover())),
            C::WorkbenchPoll { history } => {
                let hosts = hosts::discover();
                let engine = self.poll_engine(true, hosts.as_deref().ok());
                let capture = self.capture_poll(history).unwrap_or_else(|error| {
                    eprintln!("读取自动补译状态失败：{error}");
                    Value::Null
                });
                let mut view = json!({});
                view["host"] = host_state_view(hosts);
                view["engine"] = engine;
                view["capture"] = capture;
                Ok(view)
            }
            C::EngineTick => Ok(self.poll_engine(false, None)),
            C::RememberBackground => {
                if self.engine_view()["session"]["confirmed"] != true {
                    return Err(Error::Input("请等待汉化引擎就绪后再转入后台"));
                }
                if !settings::put(&self.root, "background_on_ae_startup", json!(true)) {
                    return Err(Error::Input("无法保存后台恢复设置"));
                }
                Ok(json!({}))
            }
            C::EngineStart => {
                self.engine_start(None)?;
                Ok(self.engine_view())
            }
            C::EngineRestoreBackground | C::EngineRestoreBackgroundAsync => {
                if settings::get(&self.root, "background_on_ae_startup") == Some(json!(true)) {
                    self.engine_requested = true;
                    return Ok(self.poll_engine(matches!(command, C::EngineRestoreBackgroundAsync), None));
                }
                Ok(self.engine_view())
            }
            C::EngineStop => self.engine_stop(),
            C::EngineLaunch => self.launch_ae(),
            C::EngineFixerInstall => self.change_fixer(true),
            C::EngineFixerRemove => self.change_fixer(false),
            C::EngineRetrust => {
                let install = self.current_install()?;
                let image = maintenance::installed_exe(&install.root)
                    .ok_or(Error::Input("未找到 AfterFX.exe"))?;
                let count = maintenance::trust_modules(&self.root, &install.version, &image)?;
                Ok(json!({ "message": format!("已重新信任当前 AE（{count} 个模块）") }))
            }
            C::EngineEnableSelection => self.enable_runtime_selection(),
            C::EnginePluginEnabled { vendor, enabled } => {
                self.update_selection(|inventory| {
                    for group in inventory.groups.iter_mut().filter(|g| g.vendor == vendor) {
                        group.selected = enabled;
                    }
                    Ok(())
                })?;
                Ok(json!({ "message": "插件选择已保存" }))
            }
            C::EngineRescueTarget => self.prepare_rescue(),
            C::EngineStopAll { target_token } => self.stop_and_end_ae(&target_token),
            C::EngineDismissDialogs => self.dismiss_ae_dialogs(),
            C::Preflight => Ok(json!({ "items": self.preflight() })),
            C::CompatIssues => Ok(json!({ "items": [] })),
            C::CaptureMissing => {
                let snapshot = self.capture_snapshot()?;
                if snapshot.is_object() {
                    Ok(capture::from_live(&snapshot, self.dictionary.store()?))
                } else {
                    Ok(capture::missing())
                }
            }
            C::CaptureCatalog => self.start_catalog_capture(),
            C::CaptureCatalogPoll => self.poll_catalog_capture(),
            C::CorpusFullDiff => {
                let version = self.current_version();
                corpus::diff(&self.root, version.as_deref(), self.dictionary.store()?.resolve(),
                    &names::known_names(self.inventory.as_ref()))
            }
            C::CommitCapturedWords { pairs } => self.dictionary.write(|store, path| capture::commit(store, path, &pairs)),
            C::CaptureHistory => self.capture_poll(true),
        }
    }

    fn finish_translation_save(&mut self, mut result: Value) -> Value {
        if result["saved"] != true { return result; }
        if self.cep_host.is_some() {
            self.translation.clear_bundled();
            result["bundledSelected"] = json!(false);
        }
        self.auto_translation.reconfigured();
        result
    }

    fn diagnostics_path(&self) -> PathBuf {
        self.engine_runtime().paths().out.join("label_diagnostics.json")
    }

    fn capture_host(&self, active: bool) -> Result<Option<hosts::AeHost>, Error> {
        if !self.owns_engine(&self.engine_runtime()) { return Ok(None); }
        let status = RustGuardBackend::new(&self.root).status()?;
        let Some(target) = status.filter(|s| !active || (s.mode == "on" && !s.session_lost))
            .and_then(|s| s.host) else { return Ok(None) };
        if self.cep_target().is_some_and(|host| !engine_start::same_target(&host, &target)) {
            return Ok(None);
        }
        Ok(hosts::discover()?.into_iter().find(|host| {
            (!active || host.editor_visible) && engine_start::matches_host(&target, host)
        }))
    }

    fn capture_snapshot(&self) -> Result<Value, Error> {
        let Some(host) = self.capture_host(false)? else { return Ok(Value::Null) };
        let mut snapshot = auto_translation::menu_report(&self.diagnostics_path(), &host);
        if let Some(inventory) = &self.inventory {
            let aliases = live_engine::EffectAliases::from_inventory(inventory);
            auto_translation::canonicalize_menu_report(&mut snapshot, |effect| {
                aliases.canonical.get(effect).map(|full| (*full).to_owned())
            });
        }
        Ok(snapshot)
    }

    fn start_catalog_capture(&mut self) -> Result<Value, Error> {
        if self.catalog_job.is_none() {
            let status = RustGuardBackend::new(&self.root).status()?;
            let hosts = hosts::discover()?;
            let Ok(target) = engine_start::target_among(&hosts, self.inventory.as_ref(), status.as_ref()) else {
                return Ok(json!({
                    "available": false, "seen": 0, "items": [], "message": capture::CATALOG_MESSAGE,
                }));
            };
            let host = hosts.into_iter().find(|host| engine_start::matches_host(&target, host))
                .ok_or(Error::Input("AE 已重新连接，请重新读取词条"))?;
            self.catalog_job = Some(BridgeJob::start(&self.root, host, "catalog", json!({}), false)?);
        }
        Ok(json!({"running":true}))
    }

    fn poll_catalog_capture(&mut self) -> Result<Value, Error> {
        let Some(job) = &self.catalog_job else { return Ok(json!({"running":false})) };
        let Some(reply) = job.poll("全量枚举已中断") else { return Ok(json!({"running":true})) };
        self.catalog_job = None;
        Ok(capture::catalog_rows(&reply?, self.dictionary.store()?))
    }

    fn capture_available() -> bool {
        live_engine::GuardPackage::directory()
            .is_some_and(|dir| dir.join(aelocalizer_guard_runtime::HOST_BINARY).is_file())
    }

    fn update_auto_session(&mut self, available: bool) -> Result<(), Error> {
        let host = if available && !self.stopping_engine() {
            self.capture_host(true)?
        } else {
            None
        };
        let session = host.zip(self.inventory.as_ref()).map(|(host, inventory)| {
            let scopes = self.effect_scopes.get_or_insert_with(|| {
                Arc::new(auto_translation::EffectScopes::new(inventory, self.cep_host.is_some()))
            });
            (host, scopes.clone())
        });
        self.auto_translation.update_session(session);
        Ok(())
    }

    fn capture_poll(&mut self, history: bool) -> Result<Value, Error> {
        let available = Self::capture_available();
        if self.auto_translation.tracks_session() {
            self.update_auto_session(available)?;
            let diag = self.diagnostics_path();
            if self.auto_translation.tick(
                &self.root,
                &mut self.dictionary,
                || self.translation.resolved_config(),
                &diag,
            )? {
                self.translation.invalidate();
                self.reload_active_engine()?;
            }
        }
        let mut view = self.auto_translation.view(available);
        if history {
            view["history"] = json!(self.dictionary.store()?.auto_history());
        }
        Ok(view)
    }

    fn set_channel_auto(&mut self, kind: &str, on: bool) -> Result<Value, Error> {
        let effect = match kind {
            "effect" => true,
            "lang" | "param" | "enum" => false,
            _ => return Ok(self.engine_view()),
        };
        self.update_selection(|inventory| {
            for group in &mut inventory.groups {
                if effect {
                    group.channels.effect = on;
                } else {
                    group.channels.language = on;
                }
            }
            Ok(())
        })?;
        Ok(self.engine_view())
    }

    fn enable_runtime_selection(&mut self) -> Result<Value, Error> {
        self.update_selection(|inventory| {
            inventory.select_third_party();
            inventory.set_all_channels(true, true);
            Ok(())
        })?;
        let mut view = self.engine_view();
        view["message"] = json!("已勾选第三方插件并开启全部通道");
        Ok(view)
    }

    fn preflight(&mut self) -> Vec<Value> {
        if self.inventory.is_none() {
            return vec![json!({
                "ok": false, "warn": false, "label": "尚未扫描", "detail": "请先扫描插件",
            })];
        }
        let (count, files) = self.selected_counts();
        let (readable, detail) = match self.dictionary.store() {
            Ok(store) => (true, format!("{} 条生效", store.resolve().len())),
            Err(error) => (false, error.to_string()),
        };
        vec![
            json!({
                "ok": count > 0, "warn": false,
                "label": "已勾选插件",
                "detail": format!("{count} 组 / {files} 个文件"),
            }),
            json!({
                "ok": readable, "warn": false, "label": "词典条目", "detail": detail,
            }),
            json!({
                "ok": live_engine::GuardPackage::directory().is_some_and(|dir| dir.is_dir()),
                "warn": true,
                "label": "汉化引擎",
                "detail": "解压完整便携包后可启动引擎",
            }),
        ]
    }

    fn change_fixer(&self, install_fixer: bool) -> Result<Value, Error> {
        let install = self.current_install()?;
        let message = if install_fixer {
            if maintenance::install_fixer(&self.root, &install.root)? {
                "已从备份安装 UTF-8 修复层，请重新启动 AE"
            } else {
                "UTF-8 修复层已安装"
            }
        } else if maintenance::remove_fixer(&self.root, &install.root)? {
            "已移除并备份 UTF-8 修复层，请重新启动 AE"
        } else {
            "UTF-8 修复层未安装"
        };
        Ok(json!({ "message": message }))
    }

    fn launch_ae(&mut self) -> Result<Value, Error> {
        let install = self.current_install()?;
        let exe = maintenance::installed_exe(&install.root).ok_or(Error::Input("未找到 AfterFX.exe"))?;
        std::process::Command::new(&exe).spawn().map_err(Error::Io)?;
        Ok(json!({ "message": format!("已启动 After Effects {}", install.version) }))
    }

    fn diagnostic(&mut self) -> Value {
        let mut lines = vec![
            format!("AeLocalizer {}", updater::APP_VERSION),
            format!("数据目录: {}", self.root.display()),
            "运行时: Rust 服务".to_owned(),
        ];
        if !self.installs.is_empty() {
            let versions: Vec<_> = self.installs.iter().map(|install| install.version.as_str()).collect();
            lines.push(format!(
                "检测到 {} 个 After Effects（{}）",
                self.installs.len(),
                versions.join(", ")
            ));
        }
        let selected = self.version.clone().or_else(|| {
            settings::get(&self.root, "ae_version").and_then(|value| value.as_str().map(str::to_owned))
        });
        lines.push(format!(
            "选定 AE: {}",
            selected.unwrap_or_else(|| "未选".to_owned())
        ));
        if let Ok(store) = self.dictionary.store() {
            lines.push(format!("词典生效条目: {}", store.resolve().len()));
        }
        lines.push(format!(
            "AI 缓存: {} 条",
            aelocalizer_translation::Cache::open(self.root.join("ai-cache.json")).len()
        ));
        json!({ "text": lines.join("\n") })
    }

}

fn host_state_view(hosts: std::io::Result<Vec<hosts::AeHost>>) -> Value {
    match hosts {
        Ok(found) => json!({
            "hosts": found.into_iter().map(|host| json!({
                "pid": host.pid,
                "image": host.image,
                "creationTime": host.creation_time.to_string(),
                "version": host.version,
                "editorVisible": host.editor_visible,
                "foreground": host.foreground,
            })).collect::<Vec<_>>(),
        }),
        Err(error) => json!({ "hosts": [], "error": error.to_string() }),
    }
}
