use std::{
    fs, io,
    path::{Path, PathBuf},
    process::Command,
    sync::{Arc, Mutex},
    thread,
    time::Duration,
};

use aelocalizer_platform::{settings, startup, updater};
use serde::Serialize;
use serde_json::{Map, Value, json};

use crate::Error;

const VALID_THEMES: [&str; 3] = ["light", "dark", "system"];
const VALID_ACCENTS: [&str; 6] = ["blue", "violet", "teal", "amber", "rose", "slate"];
const VALID_DENSITY: [&str; 3] = ["compact", "normal", "relaxed"];
const VALID_FONT_SCALE: [&str; 3] = ["small", "normal", "large"];

#[derive(Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
struct Appearance {
    theme: String,
    accent: String,
    density: String,
    font_scale: String,
    ui_font: String,
    text_color: String,
    reduce_motion: bool,
    plate: f64,
    auto_scan: bool,
}

impl Appearance {
    fn load(saved: &Map<String, Value>) -> Self {
        let text = |key: &str| saved.get(key).and_then(Value::as_str).unwrap_or("").trim();
        let pick = |key, choices: &[&str], default: &str| {
            let value = text(key);
            if choices.contains(&value) { value.into() } else { default.into() }
        };
        let color = text("text_color");
        Self {
            theme: pick("ui_theme", &VALID_THEMES, "light"),
            accent: pick("accent_key", &VALID_ACCENTS, "blue"),
            density: pick("density", &VALID_DENSITY, "normal"),
            font_scale: pick("font_scale", &VALID_FONT_SCALE, "normal"),
            ui_font: text("ui_font").chars().take(64).collect(),
            text_color: if valid_text_color(color) { color.to_ascii_lowercase() } else { String::new() },
            reduce_motion: saved.get("reduce_motion").and_then(Value::as_bool).unwrap_or(false),
            plate: saved.get("plate").and_then(Value::as_f64).filter(|p| (0.0..=1.0).contains(p)).unwrap_or(0.85),
            auto_scan: saved.get("auto_scan").and_then(Value::as_bool).unwrap_or(true),
        }
    }
}

fn valid_text_color(value: &str) -> bool {
    let Some(digits) = value.strip_prefix('#') else { return false; };
    matches!(digits.len(), 3 | 6) && digits.bytes().all(|byte| byte.is_ascii_hexdigit())
}

#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
struct UpdateData {
    repository: String,
    state: String,
    text: String,
    latest: String,
    notes: String,
    #[serde(skip)] download_url: String,
    #[serde(skip)] sha256: String,
    #[serde(skip)] file: String,
    progress: i64,
    exit_ready: bool,
}

impl UpdateData {
    fn new(repository: String) -> Self {
        Self { repository, progress: -1, ..Self::default() }
    }

    fn busy(&self) -> bool {
        matches!(self.state.as_str(), "checking" | "downloading" | "installing")
    }

    fn set(&mut self, state: &str, text: impl Into<String>) {
        self.state = state.into();
        self.text = text.into();
    }
}

pub struct SettingsUi {
    root: PathBuf,
    app_exe: PathBuf,
    workbench_pid: Option<u32>,
    appearance: Appearance,
    update: Arc<Mutex<UpdateData>>,
}

impl SettingsUi {
    pub fn new(root: &Path) -> Self {
        let saved = settings::load(root);
        let stored = saved.get("update_repository").and_then(Value::as_str).unwrap_or("");
        let repository = repository(stored).unwrap_or_else(|error| {
            eprintln!("更新源无效，使用默认仓库：{error}");
            updater::DEFAULT_UPDATE_REPOSITORY.into()
        });
        Self {
            root: root.into(),
            app_exe: std::env::current_exe().unwrap_or_else(|error| {
                eprintln!("无法获取工作台路径：{error}");
                PathBuf::new()
            }),
            workbench_pid: None,
            appearance: Appearance::load(&saved),
            update: Arc::new(Mutex::new(UpdateData::new(repository))),
        }
    }

    pub fn bind_workbench_process(&mut self, executable: PathBuf, pid: u32) {
        self.app_exe = executable;
        self.workbench_pid = Some(pid);
    }

    pub fn snapshot(&self) -> Value {
        let mut view = json!({
            "version": updater::APP_VERSION,
            "appearance": self.appearance,
            "startupWithAe": startup::is_enabled(&self.root, &self.app_exe),
            "cacheEntries": aelocalizer_translation::Cache::open(self.root.join("ai-cache.json")).len(),
        });
        view["update"] = json!(*self.update.lock().expect("update lock"));
        view
    }

    pub fn installing_update(&self) -> bool {
        self.update.lock().expect("update lock").state == "installing"
    }

    pub fn customize(&mut self, command: crate::Command) -> Result<Value, Error> {
        use crate::Command::*;
        let mut next = self.appearance.clone();
        match command {
            SetUiTheme { theme } if VALID_THEMES.contains(&theme.as_str()) => next.theme = theme,
            SetAccent { accent } if VALID_ACCENTS.contains(&accent.as_str()) => next.accent = accent,
            SetDensity { density } if VALID_DENSITY.contains(&density.as_str()) => next.density = density,
            SetFontScale { scale } if VALID_FONT_SCALE.contains(&scale.as_str()) => next.font_scale = scale,
            SetUiFont { name } => next.ui_font = name.trim().chars().take(64).collect(),
            SetTextColor { color } if color.trim().is_empty() || valid_text_color(color.trim()) => {
                next.text_color = color.trim().to_ascii_lowercase();
            }
            SetReduceMotion { enabled } => next.reduce_motion = enabled,
            SetAutoScan { enabled } => next.auto_scan = enabled,
            SetPlate { plate } => {
                let plate = plate.clamp(0.0, 1.0);
                if !settings::put(&self.root, "plate", json!(plate)) {
                    return Err(Error::Input("保存底板透明度失败"));
                }
                self.appearance.plate = plate;
                return Ok(self.snapshot());
            }
            ResetAppearance => {
                next.accent = "blue".into();
                next.density = "normal".into();
                next.font_scale = "normal".into();
                next.reduce_motion = false;
                next.plate = 0.85;
            }
            _ => return Ok(self.snapshot()),
        }
        if next != self.appearance {
            let values = Map::from_iter([
                ("ui_theme".into(), json!(next.theme)), ("accent_key".into(), json!(next.accent)),
                ("density".into(), json!(next.density)), ("font_scale".into(), json!(next.font_scale)),
                ("ui_font".into(), json!(next.ui_font)), ("text_color".into(), json!(next.text_color)),
                ("reduce_motion".into(), json!(next.reduce_motion)), ("plate".into(), json!(next.plate)),
                ("auto_scan".into(), json!(next.auto_scan)),
            ]);
            if !settings::merge(&self.root, &values) {
                return Err(Error::Input("保存界面设置失败"));
            }
            self.appearance = next;
        }
        Ok(self.snapshot())
    }

    pub fn sync_plate(&mut self, plate: f64) {
        self.appearance.plate = plate;
    }

    pub fn set_startup_with_ae(&self, enabled: bool) -> Result<Value, Error> {
        startup::set_enabled(&self.root, &self.app_exe, enabled)
            .map_err(|error| Error::Settings(error.to_string()))?;
        Ok(self.snapshot())
    }

    pub fn set_update_repository(&self, input: &str) -> Value {
        let result = repository(input).and_then(|repo| {
            let mut data = self.update.lock().expect("update lock");
            if data.busy() { return Ok(false); }
            if repo != data.repository {
                if !settings::put(&self.root, "update_repository", json!(repo)) {
                    return Err("保存更新源失败".into());
                }
                *data = UpdateData::new(repo);
            }
            Ok(true)
        });
        let mut view = self.snapshot();
        view["valid"] = json!(matches!(result, Ok(true)));
        if let Err(error) = result {
            view["message"] = Value::String(error);
        }
        view
    }

    // Claim the job and take its inputs under one lock. Never hold it while
    // doing network/file I/O or collecting a fresh settings snapshot.
    fn run_update<T: Send + 'static>(
        &self,
        prepare: impl FnOnce(&mut UpdateData) -> Option<T>,
        work: impl FnOnce(T, Arc<Mutex<UpdateData>>) + Send + 'static,
    ) -> Value {
        let input = {
            let mut data = self.update.lock().expect("update lock");
            if data.busy() { None } else { prepare(&mut data) }
        };
        if let Some(input) = input {
            let shared = self.update.clone();
            if let Err(error) = thread::Builder::new().name("aeloc-update".into())
                .spawn(move || work(input, shared)) {
                let mut data = self.update.lock().expect("update lock");
                let state = match data.state.as_str() {
                    "installing" => "downloaded",
                    "downloading" => "download-error",
                    _ => "error",
                };
                data.set(state, format!("无法启动更新任务：{error}"));
            }
        }
        self.snapshot()
    }

    pub fn check_update(&self) -> Value {
        self.run_update(|data| {
            *data = UpdateData::new(std::mem::take(&mut data.repository));
            data.set("checking", "正在检查 GitHub Releases…");
            Some(data.repository.clone())
        }, |repo, shared| {
            let result = updater::check_github_release(&repo, updater::APP_VERSION);
            let mut data = shared.lock().expect("update lock");
            match result {
                Ok(info) => {
                    if info.has_update {
                        data.set("available", format!("发现新版本 v{}", info.latest));
                        data.notes = info.notes;
                        data.download_url = info.download_url;
                        data.sha256 = info.sha256;
                    } else {
                        data.set("latest", "已是最新版本");
                    }
                    data.latest = info.latest;
                }
                Err(error) => data.set("error", format!("检查失败：{}", first_line(&error.to_string()))),
            }
        })
    }

    pub fn download_update(&self) -> Value {
        let dest = self.root.join("update");
        self.run_update(|data| {
            if !matches!(data.state.as_str(), "available" | "download-error")
                || data.download_url.is_empty() || data.sha256.is_empty() {
                return None;
            }
            data.set("downloading", "正在下载…");
            data.progress = -1;
            Some((data.download_url.clone(), data.sha256.clone()))
        }, move |(url, sha), shared| {
            let progress = |_, percent| {
                shared.lock().expect("update lock").progress = i64::from(percent);
            };
            let result = updater::download(&url, &dest, &sha, progress, Duration::from_secs(30), false);
            let mut data = shared.lock().expect("update lock");
            match result {
                Ok(path) => {
                    data.file = path.to_string_lossy().into_owned();
                    data.progress = 100;
                    data.state = "downloaded".into();
                    data.text = format!("v{} 已下载并验证", data.latest);
                }
                Err(error) => data.set("download-error", format!("下载失败：{}", first_line(&error.to_string()))),
            }
        })
    }

    pub fn install_update(&self) -> Value {
        let workbench_pid = self.workbench_pid;
        self.install_with(move |app, archive, sha256, root| {
            updater::launch_install_with_workbench(app, archive, sha256, root, workbench_pid)
        })
    }

    fn install_with(&self, launch: impl FnOnce(&Path, &Path, &str, &Path)
        -> Result<updater::InstallLaunch, updater::UpdateError> + Send + 'static) -> Value {
        let app = self.app_exe.parent().unwrap_or(Path::new("")).to_owned();
        let root = self.root.clone();
        self.run_update(|data| {
            if data.state != "downloaded" || data.file.is_empty() || data.sha256.is_empty() {
                return None;
            }
            data.set("installing", "正在准备安装更新…");
            Some((PathBuf::from(&data.file), data.sha256.clone()))
        }, move |(archive, hash), shared| {
            let result = launch(&app, &archive, &hash, &root);
            let mut data = shared.lock().expect("update lock");
            match result {
                Ok(installation) => {
                    data.text = if installation.in_place {
                        "更新已准备好，关闭后自动安装".into()
                    } else {
                        format!("更新已准备好，将安装至 {}", installation.target_dir.display())
                    };
                    data.exit_ready = true;
                }
                Err(error) => data.set("downloaded", format!("准备更新失败：{}", first_line(&error.to_string()))),
            }
        })
    }

    pub fn open_update_folder(&self) -> io::Result<()> {
        let data = self.update.lock().expect("update lock");
        let folder = Path::new(&data.file).parent().map(Path::to_owned);
        drop(data);
        open_folder(&folder.unwrap_or_else(|| self.root.join("update")))
    }

    pub fn open_data_dir(&self) -> io::Result<()> { open_folder(&self.root) }

    pub fn data_usage(&self) -> String {
        let mut total = 0_u64;
        let mut files = 0_u64;
        if walk_usage(&self.root, &mut total, &mut files).is_err() { return "—".into(); }
        format!("{} · {} 个文件", human_size(total), files)
    }

    pub fn clear_ai_cache(&self) -> Value {
        let (message, failed) = match fs::remove_file(self.root.join("ai-cache.json")) {
            Ok(()) => ("已清空 AI 翻译缓存（下次翻译会重新请求）".into(), false),
            Err(e) if e.kind() == io::ErrorKind::NotFound => ("翻译缓存已经是空的".into(), false),
            Err(e) => (format!("清理失败：{e}"), true),
        };
        let mut view = self.snapshot();
        view["message"] = Value::String(message);
        if failed {
            view["failed"] = json!(true);
        }
        view
    }
}

fn repository(input: &str) -> Result<String, String> {
    let repo = updater::normalize_github_repository(input).map_err(|error| error.to_string())?;
    Ok(if repo.is_empty() { updater::DEFAULT_UPDATE_REPOSITORY.into() } else { repo })
}

fn first_line(text: &str) -> String {
    text.lines().next().unwrap_or_default().chars().take(200).collect()
}

fn walk_usage(path: &Path, total: &mut u64, files: &mut u64) -> io::Result<()> {
    for entry in fs::read_dir(path)? {
        let entry = entry?;
        let file_type = entry.file_type()?;
        if file_type.is_dir() {
            walk_usage(&entry.path(), total, files)?;
        } else if file_type.is_file() {
            *total += entry.metadata()?.len();
            *files += 1;
        }
    }
    Ok(())
}

fn human_size(bytes: u64) -> String {
    let mut value = bytes as f64;
    for unit in ["B", "KB", "MB", "GB"] {
        if value < 1024.0 || unit == "GB" {
            return if unit == "B" {
                format!("{value:.0} {unit}")
            } else {
                format!("{value:.1} {unit}")
            };
        }
        value /= 1024.0;
    }
    format!("{value:.1} GB")
}

fn open_folder(path: &Path) -> io::Result<()> {
    fs::create_dir_all(path)?;
    let opener = if cfg!(windows) { "explorer" } else { "xdg-open" };
    Command::new(opener).arg(path).spawn()?;
    Ok(())
}

#[cfg(test)]
mod update_state_tests {
    use super::*;
    use std::sync::mpsc;

    #[test]
    fn idle_update_actions_return_without_waiting_for_the_same_lock() {
        let folder = tempfile::tempdir().unwrap();
        let desktop = SettingsUi::new(folder.path());
        let (send, receive) = mpsc::channel();
        thread::spawn(move || {
            let download = desktop.download_update();
            let install = desktop.install_update();
            let _ = send.send((download, install));
        });
        let (download, install) = receive.recv_timeout(Duration::from_secs(2)).unwrap();
        assert_eq!(download["update"]["state"], "");
        assert_eq!(install["update"]["state"], "");
    }

    #[test]
    fn install_waits_for_the_helper_and_a_failed_launch_can_retry() {
        let folder = tempfile::tempdir().unwrap();
        let desktop = SettingsUi::new(folder.path());
        {
            let mut update = desktop.update.lock().unwrap();
            update.state = "downloaded".into();
            update.file = folder
                .path()
                .join("update.zip")
                .to_string_lossy()
                .into_owned();
            update.sha256 = "ab".repeat(32);
        }
        let (started, startup) = mpsc::channel();
        let (failure, fail_after) = mpsc::channel();
        desktop.install_with(move |_, archive, sha, _| {
            assert_eq!(archive.file_name().unwrap(), "update.zip");
            assert_eq!(sha, "ab".repeat(32));
            started.send(()).unwrap();
            fail_after.recv().unwrap();
            Err(updater::UpdateError::Io(io::Error::other("fixture error")))
        });
        startup.recv_timeout(Duration::from_secs(2)).unwrap();
        let pending = desktop.snapshot();
        assert_eq!(pending["update"]["state"], "installing");
        assert_eq!(pending["update"]["exitReady"], false);
        failure.send(()).unwrap();
        wait_for_update(&desktop, |update| update["state"] == "downloaded");

        desktop.install_with(|app, _, _, root| {
            Ok(updater::InstallLaunch {
                target_dir: app.into(),
                log_path: root.join("test-helper.log"),
                in_place: true,
            })
        });
        let ready = wait_for_update(&desktop, |update| update["exitReady"] == true);
        assert_eq!(ready["state"], "installing");
    }

    fn wait_for_update(desktop: &SettingsUi, completed: impl Fn(&Value) -> bool) -> Value {
        let start = std::time::Instant::now();
        loop {
            let snapshot = desktop.snapshot();
            let update = &snapshot["update"];
            if completed(update) {
                return update.clone();
            }
            assert!(start.elapsed() < Duration::from_secs(2), "{update}");
            thread::sleep(Duration::from_millis(10));
        }
    }
}
