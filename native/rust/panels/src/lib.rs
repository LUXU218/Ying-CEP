//! Offline localization for CEP panels and plaintext ScriptUI scripts.

#[path = "../../src/file_names.rs"]
mod file_names;
mod cep;
mod files;
mod signed;
mod text;
#[cfg(windows)]
#[path = "../../src/windows_path.rs"]
mod windows_path;
#[path = "../../src/panel_text.rs"]
mod panel_text;

pub use signed::verified_signer;

use crate::files::{
    Changes, MAX_FILE, Recovery, Status, Transaction, absolute, atomic_write, digest,
    identity_path, inside, lock, read_optional,
};
use crate::text::Text;
use aelocalizer_core::panel_labels;
use indexmap::{IndexMap, IndexSet};
use regex::Regex;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet, VecDeque};
use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::sync::LazyLock;

pub const OVERLAY: &str = ".ae-localizer-ui.js";
pub const COPY_PREFIX: &str = "io.aelocalizer.localized.";
const MAX_TOTAL: usize = 32 * 1024 * 1024;
const MAX_TERMS: usize = 2_000;
use panel_text::MAX_TEXT;

pub use aelocalizer_core::panel_labels::Translations;
pub type Result<T> = std::result::Result<T, Error>;

#[derive(Debug, thiserror::Error)]
pub enum Error {
    #[error("{0}")]
    Invalid(String),
    #[error("文件操作失败：{0}")]
    Io(#[from] io::Error),
    #[error("记录格式无效：{0}")]
    Json(#[from] serde_json::Error),
    #[error("无法原子写入文件：{0}")]
    Persist(#[from] tempfile::PersistError),
}

fn fail<T>(message: impl Into<String>) -> Result<T> {
    Err(Error::Invalid(message.into()))
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum TargetKind {
    Cep,
    Jsx,
    Unsupported,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Target {
    pub kind: TargetKind,
    pub root: PathBuf,
    pub entry: String,
    pub identifier: String,
    pub name: String,
    pub version: String,
    pub reason: String,
    pub signed: bool,
    pub key: String,
}

fn name(path: &Path) -> String {
    path.file_name().unwrap_or_default().to_string_lossy().into_owned()
}

fn canonical(path: &Path) -> Result<PathBuf> {
    let path = fs::canonicalize(path)?;
    #[cfg(windows)]
    if let Some(value) = path.to_str() {
        return Ok(PathBuf::from(windows_path::ordinary_path(value).as_ref()));
    }
    Ok(path)
}

pub fn inspect(path: &Path) -> Result<Target> {
    let path = canonical(&absolute(path)?)?;
    let metadata = fs::metadata(&path)?;
    let basename = name(&path);
    let mut target = Target {
        kind: TargetKind::Unsupported, root: path, entry: String::new(), identifier: String::new(),
        name: basename, version: String::new(), reason: String::new(), signed: false, key: String::new(),
    };
    if metadata.is_dir() {
        if inside(&target.root, cep::MANIFEST)?.try_exists()? {
            let manifest = cep::manifest(&target.root)?;
            let id = manifest.id.to_ascii_lowercase();
            if matches!(id.as_str(), "com.verse.aelocalizer" | "com.verse.aelocalizer.bridge") {
                return fail("不修改工具自身的后台连接扩展");
            }
            target.kind = TargetKind::Cep;
            target.entry = cep::MANIFEST.into();
            target.name = manifest.name.unwrap_or(target.name);
            target.identifier = manifest.id;
            target.version = manifest.version;
            target.signed = inside(&target.root, cep::SIGNATURE)?.try_exists()?;
            if id.starts_with("com.adobe.") {
                target.reason = "Adobe 内置扩展仅支持查看".into();
            } else if id.starts_with(COPY_PREFIX) {
                target.reason = "请在原扩展上更新汉化副本".into();
            }
        } else {
            target.reason = "未找到 CEP manifest；UXP 与原生插件不支持".into();
        }
    } else {
        let stem = target.root.file_stem().unwrap_or_default().to_string_lossy().into_owned();
        target.entry = std::mem::replace(&mut target.name, stem);
        target.identifier = target.entry.clone();
        if !target.root.pop() {
            return fail("缺少脚本目录");
        }
        if metadata.is_file() && cep::extension(&target.entry) == "jsx" {
            target.kind = TargetKind::Jsx;
        } else {
            target.reason = "JSXBIN、混淆脚本、UXP 和原生插件界面不支持".into();
        }
    }
    let kind = match target.kind {
        TargetKind::Cep => "cep",
        TargetKind::Jsx => "jsx",
        TargetKind::Unsupported => "unsupported",
    };
    let root = identity_path(&target.root);
    target.key = digest(format!("{kind}\0{root}\0{}\0{}", target.identifier, target.entry).as_bytes());
    Ok(target)
}

pub fn discover(executables: &[PathBuf], extra: &[PathBuf]) -> (Vec<Target>, Vec<String>) {
    let mut candidates = extra.to_vec();
    let mut warnings = Vec::new();
    for (env, relative) in [
        ("APPDATA", "Adobe/CEP/extensions"),
        ("ProgramFiles", "Common Files/Adobe/CEP/extensions"),
        ("ProgramFiles(x86)", "Common Files/Adobe/CEP/extensions"),
    ] {
        if let Some(path) = std::env::var_os(env) {
            directory_entries(&PathBuf::from(path).join(relative), &mut warnings, Path::is_dir, &mut candidates);
        }
    }
    for directory in executables.iter().filter_map(|exe| exe.parent()) {
        for relative in ["Scripts", "Scripts/ScriptUI Panels"] {
            let script = |path: &Path| path.extension().and_then(|ext| ext.to_str())
                .is_some_and(|ext| ext.eq_ignore_ascii_case("jsx") || ext.eq_ignore_ascii_case("jsxbin"));
            directory_entries(&directory.join(relative), &mut warnings, script, &mut candidates);
        }
    }
    let mut result = BTreeMap::new();
    for path in candidates {
        match inspect(&path) {
            Ok(target) if target.identifier.to_ascii_lowercase().starts_with(COPY_PREFIX) => {}
            Ok(target) => {
                result.insert(target.key.clone(), target);
            }
            Err(error) => warnings.push(format!("{}：{error}", path.display())),
        }
    }
    let mut result: Vec<_> = result.into_values().collect();
    result.sort_by_cached_key(|target| {
        (target.kind, target.name.to_lowercase(), target.root.clone())
    });
    warnings.sort();
    warnings.dedup();
    (result, warnings)
}

fn directory_entries(
    folder: &Path,
    warnings: &mut Vec<String>,
    filter: impl Fn(&Path) -> bool,
    paths: &mut Vec<PathBuf>,
) {
    match absolute(folder).and_then(|path| fs::read_dir(path).map_err(Error::from)) {
        Ok(entries) => {
            for entry in entries {
                match entry.map(|entry| entry.path()) {
                    Ok(path) if filter(&path) => paths.push(path),
                    Ok(_) => {}
                    Err(error) => warnings.push(format!("{}：{error}", folder.display())),
                }
            }
        }
        Err(Error::Io(error)) if error.kind() == io::ErrorKind::NotFound => {}
        Err(error) => warnings.push(format!("{}：{error}", folder.display())),
    }
}

static NOT_LABEL: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)^(?:https?://|[\w.-]+\.(?:js|png|json|css)$)").unwrap());

pub fn validate_text(source: &str, value: &str) -> Result<()> {
    panel_text::validate_panel_label(source, value).map_err(|reason| Error::Invalid(reason.into()))
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct Term {
    pub text: String,
    pub kind: String,
    pub sources: Vec<String>,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Diagnostics {
    pub scanned_files: usize,
    pub scanned_bytes: usize,
    pub skipped_files: Vec<SkippedFile>,
    pub truncated: bool,
    pub coverage: &'static str,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct SkippedFile {
    pub file: String,
    pub reason: String,
}

#[derive(Clone, Debug, Serialize)]
pub struct Report {
    pub target: String,
    pub terms: Vec<Term>,
    pub warnings: Vec<String>,
    pub diagnostics: Diagnostics,
    #[serde(skip)]
    hashes: BTreeMap<String, Option<String>>,
    #[serde(skip)]
    pages: Vec<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Preview {
    pub files: Vec<String>,
    pub term_count: usize,
}

pub struct Localizer {
    target: Target,
    home: PathBuf,
    binding_entry: String,
}

impl Localizer {
    pub fn new(target: Target, profile: impl Into<PathBuf>) -> Result<Self> {
        let selected = target_path(&target)?;
        let target = inspect(&selected)?;
        let (home, binding_entry) = files::compatible_home(&absolute(&profile.into())?, &target)?;
        Ok(Self { target, home, binding_entry })
    }

    pub fn target(&self) -> &Target {
        &self.target
    }

    fn check_identity(&self) -> Result<Target> {
        let latest = inspect(&target_path(&self.target)?)?;
        if self.target.key != latest.key {
            return fail("目标身份已变化，请重新选择");
        }
        Ok(latest)
    }

    fn recovery(&self) -> Recovery<'_> {
        Recovery {
            target: &self.target,
            directory: self.home.join("recovery"),
            binding_entry: &self.binding_entry,
        }
    }

    pub fn dictionary(&self) -> Result<Translations> {
        let path = inside(&self.home, "dictionary.json")?;
        read_optional(&path, MAX_TOTAL)?.map_or(Ok(Translations::new()), |raw| {
            Ok(serde_json::from_slice(&raw)?)
        })
    }

    pub fn save_dictionary(&self, translations: &Translations) -> Result<()> {
        let _lock = lock(&self.home)?;
        self.dictionary()?;
        for (source, translation) in translations {
            validate_text(source, translation)?;
        }
        let raw = serde_json::to_vec_pretty(translations)?;
        if raw.len() > MAX_TOTAL {
            return fail("面板词典超过文件大小上限");
        }
        atomic_write(&inside(&self.home, "dictionary.json")?, &raw, true)
    }

    pub fn scan(&self) -> Result<Report> {
        let target = self.check_identity()?;
        if target.kind == TargetKind::Unsupported {
            return fail(target.reason);
        }
        let recovery = self.recovery();
        let state = recovery.state()?;
        let mut scan = Scan {
            recovery,
            state,
            terms: IndexMap::new(),
            hashes: BTreeMap::new(),
            pages: Vec::new(),
            warnings: BTreeSet::new(),
            diagnostics: Diagnostics { coverage: "统计静态可确认词条", ..Default::default() },
        };
        match target.kind {
            TargetKind::Jsx => {
                let text = scan.read(&target.entry, false)?.unwrap();
                let (terms, warnings) = panel_labels::script_ui_terms(&text.value)
                    .map_err(|error| Error::Invalid(format!("{}：{error}", target.entry)))?;
                for (label, kind, line) in terms {
                    scan.term(label, kind, &target.entry, Some(line));
                }
                scan.warnings.extend(warnings);
            }
            TargetKind::Cep => scan.cep()?,
            TargetKind::Unsupported => unreachable!(),
        }
        if scan.diagnostics.truncated {
            scan.warnings.insert("达到 2000 词条上限，本次只返回已列出的词条".into());
        }
        scan.diagnostics.scanned_files = scan.hashes.len();
        if target.kind == TargetKind::Cep {
            scan.hashes.insert(OVERLAY.into(), scan.recovery.current(OVERLAY)?);
            scan.hashes.insert(cep::SIGNATURE.into(), scan.recovery.current(cep::SIGNATURE)?);
        }
        Ok(Report {
            target: target.key,
            terms: scan.terms.into_iter()
                .map(|(text, (kind, sources))| Term {
                    text,
                    kind: kind.into(),
                    sources: sources.into_iter().collect(),
                })
                .collect(),
            warnings: scan.warnings.into_iter().collect(),
            diagnostics: scan.diagnostics,
            hashes: scan.hashes,
            pages: scan.pages,
        })
    }

    pub fn preview(&self, report: &Report, translations: &Translations) -> Result<Preview> {
        let (count, changes) = self.prepare(report, translations)?;
        Ok(Preview { files: changes.into_keys().collect(), term_count: count })
    }

    fn check_report(&self, report: &Report) -> Result<()> {
        let target = self.check_identity()?;
        if target.signed != self.target.signed {
            return fail("扩展签名状态已变化，请重新选择");
        }
        if !target.reason.is_empty() {
            return fail(target.reason);
        }
        let recovery = self.recovery();
        for (relative, expected) in &report.hashes {
            if recovery.current(relative)? != *expected {
                return fail(format!("读取后文件已变化，请重新读取界面文字：{relative}"));
            }
        }
        Ok(())
    }

    fn prepare(&self, report: &Report, translations: &Translations) -> Result<(usize, Changes)> {
        let target = &self.target;
        if report.target != target.key {
            return fail("读取结果属于其他安装副本");
        }
        let recovery = self.recovery();
        let state = recovery.state()?;
        let mut words = Translations::new();
        for term in &report.terms {
            if let Some(value) = translations.get(&term.text)
                .filter(|value| !value.trim().is_empty() && *value != &term.text) {
                validate_text(&term.text, value)?;
                words.insert(term.text.clone(), value.clone());
            }
        }
        if words.is_empty() {
            return fail("没有可应用的译文");
        }
        let mut changes = Changes::new();
        if target.kind == TargetKind::Jsx {
            let source = baseline(&recovery, &target.entry, state.as_ref())?;
            let changed = panel_labels::translate_script_ui(&source.value, &words)
                .map_err(|error| Error::Invalid(error.to_string()))?;
            changes.insert(target.entry.clone(), source.encode(&changed)?);
        } else if target.kind == TargetKind::Cep {
            if report.pages.is_empty() {
                return fail("未找到可修改的本地 HTML 页面");
            }
            if report.hashes.get(OVERLAY).is_some_and(Option::is_some)
                && state.as_ref().and_then(|s| s.applied_hash(OVERLAY)).is_none() {
                return fail("覆盖层文件名已被占用，未覆盖");
            }
            for relative in &report.pages {
                let source = baseline(&recovery, relative, state.as_ref())?;
                changes.insert(relative.clone(), cep::patch_page(&source, relative)?);
            }
            changes.insert(OVERLAY.into(), cep::overlay(&target.key, &words)?);
        } else {
            return fail("该目标不支持面板汉化");
        }
        if changes.values().any(|bytes| bytes.len() > MAX_FILE * 2)
            || changes.values().map(Vec::len).sum::<usize>() > MAX_TOTAL + MAX_FILE {
            return fail("汉化结果超过文件大小上限");
        }
        self.check_report(report)?;
        Ok((words.len(), changes))
    }

    pub fn apply(&self, report: &Report, translations: &Translations) -> Result<usize> {
        let _lock = lock(&self.home)?;
        if self.target.signed {
            return fail("带签名扩展需要 Adobe 官方 ZXPSignCmd 安装独立汉化副本");
        }
        let (_, changes) = self.prepare(report, translations)?;
        self.recovery().apply(&changes, &report.hashes)
    }

    pub fn export_jsx(
        &self,
        report: &Report,
        translations: &Translations,
        destination: &Path,
    ) -> Result<Target> {
        if self.target.kind != TargetKind::Jsx
            || destination.extension().and_then(|value| value.to_str())
                .is_none_or(|extension| !extension.eq_ignore_ascii_case("jsx")) {
            return fail("仅明文 JSX 支持导出，副本须使用 .jsx 扩展名");
        }
        let destination = absolute(destination)?;
        let (_, changes) = self.prepare(report, translations)?;
        if destination.try_exists()? {
            return fail("明文副本已存在，不覆盖现有文件");
        }
        atomic_write(&destination, &changes[&self.target.entry], false)?;
        inspect(&destination)
    }

    pub fn can_restore(&self) -> Result<bool> {
        let target = self.check_identity()?;
        if target.kind == TargetKind::Unsupported || !target.reason.is_empty() || target.signed {
            return Ok(false);
        }
        Ok(self.recovery().state()?.is_some_and(|state| state.status != Status::Restored))
    }

    pub fn restore(&self) -> Result<usize> {
        let _lock = lock(&self.home)?;
        let target = self.check_identity()?;
        if target.kind == TargetKind::Unsupported || !target.reason.is_empty() || target.signed {
            return fail("该原文件不支持直接恢复");
        }
        self.recovery().restore()
    }
}

fn target_path(target: &Target) -> Result<PathBuf> {
    if target.kind == TargetKind::Cep || target.entry.is_empty() {
        absolute(&target.root)
    } else {
        inside(&absolute(&target.root)?, &target.entry)
    }
}

fn baseline(recovery: &Recovery<'_>, relative: &str, state: Option<&Transaction>) -> Result<Text> {
    let raw = recovery.baseline(relative, state)?
        .ok_or_else(|| Error::Invalid(format!("目标文件不存在：{relative}")))?;
    if raw.len() > MAX_FILE {
        return fail(format!("文件超过 8 MB 扫描上限：{relative}"));
    }
    Text::decode(&raw).map_err(|error| Error::Invalid(format!("{relative}：{error}")))
}

struct Scan<'a> {
    recovery: Recovery<'a>,
    state: Option<Transaction>,
    // 词条和来源都保留首次出现顺序，重复标签去重无需逐行回查。
    terms: IndexMap<String, (&'static str, IndexSet<String>)>,
    hashes: BTreeMap<String, Option<String>>,
    pages: Vec<String>,
    warnings: BTreeSet<String>,
    diagnostics: Diagnostics,
}

impl Scan<'_> {
    fn read(&mut self, relative: &str, optional: bool) -> Result<Option<Text>> {
        if optional {
            let path = inside(&self.recovery.target.root, relative)?;
            match fs::metadata(path) {
                Ok(meta) if meta.len() <= MAX_FILE as u64
                    && self.diagnostics.scanned_bytes as u64 + meta.len() <= MAX_TOTAL as u64 => {}
                Ok(_) => {
                    self.skip(relative, "超过扫描大小上限");
                    return Ok(None);
                }
                Err(error) if error.kind() == io::ErrorKind::NotFound => {
                    self.skip(relative, "找不到引用文件");
                    return Ok(None);
                }
                Err(error) => return Err(error.into()),
            }
        }
        let raw = self.recovery.baseline(relative, self.state.as_ref())?
            .ok_or_else(|| Error::Invalid(format!("目标文件不存在：{relative}")))?;
        if raw.len() > MAX_FILE || self.diagnostics.scanned_bytes + raw.len() > MAX_TOTAL {
            if optional {
                self.skip(relative, "超过扫描大小上限");
                return Ok(None);
            }
            return fail(format!("扫描超过 8 MB 单文件或 32 MB 总量上限：{relative}"));
        }
        // 已汉化时 raw 是备份，当前文件应匹配事务记录。其余文件直接校验刚才读到的内容。
        let expected = self.state.as_ref().and_then(|state| state.applied_hash(relative))
            .map_or_else(|| digest(&raw), str::to_owned);
        self.diagnostics.scanned_bytes += raw.len();
        self.hashes.insert(relative.into(), Some(expected));
        match Text::decode(&raw) {
            Ok(text) => Ok(Some(text)),
            Err(_) if optional => {
                self.skip(relative, "无法识别文件编码");
                Ok(None)
            }
            Err(error) => fail(format!("{relative}：{error}")),
        }
    }

    fn skip(&mut self, relative: &str, reason: &str) {
        self.warnings.insert(format!("{relative}：{reason}"));
        self.diagnostics.skipped_files.push(SkippedFile {
            file: relative.into(),
            reason: reason.into(),
        });
    }

    fn term(&mut self, text: String, kind: &'static str, relative: &str, line: Option<usize>) {
        if text.chars().count() > MAX_TEXT
            || !text.bytes().any(|byte| byte.is_ascii_alphabetic())
            || text.contains('\0')
            || NOT_LABEL.is_match(&text) {
            return;
        }
        if self.terms.len() == MAX_TERMS && !self.terms.contains_key(&text) {
            self.diagnostics.truncated = true;
            return;
        }
        let (_, sources) = self.terms.entry(text).or_insert_with(|| (kind, IndexSet::new()));
        sources.insert(line.map_or_else(|| relative.into(), |line| format!("{relative}:{line}")));
    }

    fn cep(&mut self) -> Result<()> {
        let text = self.read(cep::MANIFEST, false)?.unwrap();
        if cep::manifest_has_policy(&text.value) {
            return fail("扩展声明了 CSP，未自动修改");
        }
        let manifest = cep::Manifest::parse(&text.value)?;
        let root = &self.recovery.target.root;
        let mut queue: VecDeque<_> = cep::roots(&manifest, root)?.into_iter().collect();
        let mut visited = BTreeSet::new();
        let mut scripts = BTreeSet::new();
        while let Some(relative) = queue.pop_front() {
            if !visited.insert(identity_path(&root.join(&relative))) {
                continue;
            }
            if visited.len() > 200 {
                return fail("页面引用过多，已停止");
            }
            if !cep::is_page(&relative) {
                self.skip(&relative, "未覆盖页面类型");
                continue;
            }
            let page = self.read(&relative, false)?.unwrap();
            let page = cep::Page::parse(&page.value, true)
                .map_err(|error| Error::Invalid(format!("{relative}：{error}")))?;
            self.pages.push(relative.clone());
            for (text, kind) in page.terms {
                self.term(text, kind, &relative, None);
            }
            for (tag, link) in page.links {
                let link = match cep::local_link(root, &relative, &link) {
                    Ok(Some(path)) => path,
                    Ok(None) => continue,
                    Err(error) => {
                        self.warnings.insert(error.to_string());
                        continue;
                    }
                };
                if cep::is_page(&link) {
                    queue.push_back(link);
                } else if tag == "script"
                    && cep::allowed_script(&link)
                    && scripts.insert(identity_path(&root.join(&link)))
                    && let Some(script) = self.read(&link, true)? {
                    for (text, kind, line) in panel_labels::cep_literal_labels(&script.value) {
                        self.term(text, kind, &link, Some(line));
                    }
                }
            }
        }
        self.warnings.insert("Canvas、自绘、跨域页面及无法静态确认的动态文案可能未覆盖".into());
        Ok(())
    }
}
