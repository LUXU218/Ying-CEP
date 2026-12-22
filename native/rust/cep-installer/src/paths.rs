use crate::catalog::{InstallerCatalog, PackageTarget};
use crate::validator::paths_overlap;
use chrono::Utc;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};
use std::env;
use std::fs;
use std::io::{ErrorKind, Write};
use std::path::{Path, PathBuf};
use tempfile::NamedTempFile;

pub const INSTALL_PATHS_SCHEMA_VERSION: u32 = 1;
pub const PRODUCT_DIR: &str = "AeLocalizer-CEP";
pub const CONFIG_FILE_NAME: &str = "install-paths.json";
pub const SETUP_EXE_NAME: &str = "AeLocalizerSetup.exe";

// 依靠系统持有的独占句柄互斥。进程退出时自动解锁，遗留的空文件不影响下次启动。
pub(crate) fn lock_installer(config: &Path) -> Result<fs::File, String> {
    let dir = config.parent().ok_or("路径配置缺少父目录")?;
    check_directory_chain(dir)?;
    fs::create_dir_all(dir).map_err(|e| format!("无法创建安装配置目录 {}：{e}", dir.display()))?;
    let path = win_long_path(dir.join(".aelocalizer-installer.lock"));
    if metadata(&path)?.is_some_and(|m| !m.is_file() || is_link(&m)) {
        return Err(format!("安装事务锁必须是普通文件：{}", path.display()));
    }
    let mut options = fs::OpenOptions::new();
    options.read(true).write(true).create(true).truncate(false);
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        options.share_mode(0);
    }
    let busy = "另一安装器实例正在操作，请等待其完成后重试。";
    let file = options.open(&path).map_err(|e| {
        #[cfg(windows)]
        if e.raw_os_error() == Some(windows_sys::Win32::Foundation::ERROR_SHARING_VIOLATION as i32) {
            return busy.to_owned();
        }
        format!("无法锁定安装事务 {}：{e}", path.display())
    })?;
    #[cfg(not(windows))]
    file.try_lock().map_err(|e| match e {
        std::fs::TryLockError::WouldBlock => busy.to_owned(),
        std::fs::TryLockError::Error(e) => format!("无法锁定安装事务 {}：{e}", path.display()),
    })?;
    Ok(file)
}

/// 与 cep/local/install-paths.cjs 共用的路径配置。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct InstallPathsConfig {
    pub schema_version: u32,
    pub data_root: String,
    pub models_root: String,
    pub media_models_root: String,
    pub workspace_root: String,
    pub media_cache_root: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub installer_executable: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub updated_at: Option<String>,
}

impl InstallPathsConfig {
    pub fn current(config_file: &Path, cep_dir: &Path, proposed: &Path) -> Result<Self, String> {
        if let Some(config) = load_install_paths(config_file)? { return Ok(config); }
        if !cep_dir.join("CSXS/manifest.xml").is_file() {
            return Ok(Self::from_data_root(proposed, None));
        }
        // 早期整包没有 install-paths.json。与 CEP 首次启动时的四个默认目录一致。
        let root = config_file.parent().ok_or("无法定位用户数据目录。")?;
        let mut config = Self::from_data_root(root, None);
        config.media_cache_root = root.join("media").display().to_string();
        config.media_models_root = cep_dir.join("runtime").join("media").display().to_string();
        config.models_root = cep_dir.join("runtime").join("models").display().to_string();
        config.updated_at = None;
        Ok(config)
    }

    pub fn from_data_root(data_root: &Path, installer_executable: Option<&Path>) -> Self {
        let child = |name: &str| data_root.join(name).display().to_string();
        Self {
            schema_version: INSTALL_PATHS_SCHEMA_VERSION,
            data_root: data_root.display().to_string(),
            models_root: child("models"), media_models_root: child("media-models"),
            workspace_root: child("workspace"), media_cache_root: child("cache"),
            installer_executable: installer_executable.map(|p| p.display().to_string()),
            updated_at: Some(Utc::now().to_rfc3339()),
        }
    }

    pub fn roots(&self) -> [&Path; 5] {
        [&self.data_root, &self.models_root, &self.media_models_root,
            &self.workspace_root, &self.media_cache_root].map(Path::new)
    }

    pub fn data_root_path(&self) -> PathBuf { PathBuf::from(&self.data_root) }
    pub fn models_root_path(&self) -> PathBuf { PathBuf::from(&self.models_root) }
    pub fn media_models_root_path(&self) -> PathBuf { PathBuf::from(&self.media_models_root) }
    pub fn workspace_root_path(&self) -> PathBuf { PathBuf::from(&self.workspace_root) }
    pub fn media_cache_root_path(&self) -> PathBuf { PathBuf::from(&self.media_cache_root) }

    pub fn model_dirs(&self) -> [(PathBuf, &'static str); 2] {
        [(self.models_root_path(), "models"), (self.media_models_root_path(), "media-models")]
    }

    pub fn personal_dirs(&self) -> [(PathBuf, &'static str); 2] {
        [(self.workspace_root_path(), "workspace"), (self.media_cache_root_path(), "cache")]
    }

    pub fn content_dirs(&self) -> impl Iterator<Item = (PathBuf, &'static str)> {
        self.model_dirs().into_iter().chain(self.personal_dirs())
    }

    // 分包记录只覆盖数据盘内的默认目录，独立模型路径需要先迁移。
    pub fn managed_model_root(&self) -> Result<&Path, String> {
        let root = Path::new(&self.data_root);
        if self.model_dirs().iter().any(|(dir, name)| *dir != root.join(name)) {
            return Err("模型路径独立于安装目录，请先使用「迁移」归集模型后再增删功能包。".into());
        }
        Ok(root)
    }

    pub fn can_clean_migrated_sources(&self, models_only: bool, cep: &Path) -> bool {
        let root = self.data_root_path();
        if self.managed_model_root().is_err() || paths_overlap(&root, cep) { return false; }
        self.personal_dirs().iter().all(|(path, name)| {
            *path == root.join(name) || (models_only && self.package_dirs().iter()
                .all(|(dir, _)| !paths_overlap(path, dir)))
        })
    }

    pub fn target_dir(&self, target: PackageTarget, cep_dir: &Path) -> PathBuf {
        match target {
            PackageTarget::CepExtension => cep_dir.to_path_buf(),
            PackageTarget::ModelsRoot => self.models_root_path(),
            PackageTarget::MediaModelsRoot => self.media_models_root_path(),
        }
    }

    pub fn downloads_dir(&self) -> PathBuf { self.data_root_path().join(".downloads") }

    pub fn installed_registry_dir(&self) -> PathBuf { self.data_root_path().join(".installed") }

    pub fn package_dirs(&self) -> [(PathBuf, &'static str); 4] {
        let [models, media] = self.model_dirs();
        [models, media, (self.downloads_dir(), ".downloads"), (self.installed_registry_dir(), ".installed")]
    }

    pub fn initialize_data_dirs(&self) -> Result<(), String> {
        let root = self.data_root_path();
        // 同名目录可以已有用户文件。只创建缺失的目录，模型归属由发布成功的分包清单确定。
        for (dir, name) in self.package_dirs().into_iter().chain(self.personal_dirs()) {
            if dir == root.join(name) && !plain_directory(&dir)? {
                fs::create_dir_all(&dir).map_err(|e| format!("无法初始化目录 {}：{e}", dir.display()))?;
            }
        }
        Ok(())
    }
}

pub(crate) fn path_key(path: &Path) -> PathBuf {
    if cfg!(windows) { native_path(path).to_string_lossy().to_lowercase().into() } else { path.to_owned() }
}

pub(crate) fn file_key(name: &str) -> String {
    let path = name.replace('\\', "/");
    if cfg!(windows) { path.to_lowercase() } else { path }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct InstalledFile {
    pub sha256: String,
    pub preexisting: bool,
}

/// 保留旧版的 files 列表供面板读取。缺少逐文件摘要的旧记录不能单独授权删除文件。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InstalledPackageRecord {
    pub schema_version: u32,
    pub id: String,
    pub version: String,
    pub target: PackageTarget,
    pub sha256: String,
    pub installed_bytes: u64,
    pub installed_at: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cep_manifest_sha256: Option<String>,
    /// 相对于目标根目录的精确文件相对路径列表
    pub files: Vec<String>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub file_info: BTreeMap<String, InstalledFile>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cep_directory: Option<PathBuf>,
}

pub fn hex_id(value: &str, len: usize) -> bool {
    value.len() == len && value.bytes().all(|b| b.is_ascii_hexdigit())
}

/// 清单文件必须位于所声明的组件目录内，不能使用驱动器名或上级目录。
pub fn package_path(name: &str) -> bool {
    !name.is_empty()
        && name.split(['/', '\\'])
            .all(|part| !part.is_empty() && !part.contains(':') && !part.ends_with(['.', ' ']))
}

// Windows 目录联接也可能指向其他盘，不能按普通子目录递归清理。
#[cfg(windows)]
pub fn is_link(meta: &fs::Metadata) -> bool {
    use std::os::windows::fs::MetadataExt;
    use windows_sys::Win32::Storage::FileSystem::FILE_ATTRIBUTE_REPARSE_POINT;
    meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0
}

#[cfg(not(windows))]
pub fn is_link(meta: &fs::Metadata) -> bool { meta.is_symlink() }

// DirEntry 在 Windows 上已包含元数据，扫描大模型时不必逐项重新查询。
pub fn entries(dir: &Path) -> Result<impl Iterator<Item = Result<(fs::DirEntry, fs::Metadata), String>> + '_, String> {
    let items = fs::read_dir(dir).map_err(|e| format!("无法读取目录 {}：{e}", dir.display()))?;
    Ok(items.map(|item| {
        let entry = item.map_err(|e| format!("无法枚举目录 {}：{e}", dir.display()))?;
        let meta = entry.metadata().map_err(|e| format!("无法检查 {}：{e}", entry.path().display()))?;
        Ok((entry, meta))
    }))
}

pub fn metadata(path: &Path) -> Result<Option<fs::Metadata>, String> {
    match fs::symlink_metadata(path) {
        Ok(meta) => Ok(Some(meta)),
        Err(e) if e.kind() == ErrorKind::NotFound => Ok(None),
        Err(e) => Err(format!("无法检查 {}：{e}", path.display())),
    }
}

pub fn plain_directory(path: &Path) -> Result<bool, String> {
    match metadata(path)? {
        Some(m) if is_link(&m) || !m.is_dir() => Err(format!("需要普通目录，不能使用链接或文件：{}", path.display())),
        meta => Ok(meta.is_some()),
    }
}

pub fn nonempty_directory(path: &Path) -> Result<bool, String> {
    if !plain_directory(path)? { return Ok(false); }
    fs::read_dir(path).and_then(|mut entries| entries.next().transpose())
        .map(|first| first.is_some()).map_err(|e| format!("无法读取目录 {}：{e}", path.display()))
}

pub fn absolute_path(path: &Path) -> bool {
    path.is_absolute() && !path.components().any(|p| p == std::path::Component::ParentDir)
}

// 一次遍历确认没有联接，并返回最近的现有目录供写入探测使用。
pub fn check_directory_chain(path: &Path) -> Result<Option<&Path>, String> {
    if !absolute_path(path) { return Err(format!("需要不含上级目录的完整路径：{}", path.display())); }
    let mut existing = None;
    for ancestor in path.ancestors() {
        if plain_directory(ancestor)? && existing.is_none() { existing = Some(ancestor); }
    }
    Ok(existing)
}

fn appdata(variable: &str, kind: &str) -> PathBuf {
    if let Some(path) = env::var_os(variable) { return path.into(); }
    let profile = env::var_os("USERPROFILE").unwrap_or_else(|| {
        eprintln!("无法定位 {variable} 和 USERPROFILE，使用公共用户目录");
        r"C:\Users\Public".into()
    });
    PathBuf::from(profile).join("AppData").join(kind)
}

pub fn default_local_appdata() -> PathBuf { appdata("LOCALAPPDATA", "Local") }
pub fn default_roaming_appdata() -> PathBuf { appdata("APPDATA", "Roaming") }

pub fn default_config_file() -> PathBuf {
    env::var_os("AELOC_CEP_INSTALL_PATHS_FILE").map(PathBuf::from).filter(|p| p.is_absolute())
        .unwrap_or_else(|| default_local_appdata().join(PRODUCT_DIR).join(CONFIG_FILE_NAME))
}

pub fn default_cep_extension_dir() -> PathBuf {
    default_roaming_appdata().join("Adobe").join("CEP").join("extensions").join(PRODUCT_DIR)
}

pub fn load_install_paths(config_file: &Path) -> Result<Option<InstallPathsConfig>, String> {
    if !config_file.try_exists().map_err(|e| format!("无法访问路径配置 {}：{e}", config_file.display()))? {
        return Ok(None);
    }
    let config: InstallPathsConfig = read_json(config_file).map_err(|e| format!("路径配置无效：{e}"))?;
    if config.schema_version != INSTALL_PATHS_SCHEMA_VERSION {
        return Err(format!("不支持路径配置版本 {}。", config.schema_version));
    }
    for path in config.roots() {
        if !absolute_path(path) || path.parent().is_none() {
            return Err(format!("路径配置包含无效目录：{}", path.display()));
        }
    }
    Ok(Some(config))
}

pub fn read_install_paths(config_file: &Path) -> Option<InstallPathsConfig> {
    load_install_paths(config_file).unwrap_or_else(|err| {
        eprintln!("{err}");
        None
    })
}

pub fn read_json<T: serde::de::DeserializeOwned>(path: &Path) -> Result<T, String> {
    let bytes = fs::read(path).map_err(|e| format!("无法读取 {}：{e}", path.display()))?;
    serde_json::from_slice(bytes.strip_prefix(b"\xef\xbb\xbf").unwrap_or(&bytes))
        .map_err(|e| format!("无法解析 {}：{e}", path.display()))
}

/// 在目标目录写完并同步临时文件。替换失败时旧配置必须仍可读取。
pub fn write_json_atomically<T: Serialize>(path: &Path, value: &T) -> Result<(), String> {
    let body = serde_json::to_vec_pretty(value).map_err(|e| format!("序列化配置失败：{e}"))?;
    write_atomically(path, &body)
}

pub(crate) fn write_atomically(path: &Path, body: &[u8]) -> Result<(), String> {
    let parent = path.parent().ok_or_else(|| format!("配置路径无效：{}", path.display()))?;
    fs::create_dir_all(parent).map_err(|e| format!("无法创建配置目录 {}：{e}", parent.display()))?;
    let mut tmp = NamedTempFile::new_in(parent)
        .map_err(|e| format!("无法在 {} 创建临时配置：{e}", parent.display()))?;
    tmp.write_all(body).and_then(|_| tmp.as_file().sync_all())
        .map_err(|e| format!("无法写入配置 {}：{e}", path.display()))?;
    tmp.persist(path).map_err(|e| format!("无法替换配置 {}：{}", path.display(), e.error))?;
    Ok(())
}

pub fn write_install_paths(config_file: &Path, config: &InstallPathsConfig) -> Result<(), String> {
    write_json_atomically(config_file, config)
}

pub fn read_installed_records(data_root: &Path) -> Result<Vec<InstalledPackageRecord>, String> {
    scan_records(data_root, None)
}

pub fn scan_records(data_root: &Path, mut notes: Option<&mut Vec<String>>) -> Result<Vec<InstalledPackageRecord>, String> {
    let dir = data_root.join(".installed");
    if !plain_directory(&dir)? { return Ok(Vec::new()); }
    let mut records = Vec::new();
    for item in entries(&dir)? {
        let (entry, meta) = item?;
        let p = entry.path();
        if p.extension().and_then(|e| e.to_str()) != Some("json") { continue; }
        let parsed = if is_link(&meta) || !meta.is_file() {
            Err(format!("安装记录必须是普通文件：{}", p.display()))
        } else {
            let bytes = fs::read(&p).map_err(|e| format!("无法读取安装记录 {}：{e}", p.display()))?;
            serde_json::from_slice(&bytes).map_err(|e| format!("无法解析安装记录 {}：{e}", p.display()))
        };
        // 完整卸载保留无关坏记录，核心记录和越界路径必须先报错。
        let core = p.file_name().is_some_and(|n| n.eq_ignore_ascii_case("core-cep.json"));
        let rec: InstalledPackageRecord = match (parsed, &mut notes) {
            (Ok(rec), _) => rec,
            (Err(err), Some(log)) if !core => {
                log.push(format!("已保留，{err}"));
                continue;
            }
            (Err(err), _) => return Err(err),
        };
        if rec.schema_version != 1
            || p.file_stem().and_then(|n| n.to_str()) != Some(&rec.id)
            || (rec.id == "core-cep") != (rec.target == PackageTarget::CepExtension)
            || rec.files.iter().any(|f| !package_path(f))
        {
            return Err(format!("安装记录版本、标识或文件路径无效：{}", p.display()));
        }
        records.push(rec);
    }
    records.sort_by(|a, b| a.id.cmp(&b.id));
    Ok(records)
}

const BUNDLE: &str = "com.aelocalizer.cep";

#[derive(PartialEq)]
pub(crate) enum CepState {
    Empty,
    Intact,
    Repair,
}

fn manifest_matches(content: &[u8], cep_dir: &Path) -> Result<bool, String> {
    let foreign = || format!("{} 属于其他 CEP 扩展。", cep_dir.display());
    let text = String::from_utf8_lossy(content);
    match roxmltree::Document::parse(&text) {
        Ok(doc) => {
            let root = doc.root_element();
            let id = root.attribute("ExtensionBundleId");
            if doc.descendants().filter_map(|node| node.attribute("ExtensionBundleId"))
                .any(|id| !id.is_empty() && id != BUNDLE)
            {
                return Err(foreign());
            }
            Ok(root.tag_name().name() == "ExtensionManifest" && id == Some(BUNDLE)
                && std::str::from_utf8(content).is_ok())
        }
        Err(_) => {
            // 清单尾部损坏时仍可能读到第三方标识，不能把解析失败当成覆盖许可。
            for rest in text.split("ExtensionBundleId").skip(1) {
                let Some(attr) = rest.trim_start().strip_prefix('=') else { continue };
                let attr = attr.trim_start();
                let Some(quote @ ('"' | '\'')) = attr.chars().next() else { return Err(foreign()) };
                let id = attr[1..].split(quote).next().ok_or_else(foreign)?;
                if !id.is_empty() && id != BUNDLE { return Err(foreign()); }
            }
            Ok(false)
        }
    }
}

pub(crate) fn cep_state(cep_dir: &Path, records: &[InstalledPackageRecord]) -> Result<CepState, String> {
    check_directory_chain(&cep_dir.join("CSXS"))?;
    if !nonempty_directory(cep_dir)? { return Ok(CepState::Empty); }
    let path = win_long_path(cep_dir.join("CSXS/manifest.xml"));
    let core = records.iter().find(|r| r.id == "core-cep");
    let expected = core.and_then(|r| r.cep_manifest_sha256.as_deref());
    if let Some(meta) = metadata(&path)? {
        if !meta.is_file() || is_link(&meta) {
            return Err(format!("CEP 扩展清单必须是普通文件：{}", path.display()));
        }
        let content = fs::read(&path).map_err(|e| format!("无法读取扩展清单 {}：{e}", path.display()))?;
        use sha2::{Digest, Sha256};
        if manifest_matches(&content, cep_dir)?
            && expected.is_none_or(|hash| hash.eq_ignore_ascii_case(&hex::encode(Sha256::digest(&content))))
        {
            return Ok(CepState::Intact);
        }
    }
    // 旧版没有登记安装目录，除清单摘要外还需能在目标找到原清单目录或登记过的文件。
    if let Some(record) = core
        && record.target == PackageTarget::CepExtension
        && crate::downloader::valid_sha256(&record.sha256)
        && expected.is_some_and(crate::downloader::valid_sha256)
        && record.files.iter().any(|file| file_key(file) == file_key("CSXS/manifest.xml"))
    {
        if let Some(path) = &record.cep_directory {
            if path_key(path) == path_key(cep_dir) { return Ok(CepState::Repair); }
        } else {
            if plain_directory(&cep_dir.join("CSXS"))? { return Ok(CepState::Repair); }
            for rel in &record.files {
                let file = win_long_path(cep_dir.join(rel));
                if metadata(&file)?.is_some_and(|m| m.is_file() && !is_link(&m)) { return Ok(CepState::Repair); }
            }
        }
    }
    Err(format!("无法确认 {} 是 AeLocalizer 扩展。", cep_dir.display()))
}

// 暂存包和卸载操作都必须看到合法且归属明确的清单。只有修复安装允许使用损坏状态。
pub fn verify_cep_owner(cep_dir: &Path, records: &[InstalledPackageRecord]) -> Result<(), String> {
    if cep_state(cep_dir, records)? != CepState::Intact {
        return Err(format!("CEP 扩展清单缺失、损坏或与安装记录不符，已保留 {}。", cep_dir.display()));
    }
    Ok(())
}

pub fn check_cep_destination(cep_dir: &Path, records: &[InstalledPackageRecord]) -> Result<bool, String> {
    Ok(cep_state(cep_dir, records)? != CepState::Empty)
}

fn installed_ids(records: &[InstalledPackageRecord], core_present: bool) -> BTreeSet<String> {
    let mut ids: BTreeSet<_> = records.iter().filter(|r| r.id != "core-cep").map(|r| r.id.clone()).collect();
    if core_present { ids.insert("core-cep".into()); }
    ids
}

pub fn installed_package_ids(data_root: &Path, cep_dir: &Path) -> BTreeSet<String> {
    let records = read_installed_records(data_root).unwrap_or_else(|err| {
        eprintln!("{err}");
        Vec::new()
    });
    let core = check_cep_destination(cep_dir, &records).unwrap_or_else(|err| {
        eprintln!("{err}");
        false
    });
    installed_ids(&records, core)
}

pub struct PackageStatus {
    pub installed: BTreeSet<String>,
    pub current: Result<BTreeSet<String>, String>,
}

pub struct Inventory {
    pub records: Vec<InstalledPackageRecord>,
    pub current: BTreeSet<String>,
    core: bool,
}

impl Inventory {
    pub fn contains(&self, id: &str) -> bool { self.current.contains(id) }
}

// 界面仅保留摘要。安装线程在同一次读取的记录上继续核对文件。
pub fn package_status(data: &Path, cep: &Path, catalog: &InstallerCatalog) -> PackageStatus {
    match up_to_date_package_ids(data, cep, catalog) {
        Ok(inv) => PackageStatus { installed: installed_ids(&inv.records, inv.core), current: Ok(inv.current) },
        Err(err) => PackageStatus { installed: installed_package_ids(data, cep), current: Err(err) },
    }
}

pub fn up_to_date_package_ids(data: &Path, cep: &Path, catalog: &InstallerCatalog) -> Result<Inventory, String> {
    let records = read_installed_records(data)?;
    let state = cep_state(cep, &records)?;
    let core = state != CepState::Empty;
    let cfg = InstallPathsConfig::from_data_root(data, None);
    let mut current = BTreeSet::new();
    for rec in &records {
        let Some(spec) = catalog.package(&rec.id) else { continue };
        if rec.version != catalog.version || rec.target != spec.target
            || !crate::downloader::valid_sha256(&spec.sha256)
            || !rec.sha256.eq_ignore_ascii_case(spec.sha256.trim())
        {
            continue;
        }
        let target = cfg.target_dir(rec.target, cep);
        let exists = |f: &String| win_long_path(target.join(f)).is_file();
        let present = if rec.id == "core-cep" { state == CepState::Intact }
            else if spec.verify_files.is_empty() { rec.files.first().is_some_and(exists) }
            else { spec.verify_files.iter().all(|v| exists(&v.path)) };
        if present { current.insert(rec.id.clone()); }
    }
    Ok(Inventory { records, current, core })
}

pub(crate) fn receipt(data: &Path, id: &str) -> PathBuf { data.join(".installed").join(format!("{id}.json")) }

pub fn save_installed_record(data: &Path, record: &InstalledPackageRecord) -> Result<(), String> {
    write_json_atomically(&receipt(data, &record.id), record)
}

pub fn remove_installed_record(data_root: &Path, pack_id: &str) -> Result<(), String> {
    let file = receipt(data_root, pack_id);
    fs::remove_file(&file).map_err(|e| format!("无法移除安装记录 {}：{e}", file.display()))
}

// Node 用普通绝对路径生成 ID。长路径前缀仅用于 Windows 文件操作。
pub fn native_path(path: &Path) -> PathBuf {
    #[cfg(windows)]
    if let Some(s) = path.to_str() {
        if let Some(rest) = s.strip_prefix(r"\\?\UNC\") { return PathBuf::from(format!(r"\\{rest}")); }
        if let Some(rest) = s.strip_prefix(r"\\?\") { return PathBuf::from(rest); }
    }
    path.components().collect()
}

/// 生成 Windows 长路径前缀 `\\?\`，避免解压深层 Python 包时撞上 MAX_PATH (260)
pub fn win_long_path(path: impl Into<PathBuf>) -> PathBuf {
    let path = path.into();
    #[cfg(windows)]
    if path.is_absolute() && (path.as_os_str().len() >= 220 || path.as_os_str().as_encoded_bytes().starts_with(br"\\?\")) {
        // 扩展路径前缀关闭了 Windows 的分隔符转换。清单中的正斜杠需先规范化。
        let s = path.to_string_lossy().replace('/', "\\");
        if s.starts_with(r"\\?\") { return s.into(); }
        if let Some(rest) = s.strip_prefix(r"\\") { return PathBuf::from(format!(r"\\?\UNC\{rest}")); }
        return PathBuf::from(format!(r"\\?\{s}"));
    }
    path
}
