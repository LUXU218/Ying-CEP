use crate::catalog::{FeatureSelection, InstallPlan, InstallerCatalog, PackageKind, format_bytes};
use crate::downloader::{CatalogSource, TransferControl};
use crate::env_check::{EnvironmentCheck, is_after_effects_running, run_environment_check};
use crate::operations::{
    InstallRequest, ProgressUpdate, clear_cache, compute_storage_breakdown, execute_install,
    uninstall_all, uninstall_packages, verify_installation,
};
use crate::paths::{InstallPathsConfig, PackageStatus, package_status, read_install_paths};
use crate::validator::{check_target, paths_overlap};
use crate::{DriveItem, FeatureCard, InstallerWindow as Window, win_ui};
use slint::{ComponentHandle, Timer, TimerMode, VecModel};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::Duration;

struct State {
    catalog: InstallerCatalog,
    selection: FeatureSelection,
    data_root: String,
    cep_dir: PathBuf,
    config_file: PathBuf,
    offline: Option<PathBuf>,
    packages: PackageStatus,
    control: Option<Arc<TransferControl>>,
    storage_request: u64,
    storage_bytes: Option<(u64, u64)>,
}

type Shared = Arc<Mutex<State>>;

pub fn run_gui(
    uninstall: bool, manage: bool, ae_version: Option<&str>, source: Result<CatalogSource, String>,
    config_file: PathBuf, cep_dir: PathBuf,
) -> Result<(), String> {
    slint::BackendSelector::new().backend_name("winit".into()).renderer_name("software".into())
        .select().map_err(|e| format!("初始化图形界面后端失败：{e}"))?;
    let ui = Window::new().map_err(|e| format!("创建安装程序窗口失败：{e}"))?;
    let (catalog, hint, offline) = source.unwrap_or_else(|err| (
        InstallerCatalog::builtin_default(), format!("仅预览，无法载入清单：{err}"), None,
    ));
    let mut env = run_environment_check(&catalog.min_vc_redist_version);
    let mut drives: Vec<_> = env.drives.iter().filter(|d| !d.is_fat32_blocked).collect();
    drives.sort_by_key(|d| (d.is_system_drive, std::cmp::Reverse(d.free_bytes)));
    let suggested = drives.iter().map(|drive| format!(r"{}:\AeLocalizerData", drive.letter));
    let local = crate::paths::default_local_appdata().join("AeLocalizerData").display().to_string();
    env.recommended_data_root = suggested.chain([local]).find(|path| {
        let check = check_target(path, &cep_dir, 512 * 1024 * 1024, 0);
        if let Err(issue) = check.ensure_valid() { eprintln!("不能推荐 {path}：{issue}"); }
        check.ok
    }).unwrap_or_default();
    if let Some(major) = ae_version.and_then(|s| s.split('.').next()).and_then(|s| s.parse::<u32>().ok()) {
        let version = format!("After Effects {major}.");
        env.ae_installs.sort_by_key(|ae| !ae.version_label.starts_with(&version));
    }
    let data_root = read_install_paths(&config_file).map(|c| c.data_root)
        .unwrap_or_else(|| env.recommended_data_root.clone());
    let packages = package_status(Path::new(&data_root), &cep_dir, &catalog);
    let ids = &packages.installed;
    let mut selection = FeatureSelection::recommended(env.has_nvidia_gpu);
    if ids.contains("core-cep") {
        for feature in selection.features() {
            selection.set_feature(feature.group, feature.installed(ids) && !crate::mam2::manager_only(&catalog));
        }
        selection.enable_cuda |= ids.contains("runtime-torch-cuda");
    }
    show_environment(&ui, &env);
    ui.set_catalog_source_hint(hint.into());
    ui.set_storage_available(manage || config_file.is_file() || cep_dir.join("CSXS/manifest.xml").is_file());
    ui.set_cep_dir_display(cep_dir.display().to_string().into());
    let state = State {
        catalog, selection, data_root, cep_dir, config_file, offline, packages,
        control: None, storage_request: 0, storage_bytes: None,
    };
    state.sync(&ui);
    bind_actions(&ui, Arc::new(Mutex::new(state)));
    if uninstall { ui.set_active_page(4); ui.invoke_refresh_storage(); }
    else if manage { ui.set_active_page(3); ui.invoke_refresh_storage(); }

    // 发布文件和回滚必须做完，关闭窗口不能直接中断工作线程。
    let weak = ui.as_weak();
    ui.window().on_close_requested(move || {
        if let Some(ui) = weak.upgrade() && ui.get_active_page() == 1 {
            toast(&ui, "请等当前操作结束后再关闭窗口。", false);
            return slint::CloseRequestResponse::KeepWindowShown;
        }
        slint::CloseRequestResponse::HideWindow
    });
    let timer = Timer::default();
    let weak = ui.as_weak();
    timer.start(TimerMode::Repeated, Duration::from_secs(1), move || {
        if let Some(ui) = weak.upgrade() { ui.set_ae_running(is_after_effects_running()); }
    });
    ui.show().map_err(|e| format!("显示安装程序窗口失败：{e}"))?;
    win_ui::enable_dark_titlebar(ui.window());
    let weak = ui.as_weak();
    Timer::single_shot(Duration::from_millis(60), move || {
        if let Some(ui) = weak.upgrade() { win_ui::enable_dark_titlebar(ui.window()); }
    });
    let result = slint::run_event_loop().map_err(|e| format!("图形界面运行异常：{e}"));
    ui.hide().map_err(|e| format!("关闭安装程序窗口失败：{e}"))?;
    result
}

fn toast(ui: &Window, message: impl Into<slint::SharedString>, error: bool) {
    ui.set_toast_is_error(error);
    ui.set_toast_message(message.into());
}

fn bind_actions(ui: &Window, state: Shared) {
    // 窗口持有回调，回调只保留弱引用。对话框与后台任务都不持有状态锁。
    macro_rules! on {
        ($event:ident, |$win:ident, $app:ident $(, $arg:ident)*| $body:block) => {{
            let weak = ui.as_weak();
            let $app = state.clone();
            ui.$event(move |$($arg),*| {
                let Some($win) = weak.upgrade() else { return };
                let run = || -> Result<(), String> { $body Ok(()) };
                if let Err(err) = run() { toast(&$win, err, true); }
            });
        }};
    }

    on!(on_data_root_edited, |win, app, input| {
        let mut s = app.lock().unwrap();
        if s.data_root != input.as_str() {
            s.data_root = input.into();
            s.reload(&win);
        }
    });
    on!(on_browse_data_root, |win, _app| {
        if let Some(root) = choose_root(&win, "选择 AI 模型与缓存存放目录")? {
            win.invoke_data_root_edited(root.into());
        }
    });
    on!(on_pick_ae, |win, _app| {
        if let Some(dir) = win_ui::choose_directory(win.window(), "选择 AE 安装目录或 Support Files")? {
            let exe = crate::env_check::ae_executable_at(&dir)
                .ok_or("找不到 AfterFX.exe，请选择 AE 安装目录或其中的 Support Files。")?;
            win.set_ae_path_display(exe.display().to_string().into());
            win.set_ae_summary("已指定 AE 目录".into());
            win.set_toast_message("".into());
        }
    });
    on!(on_toggle_cuda, |win, app, enabled| {
        let mut s = app.lock().unwrap();
        s.selection.enable_cuda = enabled;
        if !enabled { s.selection.mam2 = false; }
        s.sync(&win);
    });
    on!(on_toggle_feature, |win, app, id, selected| {
        let mut s = app.lock().unwrap();
        s.selection.set_feature(id.as_str(), selected);
        if id == "matte" && !selected && crate::mam2::uses_matte(&s.catalog) { s.selection.mam2 = false; }
        if id == "mam2" && selected && !win.get_has_nvidia() {
            toast(&win, "未检测到 NVIDIA 显卡。MAM2 运行时需要支持 BF16 的 NVIDIA 显卡。", false);
        }
        s.sync(&win);
    });
    on!(on_open_mam2_source, |_win, _app| {
        win_ui::open_mam2_source()?;
    });
    on!(on_toggle_keep_archives, |win, app, _keep| {
        app.lock().unwrap().sync(&win);
    });
    on!(on_pick_offline_folder, |win, app| {
        let Some(dir) = win_ui::choose_directory(win.window(), "选择离线包或 installer-catalog.json 所在目录")?
            else { return Ok(()) };
        let mut s = app.lock().unwrap();
        let path = dir.join("installer-catalog.json");
        if path.try_exists().map_err(|e| format!("无法访问 {}：{e}", path.display()))? {
            s.catalog = InstallerCatalog::load_from_file(&path)?;
            if s.catalog.package(crate::mam2::FEATURE).is_none() { s.selection.mam2 = false; }
            s.packages = package_status(Path::new(&s.data_root), &s.cep_dir, &s.catalog);
            win.set_catalog_source_hint(format!("离线清单：{}", dir.display()).into());
        }
        toast(&win, format!("已载入离线目录：{}", dir.display()), false);
        s.offline = Some(dir);
        s.sync(&win);
    });
    on!(on_clear_offline_folder, |win, app| {
        let mut s = app.lock().unwrap();
        s.offline = None;
        s.sync(&win);
    });
    on!(on_toggle_pause, |win, app| {
        if let Some(c) = &app.lock().unwrap().control { win.set_transfer_paused(c.toggle_pause()); }
    });
    on!(on_cancel_operation, |win, app| {
        if let Some(c) = &app.lock().unwrap().control { c.cancel(); }
    });
    on!(on_open_data_folder, |win, app| {
        let s = app.lock().unwrap();
        let root = if win.get_active_page() == 3 { s.active_paths()?.data_root } else { s.data_root.clone() };
        drop(s);
        win_ui::open_in_explorer(Path::new(&root))?;
    });
    on!(on_open_storage_folder, |_win, app, id| {
        let paths = app.lock().unwrap().active_paths()?;
        let path = match id.as_str() {
            "models" => paths.models_root, "media" => paths.media_models_root,
            "workspace" => paths.workspace_root, "cache" => paths.media_cache_root,
            _ => return Err("无法识别存储目录。".into()),
        };
        if !Path::new(&path).is_dir() { return Err(format!("目录尚未创建：{path}")); }
        win_ui::open_in_explorer(Path::new(&path))?;
    });
    on!(on_browse_migrate_target, |win, _app| {
        if let Some(root) = choose_root(&win, "选择迁移后的新目录")? {
            win.set_migrate_target_input(root.into());
            win.invoke_migrate_target_edited(win.get_migrate_target_input());
        }
    });
    on!(on_migrate_target_edited, |win, app, input| {
        app.lock().unwrap().validate_migration(&win, input.as_str());
    });
    on!(on_refresh_storage, |win, app| { refresh_storage(&win, &app)?; });
    on!(on_close_app, |win, _app| { slint::quit_event_loop().map_err(|e| e.to_string())?; });

    on!(on_start_install, |win, app| {
        let req = app.lock().unwrap().install_request(win.get_keep_archives());
        task(&win, &app, "正在准备安装…", true,
            move |control, report| execute_install(&req, control, report),
            |ui, state, out| {
                state.reload(ui);
                ui.set_result_title("安装完成".into());
                ui.set_result_summary(format!(
                    "本次安装 {} 个组件，跳过已装 {} 个。模型目录位于 {}。{}{}",
                    out.installed_ids.len(), out.skipped_ids.len(), out.data_root, out.vc_redist_status, preservation_summary(&out.preserved_notes),
                ).into());
                ui.set_active_page(2);
            });
    });
    on!(on_uninstall_single_feature, |win, app, group| {
        let s = app.lock().unwrap();
        let cfg = s.active_paths()?;
        if cfg.data_root != s.data_root { return Err("安装路径已变化，请重新打开管理器后再卸载。".into()); }
        let (cep, catalog, config) = (s.cep_dir.clone(), s.catalog.clone(), s.config_file.clone());
        let targets = catalog.packages.iter()
            .filter(|p| p.kind == PackageKind::Feature && p.group == group.as_str() && s.packages.installed.contains(&p.id))
            .map(|p| p.id.clone()).collect();
        drop(s);
        task(&win, &app, "正在卸载功能包…", false,
            move |_, _| uninstall_packages(cfg.managed_model_root()?, &cep, &config, targets, &catalog, true),
            move |ui, state, out| {
                state.selection.set_feature(group.as_str(), false);
                if out.removed_ids.iter().any(|id| id == crate::mam2::FEATURE) { state.selection.mam2 = false; }
                state.reload(ui);
                toast(ui, format!("已卸载 {} 个组件，释放 {}。{}", out.removed_ids.len(), format_bytes(out.freed_bytes),
                    preservation_summary(&out.preserved_notes)), !out.preserved_notes.is_empty());
            });
    });
    on!(on_start_migrate, |win, app| {
        let dest = PathBuf::from(win.get_migrate_target_input().trim());
        let models_only = !win.get_include_workspace();
        let remove = win.get_can_remove_source() && win.get_migrate_remove_old();
        let s = app.lock().unwrap();
        let cfg = s.active_paths()?;
        let (cep, config, version) = (s.cep_dir.clone(), s.config_file.clone(), s.catalog.version.clone());
        drop(s);
        task(&win, &app, "正在准备换盘迁移…", true,
            move |control, report| crate::migration::migrate_selected(&cfg, &dest, &cep, &config,
                models_only, remove, false, Some(&version), control, report),
            move |ui, state, out| {
                state.data_root = out.new_data_root;
                ui.set_migrate_target_input("".into());
                ui.set_migrate_remove_old(false);
                state.reload(ui);
                let scope = if models_only { "模型" } else { "模型和工作区" };
                let mut message = format!("{scope}已切换至 {}，共核对 {} 个文件（{}）。",
                    state.data_root, out.copied_files, format_bytes(out.copied_bytes));
                if !remove { message.push_str("源文件保留在原目录。"); }
                if remove && !out.removed_old { message.push_str("部分旧文件已保留，请检查原目录。"); }
                if let Some(err) = &out.registration_error { message.push_str(&format!("更新 Windows 安装信息失败：{err}")); }
                toast(ui, message, out.registration_error.is_some());
            });
    });
    on!(on_clear_cache, |win, app| {
        let cfg = app.lock().unwrap().active_paths()?;
        task(&win, &app, "正在清理临时缓存…", false, move |_, _| clear_cache(&cfg),
            |ui, _, out| {
                let mut message = format!("已释放 {}，清理 {} 项", format_bytes(out.freed_bytes), out.removed_items);
                for (n, label) in [
                    (out.preserved_output_jobs as u64, "项工程成品已保留"),
                    (out.skipped_active_jobs, "个运行中任务已保留"),
                    (out.skipped_items, "个无法确认或被占用的项目已跳过"),
                ] {
                    if n > 0 { message.push_str(&format!("，{n} {label}")); }
                }
                toast(ui, message, out.skipped_items > 0);
            });
    });
    on!(on_run_health_check, |win, app| {
        let s = app.lock().unwrap();
        let (cfg, cep, catalog) = (s.active_paths()?, s.cep_dir.clone(), s.catalog.clone());
        drop(s);
        task(&win, &app, "正在核验组件…", false, move |_, _| Ok(verify_installation(&cfg, &cep, &catalog)),
            |ui, _, out| {
                ui.set_health_ok(out.ok);
                let report = if out.ok {
                    if out.outdated_packages.is_empty() {
                        format!("已检查核心扩展、{} 个登记组件及清单提供的校验值。", out.checked_packages)
                    } else {
                        let list = out.outdated_packages.iter().take(4).map(String::as_str).collect::<Vec<_>>().join("；");
                        format!("已检查 {} 个组件，文件均存在。其中 {} 个组件的版本或包摘要与当前清单不同。\n{list}",
                            out.checked_packages, out.outdated_packages.len())
                    }
                } else {
                    let examples = out.missing_files.iter().chain(&out.corrupted_files).take(4)
                        .map(String::as_str).collect::<Vec<_>>().join("；");
                    format!("缺失 {} 项，校验失败 {} 项。可在「安装与模型」重新安装对应组件。\n{examples}",
                        out.missing_files.len(), out.corrupted_files.len())
                };
                ui.set_health_report(report.into());
            });
    });
    on!(on_start_uninstall, |win, app| {
        let models = win.get_uninstall_delete_models();
        let personal = win.get_uninstall_delete_user_data();
        let s = app.lock().unwrap();
        let (cep, config) = (s.cep_dir.clone(), s.config_file.clone());
        drop(s);
        task(&win, &app, "正在卸载组件…", false,
            move |_, _| uninstall_all(&cep, &config, models, personal, false, false),
            |ui, state, out| {
                state.reload(ui);
                ui.set_result_title("AeLocalizer · 映 已卸载".into());
                let notes = out.preserved_notes.join("\n");
                ui.set_result_summary(format!("已移除 AE 扩展、开始菜单快捷方式和卸载项。\n{notes}").into());
                ui.set_active_page(2);
            });
    });
}

fn preservation_summary(notes: &[String]) -> String {
    match notes {
        [] => String::new(),
        [one] => format!("\n{one}"),
        [first, ..] => format!("\n{first}（共 {} 项）", notes.len()),
    }
}

fn choose_root(ui: &Window, title: &str) -> Result<Option<String>, String> {
    Ok(win_ui::choose_directory(ui.window(), title)?.map(|mut path| {
        if path.parent().is_none() { path.push("AeLocalizerData"); }
        path.display().to_string()
    }))
}

fn show_progress(ui: &Window, p: ProgressUpdate) {
    ui.set_progress_value(p.overall_fraction.clamp(0.0, 1.0));
    ui.set_progress_stage(p.stage_title.into());
    ui.set_progress_detail(p.detail.into());
    ui.set_progress_speed(p.speed_text.into());
    ui.set_progress_eta(p.eta_text.into());
}

// 只把计算所需的快照移入工作线程。窗口更新和状态修改都在事件循环执行。
fn task<T: Send + 'static>(
    ui: &Window, state: &Shared, title: &str, cancellable: bool,
    work: impl FnOnce(&TransferControl, &mut dyn FnMut(ProgressUpdate)) -> Result<T, String> + Send + 'static,
    finish: impl FnOnce(&Window, &mut State, T) + Send + 'static,
) {
    let page = ui.get_active_page();
    let weak = ui.as_weak();
    let control = TransferControl::new();
    let state = state.clone();
    state.lock().unwrap().control = cancellable.then(|| control.clone());
    ui.set_toast_message("".into());
    ui.set_transfer_cancellable(cancellable);
    ui.set_transfer_paused(false);
    show_progress(ui, ProgressUpdate::new(0.0, title, ""));
    ui.set_task_page(page);
    ui.set_active_page(1);
    thread::spawn(move || {
        let result = work(&control, &mut |p| {
            if let Err(e) = weak.upgrade_in_event_loop(move |ui| show_progress(&ui, p)) {
                eprintln!("无法更新进度：{e}");
            }
        });
        if let Err(e) = weak.upgrade_in_event_loop(move |ui| {
            ui.set_active_page(page);
            let mut s = state.lock().unwrap();
            s.control = None;
            match result {
                Ok(out) => finish(&ui, &mut s, out),
                Err(err) => {
                    s.reload(&ui);
                    toast(&ui, err, true);
                }
            }
            drop(s);
            if page == 3 { ui.invoke_refresh_storage(); }
        }) {
            eprintln!("无法显示操作结果：{e}");
        }
    });
}

fn show_environment(ui: &Window, env: &EnvironmentCheck) {
    ui.set_ae_running(env.ae_running);
    let ae = env.ae_installs.iter().take(3).map(|a| a.version_label.replace("After Effects ", "AE "))
        .collect::<Vec<_>>().join(" / ");
    ui.set_ae_summary(if ae.is_empty() { "未检测到 AE".into() } else { format!("已装：{ae}").into() });
    ui.set_ae_path_display(env.ae_installs.first().map(|ae| ae.executable.as_str())
        .unwrap_or("可手动定位 AfterFX.exe，也可先安装扩展").into());
    ui.set_gpu_summary(env.gpu_summary.as_str().into());
    ui.set_has_nvidia(env.has_nvidia_gpu);
    ui.set_vc_summary(if env.vc_redist_installed { "VC++ 运行库已就绪" } else { "将自动补装 VC++" }.into());
    ui.set_ae_pref_hint(match env.ae_script_pref_enabled {
        Some(true) => "已开启脚本写入和网络访问权限",
        Some(false) => "未开启脚本写入和网络访问权限，请检查 AE 首选项",
        None => "未检测到权限状态，请在 AE 首选项中确认",
    }.into());
    let drives: Vec<_> = env.drives.iter().map(|d| DriveItem {
        folder: if env.recommended_data_root.starts_with(&d.letter) { env.recommended_data_root.as_str().into() }
                else { format!(r"{}:\AeLocalizerData", d.letter).into() },
        letter: d.letter.as_str().into(), free_text: format_bytes(d.free_bytes).into(),
        used: if d.total_bytes == 0 { 0.0 } else { d.total_bytes.saturating_sub(d.free_bytes) as f32 / d.total_bytes as f32 },
        fs_name: d.file_system.as_str().into(), recommended: env.recommended_data_root.starts_with(&d.letter),
        blocked: d.is_fat32_blocked,
    }).collect();
    ui.set_drives(slint::ModelRc::new(VecModel::from(drives)));
}

impl State {
    fn active_paths(&self) -> Result<InstallPathsConfig, String> {
        InstallPathsConfig::current(&self.config_file, &self.cep_dir, Path::new(&self.data_root))
    }

    fn install_request(&self, keep_archives: bool) -> InstallRequest {
        InstallRequest {
            catalog: self.catalog.clone(), selected_package_ids: self.selection.requested_feature_ids(&self.catalog),
            enable_cuda: self.selection.enable_cuda, include_required: true, data_root: self.data_root.clone().into(),
            cep_dir: self.cep_dir.clone(), config_file: self.config_file.clone(),
            offline_sources: self.offline.clone().into_iter().collect(), keep_archives,
            skip_vc_redist: false, skip_registry: false, skip_ae_running_check: false,
        }
    }

    fn reload(&mut self, ui: &Window) {
        self.packages = package_status(Path::new(&self.data_root), &self.cep_dir, &self.catalog);
        self.sync(ui);
    }

    fn feature_cards(&self) -> Vec<FeatureCard> {
        let enabled = self.selection.enable_cuda;
        let size = |id| self.catalog.package(id).map_or(0, |p| p.installed_bytes);
        self.selection.features().into_iter().filter_map(|feature| {
            let base = self.catalog.package(feature.base);
            let cuda = feature.cuda.filter(|_| enabled).and_then(|id| self.catalog.package(id));
            let package = cuda.or(base)?;
            let mut bytes = size(feature.base)
                .saturating_add(cuda.map_or(0, |p| p.installed_bytes))
                .saturating_add(feature.extras.iter().map(|&id| size(id)).sum::<u64>());
            if feature.group == "translate" { bytes = bytes.saturating_add(size("runtime-llama")); }
            let mam2 = feature.group == "mam2";
            if mam2 { bytes += crate::mam2::CHECKPOINTS.iter().map(|w| w.bytes).sum::<u64>(); }
            let separation = feature.group == "separation";
            let mut size_text = format_bytes(bytes);
            if separation && !self.packages.installed.contains("runtime-py-cpu") { size_text.push_str(" + 共享库"); }
            let hint = match (separation, enabled) {
                (true, true) => "复用 CUDA 极速分离",
                (true, false) => "CPU 兼容模式",
                _ => &package.hardware_hint,
            };
            let (name, summary, device) = match feature.group {
                "mam2" => ("MAM2 手选主体抠图", "点选或框选主体", "NVIDIA BF16"),
                "asr" => ("语音转字幕", "人声转写与时间对齐", ""),
                "translate" => ("离线字幕翻译", "Qwen3 本地翻译", ""),
                "separation" => ("人声与伴奏分离", "分离两条音轨", if enabled { "CUDA" } else { "CPU" }),
                "matte" if cuda.is_some() => ("图片与视频精细抠图", "自动抠图与修补", "CUDA"),
                "matte" => ("图片抠图与修补", "人像、跟踪与背景修补", ""),
                "enhance" if cuda.is_some() => ("超分与高画质补帧", "放大与补帧", "CUDA"),
                "enhance" => ("超分与轻量补帧", "放大画面与平滑运动", ""),
                _ => (package.name.as_str(), package.summary.as_str(), hint),
            };
            Some(FeatureCard {
                id: feature.group.into(), name: name.into(), summary: summary.into(),
                size_text: size_text.into(), hardware_hint: device.into(),
                selected: feature.selected || (feature.group == "matte" && self.selection.mam2
                    && crate::mam2::uses_matte(&self.catalog)),
                installed: feature.installed(&self.packages.installed), cuda_enhanced: cuda.is_some() || separation && enabled,
            })
        }).collect()
    }

    fn sync(&self, ui: &Window) {
        let core = self.packages.installed.contains("core-cep");
        ui.set_already_installed(core);
        if core || self.config_file.is_file() { ui.set_storage_available(true); }
        ui.set_app_version(self.catalog.version.as_str().into());
        ui.set_enable_cuda(self.selection.enable_cuda);
        ui.set_offers_cuda(self.catalog.package("runtime-torch-cuda").is_some());
        ui.set_has_mam2(self.catalog.package(crate::mam2::FEATURE).is_some());
        ui.set_has_core(self.catalog.package("core-cep").is_some());
        ui.set_mam2_reuses_matte(crate::mam2::uses_matte(&self.catalog));
        ui.set_data_root_input(self.data_root.as_str().into());
        ui.set_selected_drive(self.data_root.chars().next().map(|c| c.to_ascii_uppercase().to_string()).unwrap_or_default().into());
        ui.set_features(slint::ModelRc::new(VecModel::from(self.feature_cards())));
        ui.set_has_offline_source(self.offline.is_some());

        let ids = self.selection.requested_feature_ids(&self.catalog);
        let plan = self.packages.current.as_ref().map_err(Clone::clone)
            .and_then(|current| self.catalog.resolve_plan(&ids, self.selection.enable_cuda, true, current));
        let plan = match plan {
            Ok(plan) => plan,
            Err(err) => {
                ui.set_catalog_ready(false);
                ui.set_path_ok(false);
                ui.set_path_has_warning(false);
                ui.set_path_feedback(err.as_str().into());
                ui.set_install_size("—".into());
                ui.set_download_size("—".into());
                ui.set_plan_summary(err.into());
                return;
            }
        };
        let preview = plan.ordered_packages.iter().any(|pkg| !pkg.valid_digests());
        let offline_only = plan.to_install.iter().any(|pkg| self.catalog.package_urls(pkg).is_empty());
        let mam2 = ids.iter().any(|id| id == crate::mam2::FEATURE);
        let local = |name: &str| self.offline.as_ref().is_some_and(|dir| {
            dir.join(name).is_file() || dir.join("packages").join(name).is_file()
        });
        let online: u64 = plan.to_install.iter()
            .filter(|pkg| !self.catalog.package_urls(pkg).is_empty() && !local(&pkg.filename))
            .map(|pkg| pkg.archive_bytes).sum();
        let manager = crate::mam2::manager_only(&self.catalog);
        let needs_kit = manager && plan.to_install.iter()
            .any(|pkg| self.catalog.package_urls(pkg).is_empty() && !local(&pkg.filename));
        let moved = manager && !self.active_paths().is_ok_and(|cfg| cfg.data_root == self.data_root);
        ui.set_offline_source_text(match (&self.offline, preview) {
            (_, true) => "仅预览，安装前请导入含有效校验值的 installer-catalog.json。".into(),
            _ if moved => "请保留当前安装目录，更换位置请使用迁移功能。".into(),
            _ if needs_kit => "所选组件需要离线包，请导入完整安装目录。".into(),
            _ if manager && ids.is_empty() => "可直接勾选 MAM2，安装其他模型请先导入离线包。".into(),
            (Some(_), false) if mam2 && online > 0 => "优先复用已校验的本地文件".into(),
            (Some(_), false) if offline_only => "使用本地安装包".into(),
            (None, false) if offline_only => "所选组件需要本地安装包，请导入离线包目录。".into(),
            (Some(_), false) => "优先复用已校验的本地文件".into(),
            (None, false) => "当前使用在线多源断点续传下载，也可导入本地离线包。".into(),
        });
        let keep_archives = ui.get_keep_archives();
        ui.set_install_size(format_bytes(plan.total_installed_bytes).into());
        ui.set_download_size(if online == 0 { "无需下载".into() } else { format_bytes(online).into() });
        let v = check_target(&self.data_root, &self.cep_dir, plan.required_data_bytes(keep_archives), plan.cep_required_bytes);
        ui.set_catalog_ready(!preview && (!offline_only || self.offline.is_some())
            && !moved && !needs_kit && (!manager || !ids.is_empty()));
        ui.set_path_ok(v.ok);
        ui.set_suggested_short_path(v.suggested_short_path.unwrap_or_default().into());
        ui.set_path_has_warning(v.ok && !v.issues.is_empty());
        let feedback = if !v.issues.is_empty() {
            v.issues.iter().filter(|i| v.ok || i.severity == crate::validator::IssueSeverity::Error)
                .map(|i| i.message.as_str()).collect::<Vec<_>>().join(" ")
        } else {
            let fs = v.file_system.as_deref().unwrap_or("未知");
            let free = v.free_bytes.map(format_bytes).unwrap_or_else(|| "未知".into());
            let need = if v.required_bytes > 0 { format!("含暂存需 {} 空间", format_bytes(v.required_bytes)) }
                else { "数据盘无需额外空间".into() };
            format!("{fs}   ·   可用 {free}   ·   {need}")
        };
        ui.set_path_feedback(feedback.into());
        ui.set_plan_summary(if manager && ids.is_empty() { "请选择模型".into() }
            else { plan_summary(&plan, core).into() });
    }

    fn validate_migration(&self, ui: &Window, input: &str) {
        let path = input.trim();
        ui.set_migrate_path_ok(false);
        let message = if path.is_empty() {
            String::new()
        } else if paths_overlap(Path::new(ui.get_current_data_root().as_str()), Path::new(path)) {
            "新旧目录不能相同或互相包含，请选择独立目录。".into()
        } else if let Some((models, all)) = self.storage_bytes {
            let total = if ui.get_include_workspace() { all } else { models };
            let check = check_target(path, &self.cep_dir, total.saturating_add(512 * 1024 * 1024), 0);
            ui.set_migrate_path_ok(check.ok);
            match check.ensure_valid() {
                Err(err) => err,
                Ok(()) => format!("需迁移约 {}，目标盘空间充足。{}", format_bytes(total),
                    check.issues.first().map_or("", |i| &i.message)),
            }
        } else {
            "需要完整的空间统计，请等待统计完成或点击刷新。".into()
        };
        ui.set_migrate_path_feedback(message.into());
    }
}

fn plan_summary(plan: &InstallPlan, core: bool) -> String {
    match plan.to_install.as_slice() {
        [] => "检查并修复".into(),
        [pkg] if pkg.id == "core-cep" && core => "更新核心".into(),
        [pkg] if pkg.id == "core-cep" => "核心扩展".into(),
        list => format!("{} 个组件", list.len()),
    }
}

fn refresh_storage(ui: &Window, state: &Shared) -> Result<(), String> {
    let mut s = state.lock().unwrap();
    s.storage_bytes = None;
    s.storage_request += 1;
    let request = s.storage_request;
    ui.set_migrate_path_ok(false);
    let cfg = s.active_paths()?;
    let cep = s.cep_dir.clone();
    ui.set_can_remove_models(s.config_file.is_file() && cfg.can_clean_migrated_sources(true, &cep));
    ui.set_can_remove_all(s.config_file.is_file() && cfg.can_clean_migrated_sources(false, &cep));
    drop(s);
    ui.set_current_data_root(cfg.data_root.as_str().into());
    ui.set_current_models(cfg.models_root.as_str().into());
    ui.set_current_media(cfg.media_models_root.as_str().into());
    ui.set_current_workspace(cfg.workspace_root.as_str().into());
    ui.set_current_cache(cfg.media_cache_root.as_str().into());
    ui.set_external_libraries("".into());
    ui.set_total_usage_text("正在统计…".into());
    let state = state.clone();
    let weak = ui.as_weak();
    thread::spawn(move || {
        let mut stats = compute_storage_breakdown(&cfg);
        let external = crate::migration::bundled_libraries(&cfg, &cep).and_then(|libraries| {
            let mut drives = std::collections::BTreeSet::new();
            for (_, path) in &libraries {
                let bytes = crate::storage::library_bytes(path)?;
                stats.media_models_bytes += bytes;
                stats.total_bytes += bytes;
                drives.insert(path.components().next().ok_or("外接运行库路径无效。")?.as_os_str().to_string_lossy().into_owned());
            }
            Ok(if libraries.is_empty() { String::new() } else {
                format!("含 {} 个外接运行库（{}），复制后保留原件。", libraries.len(), drives.into_iter().collect::<Vec<_>>().join("、"))
            })
        });
        if let Err(e) = weak.upgrade_in_event_loop(move |win| {
            let mut s = state.lock().unwrap();
            if request != s.storage_request { return; }
            if let Err(e) = &external {
                toast(&win, e.as_str(), true);
            } else if stats.partial {
                toast(&win, "部分目录无法读取，统计不完整。请确认访问权限后刷新。", true);
            } else {
                s.storage_bytes = Some((stats.models_bytes + stats.media_models_bytes, stats.total_bytes - stats.downloads_bytes));
            }
            if let Ok(note) = external { win.set_external_libraries(note.into()); }
            let models = format_bytes(stats.models_bytes.saturating_add(stats.media_models_bytes));
            win.set_models_usage_text(models.as_str().into());
            win.set_cache_usage_text(format_bytes(stats.cache_bytes).into());
            win.set_workspace_usage_text(format_bytes(stats.workspace_bytes).into());
            win.set_total_usage_text(format_bytes(stats.total_bytes).into());
            win.set_uninstall_models_hint(format!("同时删除已下载的 AI 模型文件（当前约 {models}，默认保留）").into());
            s.validate_migration(&win, win.get_migrate_target_input().as_str());
        }) {
            eprintln!("无法更新磁盘统计：{e}");
        }
    });
    Ok(())
}
