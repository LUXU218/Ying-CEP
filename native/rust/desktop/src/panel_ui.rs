use std::{
    fs, io,
    path::{Path, PathBuf},
    sync::{Arc, mpsc::Receiver},
};

use aelocalizer_panels::{self as panels, Localizer, Report, Target, TargetKind, Translations};
use aelocalizer_platform::settings;
use aelocalizer_translation::{AiConfig, translate_panel_labels};
use serde::Deserialize;
use serde_json::{Value, json};

use crate::Error;

#[derive(Deserialize)]
#[serde(tag = "action", rename_all = "kebab-case")]
pub enum PanelCommand {
    State,
    Scan { path: Option<PathBuf> },
    Select { index: usize },
    Extract,
    Translate { labels: Vec<String> },
    Save { words: Translations },
    ChooseSigner { path: PathBuf },
    Preview { selected: Translations, words: Translations, output: Option<PathBuf> },
    Commit,
    CancelReview,
    Restore,
}

enum ApplyMode {
    InPlace,
    Export(PathBuf),
    Install { signer: PathBuf, extensions: PathBuf },
}

struct Pending {
    selected: Translations,
    all: Translations,
    mode: ApplyMode,
}

enum Reply {
    Catalog(Vec<Target>, Vec<String>, Option<String>),
    Extracted(Report, Translations),
    Translated(Translations, String),
    Preview(Pending, Value),
    Saved,
    Written(String, bool, Option<PathBuf>),
}

pub(crate) struct PanelUi {
    root: PathBuf,
    profile: PathBuf,
    targets: Vec<Target>,
    index: Option<usize>,
    report: Option<Arc<Report>>,
    pending: Option<Pending>,
    signer: PathBuf,
    can_restore: bool,
    job: Option<Receiver<Result<Reply, Error>>>,
    status: String,
    error: bool,
}

impl PanelUi {
    pub fn new(root: &Path) -> Self {
        let profile = root.join("panels");
        Self {
            root: root.into(),
            signer: profile.join("ZXPSignCmd.exe"),
            profile,
            targets: Vec::new(),
            index: None,
            report: None,
            pending: None,
            can_restore: false,
            job: None,
            status: String::new(),
            error: false,
        }
    }

    pub fn busy(&self) -> bool { self.job.is_some() }

    pub fn handle(
        &mut self,
        command: PanelCommand,
        executables: impl FnOnce() -> Vec<PathBuf>,
        ai: impl FnOnce() -> AiConfig,
        cep_mode: bool,
    ) -> Result<Value, Error> {
        match command {
            PanelCommand::State => return Ok(self.poll()),
            _ if self.busy() => return Err(Error::Input("正在处理面板或脚本，请稍候")),
            PanelCommand::Scan { path } => {
                let profile = self.profile.clone();
                let root = self.root.clone();
                let mut key = self.target().map(|target| target.key.clone());
                let executables = executables();
                self.start("正在扫描面板与脚本…", move || {
                    let mut paths = locations(&root, &profile)?;
                    if let Some(path) = path {
                        let target = panels::inspect(&path)?;
                        if cep_mode && target.identifier == "com.aelocalizer.cep" {
                            return Err(Error::Input("当前 AeLocalizer 扩展不支持自我汉化"));
                        }
                        key = Some(target.key);
                        if !paths.contains(&path) {
                            paths.push(path);
                            if !settings::put(&root, "panel_locations", json!(paths)) {
                                return Err(Error::Input("保存面板与脚本位置失败"));
                            }
                        }
                    }
                    let (mut catalog, warnings) = panels::discover(&executables, &paths);
                    if cep_mode {
                        catalog.retain(|target| target.identifier != "com.aelocalizer.cep");
                    }
                    Ok(Reply::Catalog(catalog, warnings, key))
                })?;
            }
            PanelCommand::Select { index } => {
                if index >= self.targets.len() {
                    return Err(Error::Input("未找到该面板或脚本"));
                }
                if self.index != Some(index) {
                    self.index = Some(index);
                    self.reset_report();
                    self.refresh_restore();
                    self.status.clear();
                    self.error = false;
                    return Ok(self.view_with("rows", json!([])));
                }
            }
            PanelCommand::Extract => {
                let localizer = self.localizer()?;
                self.pending = None;
                self.start("正在读取界面文字…", move || {
                    let report = localizer.scan()?;
                    let dictionary = localizer.dictionary()?;
                    Ok(Reply::Extracted(report, dictionary))
                })?;
            }
            PanelCommand::Translate { labels } => {
                let report = self.report()?;
                let label_set: std::collections::BTreeSet<_> = labels.iter().collect();
                let chosen: Vec<_> = report.terms.iter().filter(|term| label_set.contains(&term.text))
                    .map(|term| term.text.clone()).collect();
                if chosen.is_empty() { return Err(Error::Input("请先选中要翻译的界面文字")); }
                let config = ai();
                if let Some(problem) = config.validate().first() {
                    return Err(Error::Settings(format!("请先在设置中配置 AI · {problem}")));
                }
                let panel = self.target().expect("读取后应有目标").name.clone();
                self.start("正在翻译所选词条…", move || {
                    let (words, issue) = translate_panel_labels(&config, &panel, &chosen);
                    Ok(Reply::Translated(words, issue))
                })?;
            }
            PanelCommand::Save { words } => {
                let report = self.report()?.clone();
                let localizer = self.localizer()?;
                self.start("正在保存译文…", move || {
                    save_words(&localizer, &report, &words)?;
                    Ok(Reply::Saved)
                })?;
            }
            PanelCommand::ChooseSigner { path } => {
                self.signer = panels::verified_signer(&path)?;
            }
            PanelCommand::Preview { selected, words, output } => {
                let report = self.report()?.clone();
                let localizer = self.localizer()?;
                let mode = if let Some(path) = output {
                    if localizer.target().kind != TargetKind::Jsx || path.extension()
                            .and_then(|value| value.to_str())
                            .is_none_or(|extension| !extension.eq_ignore_ascii_case("jsx")) {
                        return Err(Error::Input("请选择新的 .jsx 文件"));
                    }
                    if path.try_exists()? {
                        return Err(Error::Input("该文件已存在，请选择新的文件名"));
                    }
                    ApplyMode::Export(path)
                } else if localizer.target().signed {
                    ApplyMode::Install {
                        signer: panels::verified_signer(&self.signer)?,
                        extensions: extensions_root()?,
                    }
                } else {
                    ApplyMode::InPlace
                };
                self.pending = None;
                self.start("正在生成预览…", move || {
                    let preview = localizer.preview(&report, &selected)?;
                    let (mode_name, files) = match &mode {
                        ApplyMode::InPlace => ("apply", json!(preview.files)),
                        ApplyMode::Install { .. } => ("install", json!(preview.files)),
                        ApplyMode::Export(path) => ("export", json!([path])),
                    };
                    Ok(Reply::Preview(
                        Pending { selected, all: words, mode },
                        json!({
                            "mode": mode_name,
                            "targetName": localizer.target().name,
                            "termCount": preview.term_count,
                            "files": files,
                        }),
                    ))
                })?;
            }
            PanelCommand::Commit => {
                let report = self.report()?.clone();
                let localizer = self.localizer()?;
                let pending = self.pending.take().ok_or(Error::Input("请先生成应用预览"))?;
                self.start("正在写入汉化文件…", move || {
                    save_words(&localizer, &report, &pending.all)?;
                    let (message, clear, script) = match pending.mode {
                        ApplyMode::InPlace => {
                            let count = localizer.apply(&report, &pending.selected)?;
                            let script = (localizer.target().kind == TargetKind::Jsx)
                                .then(|| display_path(localizer.target()));
                            let hint = if cep_mode { "" } else { "重新打开面板或脚本后生效。" };
                            (format!("已应用到 {count} 个文件。{hint}"), true, script)
                        }
                        ApplyMode::Export(path) => {
                            localizer.export_jsx(&report, &pending.selected, &path)?;
                            ("汉化副本已生成".into(), false, Some(path))
                        }
                        ApplyMode::Install { signer, extensions } => {
                            let menu = localizer.install_signed_copy(&report, &pending.selected, &signer, &extensions)?;
                            let message = format!("已安装。请从「窗口 → 扩展 → {menu}」打开，若菜单尚未出现请重启 AE。");
                            (message, true, None)
                        }
                    };
                    Ok(Reply::Written(message, clear, script))
                })?;
            }
            PanelCommand::CancelReview => {
                self.pending = None;
                self.status.clear();
            }
            PanelCommand::Restore => {
                let localizer = self.localizer()?;
                self.start("正在恢复原文…", move || {
                    let message = if localizer.target().signed {
                        if localizer.remove_signed_copy(&extensions_root()?)? {
                            "已移除汉化副本"
                        } else {
                            "没有已安装的汉化副本"
                        }
                    } else if localizer.restore()? > 0 {
                        "已恢复原文"
                    } else {
                        "没有需要恢复的文件"
                    };
                    Ok(Reply::Written(message.into(), true, None))
                })?;
            }
        }
        Ok(self.view())
    }

    fn start(
        &mut self,
        status: &str,
        work: impl FnOnce() -> Result<Reply, Error> + Send + 'static,
    ) -> Result<(), Error> {
        self.job = Some(crate::worker("panel-localization", work)?);
        self.status = status.into();
        self.error = false;
        Ok(())
    }

    fn poll(&mut self) -> Value {
        let Some(completed) = self.job.as_ref().and_then(|reply| {
            crate::poll_worker(reply, || Error::Input("面板处理已中断"))
        }) else { return self.view() };
        self.job = None;
        match completed {
            Ok(Reply::Catalog(catalog, warnings, key)) => {
                self.targets = catalog;
                self.index = key.and_then(|key| self.targets.iter().position(|target| target.key == key))
                    .or_else(|| (!self.targets.is_empty()).then_some(0));
                self.reset_report();
                self.refresh_restore();
                self.status = summary(format!("找到 {} 个目标", self.targets.len()), &warnings);
                self.view_with("rows", json!([]))
            }
            Ok(Reply::Extracted(report, words)) => {
                let rows: Vec<_> = report.terms.iter().map(|term| json!({
                    "sourceText": term.text,
                    "origin": term.sources.first().unwrap_or(&term.kind),
                    "translation": words.get(&term.text).map(String::as_str).unwrap_or_default(),
                    "selected": true,
                })).collect();
                self.status = summary(format!("读取 {} 条界面文字", rows.len()), &report.warnings);
                self.report = Some(Arc::new(report));
                self.refresh_restore();
                self.view_with("rows", Value::Array(rows))
            }
            Ok(Reply::Translated(words, issue)) => {
                self.status = format!("已生成 {} 条译文", words.len());
                if !issue.is_empty() {
                    self.status.push_str(&format!(" · {issue}"));
                    self.error = true;
                }
                self.view_with("translations", json!(words))
            }
            Ok(Reply::Preview(pending, preview)) => {
                self.pending = Some(pending);
                self.status = "预览已生成".into();
                self.view_with("preview", preview)
            }
            Ok(Reply::Saved) => {
                self.status = "译文已保存".into();
                self.view()
            }
            Ok(Reply::Written(message, clear, script)) => {
                self.status = message;
                self.refresh_restore();
                let mut view = if clear {
                    self.reset_report();
                    self.view_with("rows", json!([]))
                } else {
                    self.view()
                };
                if let Some(path) = script {
                    view["localizedScript"] = json!(path);
                } else if self.target().is_some_and(|target| target.kind == TargetKind::Cep) {
                    view["refreshPanel"] = json!(true);
                }
                view
            }
            Err(error) => {
                self.error = true;
                self.status = error.to_string();
                self.view()
            }
        }
    }

    fn reset_report(&mut self) {
        self.report = None;
        self.pending = None;
    }

    fn target(&self) -> Option<&Target> {
        self.index.and_then(|index| self.targets.get(index))
    }

    fn localizer(&self) -> Result<Localizer, Error> {
        let target = self.target().ok_or(Error::Input("请先选择面板或脚本"))?;
        Ok(Localizer::new(target.clone(), &self.profile)?)
    }

    fn report(&self) -> Result<&Arc<Report>, Error> {
        self.report.as_ref().ok_or(Error::Input("请先读取界面文字"))
    }

    fn refresh_restore(&mut self) {
        self.can_restore = self.target().is_some() && self.localizer().and_then(|localizer| {
            if localizer.target().signed && localizer.target().reason.is_empty() {
                Ok(localizer.signed_copy_installed(&extensions_root()?)?)
            } else {
                Ok(localizer.can_restore()?)
            }
        }).unwrap_or_else(|error| {
            eprintln!("检查面板恢复状态失败：{error}");
            false
        });
    }

    fn view(&self) -> Value {
        let target = self.target();
        let targets: Vec<_> = self.targets.iter().map(|item| {
            let kind = match item.kind {
                TargetKind::Cep => "CEP",
                TargetKind::Jsx => "JSX",
                TargetKind::Unsupported => "不支持",
            };
            json!({ "id": item.key, "label": format!("{} · {kind}", item.name) })
        }).collect();
        let mut view = json!({
            "targetIndex": self.index.map_or(-1, |index| index as i64),
            "targetKey": target.map(|target| &target.key),
            "targetPath": target.map(display_path),
            "blockedReason": target.map(|target| &target.reason),
            "usesSignedCopy": target.is_some_and(|target| target.signed && target.reason.is_empty()),
            "hasCepSigner": self.signer.is_file(),
            "isScript": target.is_some_and(|target| target.kind == TargetKind::Jsx),
            "canRead": target.is_some_and(|target| target.kind != TargetKind::Unsupported),
            "canRestore": self.can_restore,
            "busy": self.busy(),
            "error": self.error,
            "statusText": self.status,
        });
        view["targets"] = Value::Array(targets);
        view
    }

    fn view_with(&self, key: &str, value: Value) -> Value {
        let mut view = self.view();
        view[key] = value;
        view
    }
}

fn display_path(target: &Target) -> PathBuf {
    if !target.entry.is_empty() && target.kind != TargetKind::Cep {
        target.root.join(&target.entry)
    } else {
        target.root.clone()
    }
}

fn summary(title: String, warnings: &[String]) -> String {
    std::iter::once(title).chain(warnings.iter().take(3).cloned()).collect::<Vec<_>>().join("\n")
}

fn save_words(localizer: &Localizer, report: &Report, supplied: &Translations) -> Result<(), Error> {
    let mut saved = localizer.dictionary()?;
    for term in &report.terms {
        if let Some(translation) = supplied.get(&term.text).filter(|text| !text.trim().is_empty()) {
            saved.insert(term.text.clone(), translation.clone());
        } else {
            saved.remove(&term.text);
        }
    }
    Ok(localizer.save_dictionary(&saved)?)
}

fn locations(root: &Path, profile: &Path) -> Result<Vec<PathBuf>, Error> {
    if let Some(saved) = settings::get(root, "panel_locations") {
        return Ok(serde_json::from_value(saved)?);
    }
    match fs::read(profile.join("locations.json")) {
        Ok(bytes) => Ok(serde_json::from_slice(&bytes)?),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(Vec::new()),
        Err(error) => Err(error.into()),
    }
}

fn extensions_root() -> Result<PathBuf, Error> {
    std::env::var_os("APPDATA").filter(|value| !value.is_empty())
        .map(|path| PathBuf::from(path).join("Adobe/CEP/extensions"))
        .ok_or(Error::Input("未找到当前用户的 CEP 扩展目录"))
}
