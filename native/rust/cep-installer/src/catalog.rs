use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::path::Path;

pub const CATALOG_SCHEMA_VERSION: u32 = 1;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MirrorSpec {
    pub id: String,
    pub label: String,
    pub base_url: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VcRedistSpec {
    pub version: String,
    pub filename: String,
    pub bytes: u64,
    pub sha256: String,
    #[serde(default)] pub urls: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VerifyFileSpec {
    pub path: String,
    #[serde(default)] pub sha256: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum PackageTarget {
    CepExtension,
    ModelsRoot,
    MediaModelsRoot,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum PackageKind {
    Core,
    Runtime,
    Feature,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PackageSpec {
    pub id: String,
    pub kind: PackageKind,
    pub group: String,
    pub name: String,
    pub summary: String,
    #[serde(default)] pub hardware_hint: String,
    #[serde(default)] pub requires_cuda: bool,
    #[serde(default)] pub required: bool,
    #[serde(default)] pub default_selected: bool,
    pub target: PackageTarget,
    pub filename: String,
    pub archive_bytes: u64,
    pub installed_bytes: u64,
    #[serde(default)] pub file_count: u64,
    pub sha256: String,
    #[serde(default)] pub requires: Vec<String>,
    #[serde(default)] pub optional_cuda_requires: Vec<String>,
    #[serde(default)] pub owned_paths: Vec<String>,
    #[serde(default)] pub verify_files: Vec<VerifyFileSpec>,
    #[serde(default)] pub urls: Vec<String>,
}

impl PackageSpec {
    pub fn valid_digests(&self) -> bool {
        use crate::downloader::valid_sha256;
        valid_sha256(&self.sha256) && self.verify_files.iter()
            .filter_map(|file| file.sha256.as_deref()).all(valid_sha256)
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InstallerCatalog {
    pub schema_version: u32,
    pub product: String,
    pub version: String,
    #[serde(default)] pub generated_at: String,
    #[serde(default = "default_min_vc")]
    pub min_vc_redist_version: String,
    #[serde(default)] pub mirrors: Vec<MirrorSpec>,
    #[serde(default)] pub vc_redist: Option<VcRedistSpec>,
    pub packages: Vec<PackageSpec>,
}

fn default_min_vc() -> String { "14.40.33810.0".into() }

#[derive(Default)]
pub struct FeatureSelection {
    pub asr: bool,
    pub translate: bool,
    pub separation: bool,
    pub matte: bool,
    pub mam2: bool,
    pub enhance: bool,
    pub enable_cuda: bool,
}

pub struct Feature {
    pub group: &'static str,
    pub base: &'static str,
    pub cuda: Option<&'static str>,
    pub extras: &'static [&'static str],
    pub selected: bool,
}

impl Feature {
    pub fn installed(&self, ids: &BTreeSet<String>) -> bool {
        ids.contains(self.base)
            || self.cuda.is_some_and(|id| ids.contains(id))
            || self.extras.iter().any(|&id| ids.contains(id))
    }
}

impl FeatureSelection {
    pub fn recommended(enable_cuda: bool) -> Self {
        Self { asr: true, enhance: true, enable_cuda, ..Self::default() }
    }

    pub fn features(&self) -> [Feature; 6] {
        let feature = |group, base, cuda, extras, selected| Feature { group, base, cuda, extras, selected };
        [
            feature("mam2", crate::mam2::FEATURE, None, &[], self.mam2),
            feature("asr", "pack-asr", None, &[], self.asr),
            feature("translate", "pack-llm-translate", None, &[], self.translate),
            feature("separation", "pack-audio-separation", None, &[], self.separation),
            feature("matte", "pack-matte-basic", Some("pack-matte-cuda"), &[], self.matte),
            feature("enhance", "pack-enhance-basic", Some("pack-enhance-cuda"), &["pack-transitions"], self.enhance),
        ]
    }

    pub fn set_feature(&mut self, group: &str, selected: bool) {
        match group {
            "asr" => self.asr = selected,
            "translate" => self.translate = selected,
            "separation" => self.separation = selected,
            "matte" => self.matte = selected,
            "mam2" => {
                self.mam2 = selected;
                if selected { self.enable_cuda = true; }
            }
            "enhance" => self.enhance = selected,
            _ => eprintln!("未知功能组：{group}"),
        }
    }

    pub fn requested_feature_ids(&self, catalog: &InstallerCatalog) -> Vec<String> {
        // 先完成普通分包，再发布启用手选主体的锁文件。其他组件失败时无需下载额外权重。
        let mut features = self.features();
        features.sort_by_key(|f| f.base == crate::mam2::FEATURE);
        features.into_iter().filter(|f| f.selected)
            .flat_map(|f| {
                std::iter::once(f.base)
                    .chain(f.cuda.filter(|_| self.enable_cuda))
                    .chain(f.extras.iter().copied())
            })
            .filter(|id| catalog.package(id).is_some()).map(str::to_owned).collect()
    }
}

#[derive(Default, Debug)]
pub struct InstallPlan<'a> {
    pub ordered_packages: Vec<&'a PackageSpec>,
    pub to_install: Vec<&'a PackageSpec>,
    pub already_installed_ids: Vec<String>,
    pub total_download_bytes: u64,
    pub total_installed_bytes: u64,
    pub cep_required_bytes: u64,
    pub data_drive_required_bytes: u64,
    pub data_drive_required_bytes_keep_archives: u64,
    pub includes_cuda_runtime: bool,
    pub includes_py_cpu_runtime: bool,
}

impl<'a> InstallPlan<'a> {
    pub fn required_data_bytes(&self, keep_archives: bool) -> u64 {
        if keep_archives { self.data_drive_required_bytes_keep_archives } else { self.data_drive_required_bytes }
    }

    // 跳过项经磁盘核验后可能需要修复。只重算空间，不再展开一次依赖图。
    pub fn exclude_installed(&mut self, installed: &BTreeSet<String>) {
        let ordered_packages = std::mem::take(&mut self.ordered_packages);
        *self = Self { ordered_packages, ..Self::default() };
        let (mut data, mut largest) = (0u64, 0);
        for &pkg in &self.ordered_packages {
            self.includes_cuda_runtime |= pkg.id == "runtime-torch-cuda" || pkg.id == crate::mam2::FEATURE;
            self.includes_py_cpu_runtime |= pkg.id == "runtime-py-cpu";
            if installed.contains(&pkg.id) {
                self.already_installed_ids.push(pkg.id.clone());
                continue;
            }
            self.to_install.push(pkg);
            let size = pkg.installed_bytes;
            self.total_download_bytes = self.total_download_bytes.saturating_add(pkg.archive_bytes);
            self.total_installed_bytes = self.total_installed_bytes.saturating_add(size);
            if pkg.target == PackageTarget::CepExtension {
                let space = size.saturating_add(size / 3);
                self.cep_required_bytes = self.cep_required_bytes.saturating_add(space);
            } else {
                data = data.saturating_add(size);
                largest = largest.max(size);
            }
        }
        // 整批提交后才清理 .downloads，核心扩展的归档也暂存在数据盘。
        let peak = data.saturating_add(self.total_download_bytes);
        let cache = if data > 0 { 512 * 1024 * 1024 } else { 0 };
        let required = |retained: u64| {
            let buffer = (largest / 4).max(retained.saturating_mul(3) / 10);
            peak.saturating_add(buffer).saturating_add(cache)
        };
        self.data_drive_required_bytes = required(data);
        self.data_drive_required_bytes_keep_archives = required(peak);
    }
}

impl InstallerCatalog {
    pub fn from_json_str(raw: &str) -> Result<Self, String> {
        let cleaned = raw.strip_prefix('\u{feff}').unwrap_or(raw);
        let catalog: Self = serde_json::from_str(cleaned).map_err(|e| format!("无法解析安装包清单 JSON：{e}"))?;
        if catalog.schema_version != CATALOG_SCHEMA_VERSION {
            return Err(format!("不支持安装包清单版本 {}，请更新安装器。", catalog.schema_version));
        }
        if catalog.packages.is_empty() { return Err("安装包清单中没有可用组件。".into()); }
        let filename = |s: &str| !s.contains(['/', '\\']) && crate::paths::package_path(s);
        let mut ids = BTreeSet::new();
        for pkg in &catalog.packages {
            if (pkg.id == "core-cep") != (pkg.target == PackageTarget::CepExtension) {
                return Err(format!("组件 {} 的安装目标与核心扩展不匹配。", pkg.id));
            }
            if !filename(&pkg.id) || !ids.insert(pkg.id.to_ascii_lowercase()) {
                return Err(format!("组件标识无效或重复：{}", pkg.id));
            }
            if !filename(&pkg.filename) || pkg.verify_files.iter().any(|v| !crate::paths::package_path(&v.path)) {
                return Err(format!("组件 {} 的文件路径无效。", pkg.id));
            }
        }
        if catalog.vc_redist.as_ref().is_some_and(|vc| !filename(&vc.filename)) {
            return Err("VC++ 运行库文件名无效。".into());
        }
        crate::mam2::validate_catalog(&catalog)?;
        Ok(catalog)
    }

    pub fn load_from_file(path: &Path) -> Result<Self, String> {
        let raw = fs::read_to_string(path).map_err(|e| format!("无法读取清单文件 {}：{e}", path.display()))?;
        Self::from_json_str(&raw)
    }

    pub fn package(&self, id: &str) -> Option<&PackageSpec> { self.packages.iter().find(|p| p.id == id) }

    pub fn package_urls(&self, pkg: &PackageSpec) -> Vec<String> {
        if let Some(item) = crate::mam2::checkpoint(&pkg.id) {
            return vec![item.url.clone()];
        }
        if pkg.id == crate::mam2::FEATURE || pkg.id.starts_with("runtime-mam2-") {
            return pkg.urls.clone();
        }
        let mut seen = BTreeSet::new();
        let mirrors = self.mirrors.iter().map(|m| m.base_url.trim_end_matches('/'))
            .filter(|base| !base.is_empty()).map(|base| format!("{base}/{}", pkg.filename));
        pkg.urls.iter().filter(|u| !u.trim().is_empty()).cloned().chain(mirrors)
            .filter(|url| seen.insert(url.clone())).collect()
    }

    pub fn resolve_plan(
        &self, selected_ids: &[String], enable_cuda: bool, include_required: bool, installed: &BTreeSet<String>,
    ) -> Result<InstallPlan<'_>, String> {
        let packages: BTreeMap<_, _> = self.packages.iter().map(|p| (p.id.as_str(), p)).collect();
        let required = self.packages.iter().filter(|p| include_required && p.required).map(|p| &p.id);
        let mut plan = InstallPlan::default();
        let mut visiting = BTreeSet::new();
        let mut done = BTreeSet::new();
        // 显式栈保留清单顺序。第二次出栈时，依赖已全部排在当前组件之前。
        for id in required.chain(selected_ids) {
            let mut stack = vec![(id.as_str(), false)];
            while let Some((id, expanded)) = stack.pop() {
                if done.contains(id) { continue; }
                let &pkg = packages.get(id).ok_or_else(|| format!("清单中找不到组件：{id}"))?;
                if expanded {
                    visiting.remove(id);
                    done.insert(id);
                    plan.ordered_packages.push(pkg);
                    continue;
                }
                if !visiting.insert(id) { return Err(format!("安装包依赖存在循环引用：{id}")); }
                stack.push((id, true));
                let optional = pkg.optional_cuda_requires.iter()
                    .filter(|dep| enable_cuda && packages.contains_key(dep.as_str()));
                stack.extend(pkg.requires.iter().chain(optional).rev().map(|dep| (dep.as_str(), false)));
            }
        }
        plan.exclude_installed(installed);
        Ok(plan)
    }

    pub fn orphaned_runtimes_after_removal(
        &self, installed: &BTreeSet<String>, removing: &BTreeSet<String>,
    ) -> Vec<&PackageSpec> {
        let remaining = |p: &&PackageSpec| installed.contains(&p.id) && !removing.contains(&p.id);
        let mut needed = BTreeSet::new();
        let mut pending: Vec<_> = self.packages.iter().filter(remaining)
            .filter(|p| p.kind != PackageKind::Runtime)
            .flat_map(|p| p.requires.iter().chain(&p.optional_cuda_requires)).collect();
        while let Some(id) = pending.pop() {
            if needed.insert(id) && let Some(dep) = self.package(id) {
                pending.extend(dep.requires.iter().chain(&dep.optional_cuda_requires));
            }
        }
        self.packages.iter().filter(remaining)
            .filter(|p| p.kind == PackageKind::Runtime && !needed.contains(&p.id)).collect()
    }

    /// 未载入带校验值的安装清单时，仅用于展示组件、依赖与预估空间。
    pub fn builtin_default() -> Self {
        Self::from_json_str(include_str!("../../../../cep/packaging/installer-preview.json"))
            .expect("内置预览清单与组件定义不一致")
    }
}

pub fn format_bytes(bytes: u64) -> String {
    let kb = bytes as f64 / 1024.0;
    let mb = kb / 1024.0;
    match bytes {
        0..1024 => format!("{bytes} B"),
        1024..1_048_576 => format!("{kb:.0} KB"),
        1_048_576..104_857_600 => format!("{mb:.1} MB"),
        104_857_600..1_073_741_824 => format!("{mb:.0} MB"),
        _ => format!("{:.2} GB", mb / 1024.0),
    }
}
