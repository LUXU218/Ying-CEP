//! 两个官方权重是原始文件。只接受固定版本、文件名和摘要，不能套用分包镜像。
use crate::catalog::{InstallerCatalog, PackageKind, PackageSpec, PackageTarget};
use serde::Deserialize;
use std::path::Path;
use std::sync::LazyLock;

pub const FEATURE: &str = "pack-mam2";
const PARTS: [&str; 4] = ["runtime-mam2-1", "runtime-mam2-2", "runtime-mam2-3", "runtime-mam2-4"];
const LOCK_SHA: &str = "6f964d8231c19ef90ee6e56fe8c8fffa5759d34ba20ee36efa0dbe58e079a004";

#[derive(Deserialize)]
pub struct Checkpoint {
    pub id: String,
    pub filename: String,
    pub bytes: u64,
    pub sha256: String,
    pub url: String,
}

pub static CHECKPOINTS: LazyLock<[Checkpoint; 2]> = LazyLock::new(|| {
    serde_json::from_str(include_str!("../../../../cep/packaging/mam2-checkpoints.json"))
        .expect("MAM2 官方权重清单无效")
});

pub fn checkpoint(id: &str) -> Option<&'static Checkpoint> {
    CHECKPOINTS.iter().find(|item| item.id == id)
}

impl Checkpoint {
    pub fn relative(&self) -> String { format!("matte/weights/{}", self.filename) }

    pub fn validate(&self, spec: &PackageSpec) -> Result<(), String> {
        if spec.target != PackageTarget::MediaModelsRoot || spec.kind != PackageKind::Runtime
            || spec.required || spec.default_selected || spec.file_count != 1
            || spec.filename != self.filename || spec.sha256 != self.sha256
            || spec.archive_bytes != self.bytes || spec.installed_bytes != self.bytes
            || spec.urls.as_slice() != std::slice::from_ref(&self.url)
            || !spec.requires.is_empty() || !spec.optional_cuda_requires.is_empty()
            || !matches!(spec.verify_files.as_slice(), [file] if file.path == self.relative()
                && file.sha256.as_ref() == Some(&self.sha256))
        {
            return Err(format!("MAM2 文件 {} 的来源、版本或校验信息不匹配，请重新获取安装包。", self.filename));
        }
        Ok(())
    }
}

pub fn validate_catalog(catalog: &InstallerCatalog) -> Result<(), String> {
    let feature = catalog.package(FEATURE);
    for (i, id) in PARTS.iter().enumerate() {
        let Some(spec) = catalog.package(id) else { continue };
        let version = &catalog.version;
        let name = format!("Ying-CEP-{version}-MAM2-Runtime-{}.zip", i + 1);
        let url = format!("https://github.com/LUXU218/Ying-CEP/releases/download/v{version}/{name}");
        if spec.kind != PackageKind::Runtime || spec.target != PackageTarget::MediaModelsRoot
            || spec.required || spec.default_selected || spec.filename != name || spec.urls != [url]
            || !spec.requires.is_empty() || !spec.optional_cuda_requires.is_empty()
            || !spec.valid_digests() || feature.is_none()
        {
            return Err(format!("MAM2 运行库分包 {} 的下载信息不符。", i + 1));
        }
    }
    for item in CHECKPOINTS.iter() {
        if let Some(spec) = catalog.package(&item.id) {
            item.validate(spec)?;
            if feature.is_none() { return Err("MAM2 组件缺少功能清单。".into()); }
        }
    }
    let Some(feature) = feature else { return Ok(()) };
    let runtimes: &[&str] = if uses_matte(catalog) { &["pack-matte-cuda"] } else { &PARTS };
    let requires = runtimes.iter().copied().chain(CHECKPOINTS.iter().map(|w| w.id.as_str()));
    if feature.kind != PackageKind::Feature || feature.group != "mam2"
        || feature.target != PackageTarget::MediaModelsRoot || feature.required || feature.default_selected
        || !feature.requires_cuda || !feature.urls.is_empty() || !feature.optional_cuda_requires.is_empty()
        || feature.requires.iter().map(String::as_str).ne(requires)
        || feature.requires.iter().any(|id| catalog.package(id).is_none())
        || !matches!(feature.verify_files.as_slice(), [file] if file.path == "models.matte.lock.json"
            && file.sha256.as_deref() == Some(LOCK_SHA))
    {
        return Err("MAM2 组件或权重清单不完整，请重新获取安装包。".into());
    }
    Ok(())
}

pub fn uses_matte(catalog: &InstallerCatalog) -> bool {
    catalog.package(FEATURE).is_some_and(|p| p.requires.iter().any(|id| id == "pack-matte-cuda"))
}

pub fn manager_only(catalog: &InstallerCatalog) -> bool {
    catalog.package("core-cep").is_none() && catalog.package(FEATURE).is_some()
}

pub fn is_download(name: &str) -> bool {
    if CHECKPOINTS.iter().any(|w| w.filename == name) { return true; }
    let Some((version, part)) = name.strip_prefix("Ying-CEP-")
        .and_then(|s| s.split_once("-MAM2-Runtime-")) else { return false };
    version.split('.').count() == 3 && version.split('.').all(|n| n.parse::<u32>().is_ok())
        && matches!(part, "1.zip" | "2.zip" | "3.zip" | "4.zip")
}

// 解压目录被移除后，已登记的管理器仍可使用核心包内随签名发布的选装清单。
pub fn installed_catalog(cep: &Path, config: &Path) -> Result<Option<crate::downloader::CatalogSource>, String> {
    use crate::paths::{check_directory_chain, file_key, is_link, load_install_paths, metadata,
        read_installed_records, up_to_date_package_ids, verify_cep_owner};
    const REL: &str = "runtime/installer/mam2/installer-catalog.json";
    let Some(cfg) = load_install_paths(config)? else { return Ok(None) };
    let exe = std::env::current_exe().map_err(|e| format!("无法定位安装管理器：{e}"))?;
    if cfg.installer_executable.as_deref().map(Path::new) != Some(exe.as_path())
        && exe != cep.join("runtime/installer/AeLocalizerSetup.exe") { return Ok(None); }
    let data = cfg.data_root_path();
    let records = read_installed_records(&data)?;
    let Some(core) = records.iter().find(|r| r.id == "core-cep") else { return Ok(None) };
    let Some(stamp) = core.file_info.get(&file_key(REL)) else { return Ok(None) };
    verify_cep_owner(cep, &records)?;
    let file = cep.join(REL);
    let dir = cep.join("runtime/installer/mam2");
    check_directory_chain(&dir)?;
    if !metadata(&file)?.is_some_and(|m| m.is_file() && !is_link(&m))
        || !crate::downloader::hash_matches(&file, &stamp.sha256)? {
        return Err("模型管理清单已更改或丢失，请用原安装包修复核心扩展。".into());
    }
    let mut catalog = InstallerCatalog::load_from_file(&file)?;
    if !manager_only(&catalog) || core.version != catalog.version {
        return Err("模型管理清单和核心扩展版本不匹配。".into());
    }
    let inventory = up_to_date_package_ids(&data, cep, &catalog)?;
    let matte = catalog.resolve_plan(&["pack-matte-cuda".into()], true, false, &inventory.current)?;
    if matte.to_install.is_empty() && !PARTS.iter().all(|id| inventory.contains(id)) {
        let feature = catalog.packages.iter_mut().find(|p| p.id == FEATURE).ok_or("缺少 MAM2 清单。")?;
        feature.requires = std::iter::once("pack-matte-cuda".into())
            .chain(CHECKPOINTS.iter().map(|w| w.id.clone())).collect();
        validate_catalog(&catalog)?;
    }
    Ok(Some((catalog, "已安装扩展的模型管理清单".into(), Some(dir))))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::catalog::{FeatureSelection, MirrorSpec, VerifyFileSpec};
    use std::collections::BTreeSet;

    fn catalog() -> InstallerCatalog {
        let mut c = InstallerCatalog::builtin_default();
        let mut feature = c.package("pack-matte-cuda").unwrap().clone();
        feature.id = FEATURE.into();
        feature.group = "mam2".into();
        feature.filename = "mam2.zip".into();
        feature.requires = vec!["pack-matte-cuda".into()];
        feature.verify_files = vec![VerifyFileSpec {
            path: "models.matte.lock.json".into(), sha256: Some(LOCK_SHA.into()),
        }];
        for item in CHECKPOINTS.iter() {
            let mut pkg = c.package("runtime-torch-cuda").unwrap().clone();
            pkg.id = item.id.clone();
            pkg.filename = item.filename.clone();
            pkg.sha256 = item.sha256.clone();
            pkg.urls = vec![item.url.clone()];
            pkg.archive_bytes = item.bytes;
            pkg.installed_bytes = item.bytes;
            pkg.file_count = 1;
            pkg.verify_files = vec![VerifyFileSpec { path: item.relative(), sha256: Some(item.sha256.clone()) }];
            pkg.requires.clear();
            feature.requires.push(pkg.id.clone());
            c.packages.push(pkg);
        }
        c.packages.push(feature);
        c
    }

    #[test]
    fn cache_ownership_is_limited_to_official_names() {
        assert!(is_download("Ying-CEP-12.22.3-MAM2-Runtime-3.zip"));
        assert!(is_download("mam2_main.pt"));
        assert!(!is_download("Ying-CEP-12.22.3-MAM2-Runtime-3-copy.zip"));
        assert!(!is_download("mam2_custom.pt"));
        assert!(!is_download("mam2_matter.pth.backup"));
    }

    #[test]
    fn checkpoints_are_opt_in_and_excluded_from_mirrors() {
        let mut c = catalog();
        c.mirrors.push(MirrorSpec { id: "other".into(), label: "other".into(), base_url: "https://example.com/".into() });
        let c = InstallerCatalog::from_json_str(&serde_json::to_string(&c).unwrap()).unwrap();
        let mut selection = FeatureSelection::recommended(true);
        selection.set_feature("matte", true);
        let selected = selection.requested_feature_ids(&c);
        let plan = c.resolve_plan(&selected, true, true, &BTreeSet::new()).unwrap();
        assert!(plan.ordered_packages.iter().all(|p| checkpoint(&p.id).is_none() && p.id != FEATURE));
        selection.set_feature("mam2", true);
        let selected = selection.requested_feature_ids(&c);
        let updated = c.resolve_plan(&selected, true, true, &BTreeSet::new()).unwrap();
        assert_eq!(updated.ordered_packages.last().unwrap().id, FEATURE);
        assert_eq!(updated.ordered_packages.iter().filter(|p| p.id == "runtime-torch-cuda").count(), 1);
        for item in CHECKPOINTS.iter() {
            let spec = c.package(&item.id).unwrap();
            assert_eq!(c.package_urls(spec), [item.url.as_str()]);
            assert!(item.url.starts_with("https://huggingface.co/Chenyi007/Matting-Anything-2/resolve/"));
            assert_eq!(updated.ordered_packages.iter().filter(|p| p.id == item.id).count(), 1);
        }
        assert_eq!(updated.total_download_bytes - plan.total_download_bytes,
            1_152_357_369 + c.package(FEATURE).unwrap().archive_bytes);
    }

    #[test]
    fn reject_wrong_source_target_and_digest_before_downloading() {
        let mut c = catalog();
        validate_catalog(&c).unwrap();
        let key = &CHECKPOINTS[0].id;
        let mut invalid = c.package(key).unwrap().clone();
        invalid.urls.push("https://example.com/wrong.pt".to_string());
        assert!(CHECKPOINTS[0].validate(&invalid).is_err());
        invalid = c.package(key).unwrap().clone();
        invalid.verify_files[0].path = "matte/source/configs/inference.yaml".into();
        assert!(CHECKPOINTS[0].validate(&invalid).is_err());
        invalid = c.package(key).unwrap().clone();
        invalid.verify_files[0].sha256 = Some("a".repeat(64));
        assert!(CHECKPOINTS[0].validate(&invalid).is_err());
        c.packages.retain(|p| &p.id != key);
        assert!(InstallerCatalog::from_json_str(&serde_json::to_string(&c).unwrap()).is_err());
    }
}
