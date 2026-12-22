use crate::catalog::{InstallPlan, InstallerCatalog, PackageSpec, PackageTarget, VerifyFileSpec, format_bytes};
use crate::downloader::{TransferControl, download_with_resume, find_offline_package, hash_matches};
use crate::env_check::{check_vc_redist, require_ae_closed, require_inactive_paths};
pub use crate::migration::migrate_data_root;
pub(crate) use crate::package::extract_package_atomically;
use crate::paths::{
    InstallPathsConfig, InstalledPackageRecord, SETUP_EXE_NAME, check_directory_chain, is_link,
    load_install_paths, metadata, plain_directory, read_installed_records, remove_installed_record,
    up_to_date_package_ids, verify_cep_owner, win_long_path, write_install_paths,
};
pub use crate::storage::{clear_cache, compute_storage_breakdown};
use crate::validator::check_target;
use serde::Serialize;
use std::collections::BTreeSet;
use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::process::Command;

mod cleanup;

#[derive(Default)]
pub struct ProgressUpdate {
    pub overall_fraction: f32,
    pub stage_title: String,
    pub detail: String,
    pub speed_text: String,
    pub eta_text: String,
}

impl ProgressUpdate {
    pub fn new(fraction: f32, title: impl Into<String>, detail: impl Into<String>) -> Self {
        Self { overall_fraction: fraction, stage_title: title.into(), detail: detail.into(), ..Self::default() }
    }
}

pub struct InstallRequest {
    pub catalog: InstallerCatalog,
    pub selected_package_ids: Vec<String>,
    pub enable_cuda: bool,
    pub include_required: bool,
    pub data_root: PathBuf,
    pub cep_dir: PathBuf,
    pub config_file: PathBuf,
    pub offline_sources: Vec<PathBuf>,
    pub keep_archives: bool,
    pub skip_vc_redist: bool,
    pub skip_registry: bool,
    pub skip_ae_running_check: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InstallOutcome {
    pub installed_ids: Vec<String>,
    pub skipped_ids: Vec<String>,
    pub data_root: String,
    pub cep_dir: String,
    pub config_file: String,
    pub vc_redist_status: String,
    pub self_copied_manager: Option<String>,
    pub preserved_notes: Vec<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PackUninstallOutcome {
    pub removed_ids: Vec<String>,
    pub removed_files: u64,
    pub freed_bytes: u64,
    pub remaining_orphaned_runtimes: Vec<String>,
    pub preserved_notes: Vec<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FullUninstallOutcome {
    pub removed_cep_extension: bool,
    pub removed_models: bool,
    pub removed_user_data: bool,
    pub preserved_notes: Vec<String>,
}

#[derive(Debug, Default, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HealthVerifyOutcome {
    pub ok: bool,
    pub checked_packages: usize,
    pub missing_files: Vec<String>,
    pub corrupted_files: Vec<String>,
    #[serde(default)]
    pub outdated_packages: Vec<String>,
}

impl InstallRequest {
    fn plan(&self, control: &TransferControl, report: &mut impl FnMut(ProgressUpdate)) -> Result<InstallPlan<'_>, String> {
        let mut inventory = up_to_date_package_ids(&self.data_root, &self.cep_dir, &self.catalog)?;
        let mut plan = self.catalog.resolve_plan(
            &self.selected_package_ids, self.enable_cuda, self.include_required, &inventory.current,
        )?;
        let config = InstallPathsConfig::from_data_root(&self.data_root, None);
        let before = inventory.current.len();
        for &pkg in &plan.ordered_packages {
            if !pkg.valid_digests() {
                return Err(format!("组件 {} 缺少有效的 SHA-256，请载入正式的 installer-catalog.json。", pkg.name));
            }
            if !inventory.contains(&pkg.id) { continue; }
            let record = inventory.records.iter().find(|r| r.id == pkg.id)
                .ok_or_else(|| format!("缺少组件 {} 的安装记录。", pkg.name))?;
            report(ProgressUpdate::new(0.0, "正在核验已安装组件…", &pkg.name));
            let root = config.target_dir(record.target, &self.cep_dir);
            let mut issues = HealthVerifyOutcome::default();
            issues.check_files(&root, record, &pkg.verify_files, control)?;
            if !issues.intact() { inventory.current.remove(&pkg.id); }
        }
        if inventory.current.len() != before { plan.exclude_installed(&inventory.current); }
        check_target(&self.data_root.to_string_lossy(), &self.cep_dir,
            plan.required_data_bytes(self.keep_archives), plan.cep_required_bytes).ensure_valid()?;
        Ok(plan)
    }

    fn install_package(
        &self, pkg: &PackageSpec, cfg: &InstallPathsConfig, index: usize, total: usize,
        control: &TransferControl, report: &mut impl FnMut(ProgressUpdate),
    ) -> Result<(crate::package::PublishedPackage, Option<PathBuf>), String> {
        control.wait_if_paused()?;
        let update = |step: f32, stage: &str, detail: String| ProgressUpdate::new(
            (index as f32 + step) / total as f32, format!("({}/{total}) {stage}：{}", index + 1, pkg.name), detail,
        );
        let checkpoint = crate::mam2::checkpoint(&pkg.id);
        // 相同的手动导入文件可以直接复用。发布阶段仍按外部文件处理，不取得其删除权。
        let existing = if let Some(item) = checkpoint {
            item.validate(pkg)?;
            let file = cfg.media_models_root_path().join(item.relative());
            check_directory_chain(file.parent().ok_or("MAM2 路径缺少父目录")?)?;
            if metadata(&file)?.is_some_and(|m| m.is_file() && !is_link(&m) && m.len() == item.bytes)
                && hash_matches(&file, &item.sha256)? { Some(file) } else { None }
        } else { None };
        let local = match existing {
            Some(file) => Some(file),
            None => find_offline_package(&self.offline_sources, &pkg.filename, Some(pkg.archive_bytes), &pkg.sha256)?,
        };
        let external = local.is_some();
        let archive = if let Some(path) = local {
            let mut progress = update(0.25, "已匹配本地离线包", format!("已校验 {}", path.display()));
            progress.speed_text = "离线导入".into();
            report(progress);
            path
        } else {
            download_with_resume(
                &self.catalog.package_urls(pkg), &cfg.downloads_dir().join(&pkg.filename),
                pkg.archive_bytes, &pkg.sha256, control, |p| {
                    let fraction = p.downloaded_bytes as f32 / p.total_bytes.max(1) as f32;
                    let mut progress = update(0.65 * fraction.min(1.0), "正在下载", format!(
                        "{} / {} · {}{}", format_bytes(p.downloaded_bytes), format_bytes(p.total_bytes),
                        p.source_label, if p.resumed { "（断点续传）" } else { "" },
                    ));
                    if p.speed_bps > 0 { progress.speed_text = format!("{}/s", format_bytes(p.speed_bps)); }
                    progress.eta_text = p.eta_seconds.map(format_eta).unwrap_or_default();
                    report(progress);
                },
            ).map_err(|error| {
                if control.is_cancelled() { return error; }
                if checkpoint.is_some() {
                    format!("无法从 MAM2 作者仓库获取 {}。可将官方原文件放入安装包的 packages 目录后重试。{error}", pkg.filename)
                } else if pkg.id.starts_with("runtime-mam2-") {
                    format!("无法获取 {}。可从同版 GitHub Release 下载到 packages 目录后重试。{error}", pkg.filename)
                } else { error }
            })?
        };
        control.wait_if_paused()?;
        let stage = if checkpoint.is_some() { "正在安装并校验权重" } else { "正在解压并校验" };
        report(update(0.72, stage, format!("共 {} 个文件", pkg.file_count.max(1))));
        let staged = extract_package_atomically(&archive, pkg, cfg, &self.cep_dir, control, |done, count| {
            let step = 0.72 + 0.26 * done as f32 / count as f32;
            if checkpoint.is_some() {
                report(update(step, stage, format!("{} / {}", format_bytes(done as u64), format_bytes(count as u64))));
            } else {
                report(update(step, "正在解压", format!("已释放 {done}/{count} 个文件")));
            }
        })?;
        let published = staged.publish(pkg, &self.catalog.version, cfg, &self.cep_dir, control)?;
        let removable_archive = (!external && !self.keep_archives).then_some(archive);
        Ok((published, removable_archive))
    }

    fn ensure_vc_redist(&self, cfg: &InstallPathsConfig, control: &TransferControl) -> Result<String, String> {
        let vc = self.catalog.vc_redist.as_ref();
        let min = vc.map_or(&self.catalog.min_vc_redist_version, |v| &v.version);
        let (ok, version) = check_vc_redist(min);
        if ok { return Ok(format!("已安装兼容版本（{}）", version.as_deref().unwrap_or(min))); }
        let Some(vc) = vc else {
            return Ok("未检测到新版 VC++ 运行库，如面板无法启动请安装 Microsoft VC++ x64 运行库。".into());
        };
        let installer = match find_offline_package(&self.offline_sources, &vc.filename, None, &vc.sha256)? {
            Some(path) => path,
            None => download_with_resume(&vc.urls, &cfg.downloads_dir().join(&vc.filename),
                vc.bytes, &vc.sha256, control, |_| {})?,
        };
        control.wait_if_paused()?;
        let status = Command::new(installer).args(["/install", "/quiet", "/norestart"]).status()
            .map_err(|e| format!("无法启动 Microsoft VC++ 运行库安装程序：{e}"))?;
        match status.code() {
            Some(0) => Ok(format!("已自动补装 VC++ x64 运行库（{}）", vc.version)),
            Some(3010 | 1641) => Ok("VC++ 运行库已安装，重启电脑后完全生效。".into()),
            Some(code) => Err(format!("Microsoft VC++ 运行库安装返回错误码 {code}。")),
            None => Err("Microsoft VC++ 运行库安装意外中止。".into()),
        }
    }
}

pub fn execute_install(
    req: &InstallRequest, control: &TransferControl, mut report: impl FnMut(ProgressUpdate),
) -> Result<InstallOutcome, String> {
    let _transaction = crate::paths::lock_installer(&req.config_file)?;
    let targets = [req.cep_dir.as_path(), &req.data_root, &req.config_file];
    if req.skip_ae_running_check && req.skip_registry && req.skip_vc_redist {
        require_inactive_paths(&targets)?;
    } else {
        require_ae_closed()?;
    }
    control.wait_if_paused()?;
    check_directory_chain(&req.data_root)?;
    check_directory_chain(&req.cep_dir)?;
    let previous = load_install_paths(&req.config_file)?;
    crate::mam2::validate_catalog(&req.catalog)?;
    if crate::mam2::manager_only(&req.catalog) {
        let cfg = previous.as_ref().ok_or("请先使用完整安装包安装核心扩展。")?;
        if cfg.managed_model_root()? != req.data_root || req.selected_package_ids.is_empty() {
            return Err("请选择要安装的模型，并保留当前安装目录。更换目录请使用迁移功能。".into());
        }
        verify_cep_owner(&req.cep_dir, &read_installed_records(&req.data_root)?)?;
    }
    let plan = req.plan(control, &mut report)?;
    let manager = req.data_root.join(SETUP_EXE_NAME);
    let mut cfg = InstallPathsConfig::from_data_root(&req.data_root, Some(&manager));
    // 同目录升级只刷新管理器与时间，保留独立工作区和缓存。
    if let Some(old) = previous.as_ref().filter(|p| p.data_root_path() == req.data_root) {
        cfg = InstallPathsConfig {
            installer_executable: cfg.installer_executable, updated_at: cfg.updated_at, ..old.clone()
        };
        if plan.ordered_packages.iter().any(|pkg| pkg.target != PackageTarget::CepExtension) {
            cfg.managed_model_root()?;
        }
    }
    control.wait_if_paused()?;
    cfg.initialize_data_dirs()?;
    let vc_redist_status = if req.skip_vc_redist {
        "已跳过 VC++ 运行库检查".into()
    } else {
        report(ProgressUpdate::new(0.02, "正在检查系统运行环境（VC++）…", "检查 Visual C++ x64 运行库"));
        req.ensure_vc_redist(&cfg, control)?
    };
    let mut published = Vec::with_capacity(plan.to_install.len());
    let mut archives_to_clean = Vec::new();
    let commit_result = (|| -> Result<(), String> {
        for (index, pkg) in plan.to_install.iter().enumerate() {
            let (tx, removable) = req.install_package(pkg, &cfg, index, plan.to_install.len(), control, &mut report)?;
            published.push(tx);
            if let Some(path) = removable { archives_to_clean.push(path); }
        }
        control.wait_if_paused()?;
        if !req.skip_registry { require_ae_closed()?; }
        require_inactive_paths(&targets)?;
        if load_install_paths(&req.config_file)? != previous {
            return Err("安装期间路径配置被其他程序更改，未切换目录。".into());
        }
        copy_self_to_data_root(&req.data_root, previous.as_ref())?;
        write_install_paths(&req.config_file, &cfg)?;
        Ok(())
    })();
    if let Err(mut error) = commit_result {
        let mut rollback_errors = Vec::new();
        for tx in published.into_iter().rev() {
            if let Err(e) = tx.rollback() { rollback_errors.push(e); }
        }
        if !rollback_errors.is_empty() {
            error.push_str(&format!("；整批回滚部分失败：{}", rollback_errors.join("；")));
        }
        return Err(error);
    }
    // 整批配置提交后再回收旧文件，避免后续包失败时丢失旧版本依赖。
    let previous: Vec<_> = published.iter().filter_map(|tx| tx.previous_record.as_ref())
        .filter(|r| r.target != PackageTarget::CepExtension || !r.file_info.is_empty()).collect();
    let mut preserved_notes = Vec::new();
    if !previous.is_empty() {
        let cleanup = read_installed_records(&req.data_root).and_then(|records| {
            if !published.iter().all(|tx| records.contains(&tx.record)) {
                return Err("无法确认升级后的组件记录".into());
            }
            let remaining: Vec<_> = records.iter().collect();
            cleanup::remove_recorded_files(&cfg, &req.cep_dir, &previous, &remaining, &mut preserved_notes)
        });
        if let Err(e) = cleanup { preserved_notes.push(format!("未能完成旧版文件清理：{e}")); }
    }
    for tx in published { tx.commit(); }
    for archive in archives_to_clean {
        if let Err(e) = fs::remove_file(&archive) {
            eprintln!("无法清理已安装的归档 {}：{e}", archive.display());
        }
    }
    if !req.skip_registry {
        register_manager(&req.catalog.version, &req.data_root)
            .map_err(|e| format!("组件已安装，更新 Windows 安装信息失败：{e}"))?;
    }
    report(ProgressUpdate::new(1.0, "安装已完成！", format!("大文件与缓存目录：{}", req.data_root.display())));
    Ok(InstallOutcome {
        installed_ids: plan.to_install.iter().map(|p| p.id.clone()).collect(),
        skipped_ids: plan.already_installed_ids, data_root: cfg.data_root, vc_redist_status,
        cep_dir: req.cep_dir.display().to_string(), config_file: req.config_file.display().to_string(),
        self_copied_manager: cfg.installer_executable, preserved_notes,
    })
}

/// 卸载组件前合并依赖关系，并保留其他已安装组件仍在使用的文件。
pub fn uninstall_package(
    data_root: &Path, cep_dir: &Path, config_file: &Path, id: &str, catalog: &InstallerCatalog, prune: bool,
) -> Result<PackUninstallOutcome, String> {
    uninstall_packages(data_root, cep_dir, config_file, BTreeSet::from([id.to_owned()]), catalog, prune)
}

pub fn uninstall_packages(
    data_root: &Path, cep_dir: &Path, config_file: &Path, mut removing_ids: BTreeSet<String>,
    catalog: &InstallerCatalog, prune_orphans: bool,
) -> Result<PackUninstallOutcome, String> {
    let _transaction = crate::paths::lock_installer(config_file)?;
    if let Some(cfg) = load_install_paths(config_file)? && cfg.managed_model_root()? != data_root {
        return Err("安装路径已变化，请刷新后再卸载。".into());
    }
    if removing_ids.is_empty() { return Err("找不到已安装的功能包，请刷新安装清单。".into()); }
    if removing_ids.contains("core-cep") {
        return Err("核心基础扩展请通过「卸载程序」页执行完整卸载。".into());
    }
    require_inactive_paths(&[data_root, cep_dir])?;
    check_directory_chain(data_root)?;
    let all_records = read_installed_records(data_root)?;
    let installed_ids: BTreeSet<String> = all_records.iter().map(|r| r.id.clone()).collect();
    if let Some(pack_id) = removing_ids.difference(&installed_ids).next() {
        return Err(format!("组件 {pack_id} 尚未安装或没有安装记录。"));
    }

    // 移除基础包时一并移除依赖它的已装组件，保留其他组件需要的共享库。
    loop {
        let before = removing_ids.len();
        for p in &catalog.packages {
            if installed_ids.contains(&p.id) && p.requires.iter().any(|id| removing_ids.contains(id)) {
                removing_ids.insert(p.id.clone());
            }
        }
        if removing_ids.len() == before { break; }
    }
    let mut orphans: Vec<_> = catalog.orphaned_runtimes_after_removal(&installed_ids, &removing_ids)
        .into_iter().map(|p| p.id.clone()).collect();
    if prune_orphans { removing_ids.extend(orphans.drain(..)); }
    if removing_ids.contains("core-cep") {
        return Err("其他组件依赖关系异常，不能连带移除核心扩展。".into());
    }
    let (removing, remaining): (Vec<_>, Vec<_>) = all_records.iter().partition(|r| removing_ids.contains(&r.id));
    let config = InstallPathsConfig::from_data_root(data_root, None);
    let mut preserved_notes = Vec::new();
    let (removed_files, freed_bytes) =
        cleanup::remove_recorded_files(&config, cep_dir, &removing, &remaining, &mut preserved_notes)?;
    for rec in removing { remove_installed_record(data_root, &rec.id)?; }

    Ok(PackUninstallOutcome {
        removed_ids: removing_ids.into_iter().collect(), removed_files, freed_bytes, remaining_orphaned_runtimes: orphans,
        preserved_notes,
    })
}

impl HealthVerifyOutcome {
    fn intact(&self) -> bool {
        self.missing_files.is_empty() && self.corrupted_files.is_empty()
    }

    // 普通文件查存在性，关键文件额外核对摘要。重复安装与体检共用一套判定。
    fn check_files(
        &mut self, root: &Path, record: &InstalledPackageRecord, keys: &[VerifyFileSpec], control: &TransferControl,
    ) -> Result<(), String> {
        control.wait_if_paused()?;
        let key_paths: BTreeSet<_> = keys.iter().map(|key| key.path.as_str()).collect();
        let regular = |path: &Path| match metadata(path)? {
            Some(m) if is_link(&m) => Err(format!("组件文件指向链接，已停止操作：{}", path.display())),
            meta => Ok(meta.is_some_and(|m| m.is_file())),
        };
        for (index, rel) in record.files.iter().enumerate() {
            if index % 128 == 0 { control.wait_if_paused()?; }
            if !key_paths.contains(rel.as_str()) && !regular(&win_long_path(root.join(rel)))? {
                self.missing_files.push(format!("{}: {rel}", record.id));
                if self.missing_files.len() >= 30 { break; }
            }
        }
        for key in keys {
            control.wait_if_paused()?;
            let full = win_long_path(root.join(&key.path));
            if !regular(&full)? {
                self.missing_files.push(format!("{}: {}", record.id, key.path));
            } else if let Some(expected) = &key.sha256 && !hash_matches(&full, expected)? {
                self.corrupted_files.push(format!("{}: {}", record.id, key.path));
            }
        }
        Ok(())
    }
}

pub fn verify_installation(
    config: &InstallPathsConfig, cep_dir: &Path, catalog: &InstallerCatalog,
) -> HealthVerifyOutcome {
    let mut report = HealthVerifyOutcome::default();
    let records = match read_installed_records(&config.data_root_path()) {
        Ok(records) => records,
        Err(err) => {
            report.corrupted_files.push(err);
            Vec::new()
        }
    };

    if !cep_dir.join("CSXS").join("manifest.xml").is_file() {
        report.missing_files.push("CEP 核心扩展（CSXS/manifest.xml）".into());
    } else if let Err(error) = verify_cep_owner(cep_dir, &records) {
        report.corrupted_files.push(error);
    }

    let control = TransferControl::default();
    for record in &records {
        let root = config.target_dir(record.target, cep_dir);
        let keys = match catalog.package(&record.id) {
            Some(pkg) if record.version == catalog.version
                && (!crate::downloader::valid_sha256(&pkg.sha256)
                    || record.sha256.eq_ignore_ascii_case(pkg.sha256.trim())) =>
            {
                pkg.verify_files.as_slice()
            }
            Some(_) => {
                report.outdated_packages.push(format!("{}（已装 v{}，清单为 v{}）", record.id, record.version, catalog.version));
                &[][..]
            }
            None => &[][..],
        };
        if let Err(error) = report.check_files(&root, record, keys, &control) {
            report.corrupted_files.push(error);
        }
    }
    report.ok = report.intact();
    report.checked_packages = records.len();
    report
}

// 默认仅移除扩展与 Windows 入口。模型和个人数据分别由两个选项授权。
pub fn uninstall_all(
    cep_dir: &Path, config_file: &Path, delete_models: bool, delete_user_data: bool,
    skip_registry: bool, skip_ae_running_check: bool,
) -> Result<FullUninstallOutcome, String> {
    let _transaction = crate::paths::lock_installer(config_file)?;
    if !skip_ae_running_check || !skip_registry { require_ae_closed()?; }
    let config = load_install_paths(config_file)?;
    let mut targets = vec![cep_dir, config_file];
    if let Some(cfg) = &config { targets.push(Path::new(&cfg.data_root)); }
    require_inactive_paths(&targets)?;
    let has_cep = check_directory_chain(cep_dir)? == Some(cep_dir);
    let mut notes = Vec::new();
    let mut records = Vec::new();
    if let Some(cfg) = &config && (has_cep || delete_models || delete_user_data) {
        let root = cfg.data_root_path();
        check_directory_chain(&root)?;
        let packages = cfg.package_dirs().into_iter().filter(|_| delete_models);
        let personal = cfg.personal_dirs().into_iter().filter(|_| delete_user_data);
        for (path, name) in packages.chain(personal) {
            if path != root.join(name) {
                return Err(format!("无法自动删除自定义目录 {}，请保留该类文件后再卸载。", path.display()));
            }
            if !cleanup::linked_root(&path)? { plain_directory(&path)?; }
        }
        if has_cep || (delete_models && !cleanup::linked_root(&cfg.installed_registry_dir())?) {
            records = crate::paths::scan_records(&root, Some(&mut notes))?;
        }
    }
    if has_cep {
        verify_cep_owner(cep_dir, &records)?;
        if records.iter().any(|r| r.target == PackageTarget::CepExtension && !r.file_info.is_empty()) {
            cleanup::managed_tree(cep_dir, PackageTarget::CepExtension, &records, &mut notes)?;
        } else {
            // 直装版的模型、目录联接和个人文件可能与程序混放。移出扩展扫描目录，保留可复原的原件。
            let parent = cep_dir.parent().ok_or("无法确定扩展父目录")?;
            let outside = if parent.file_name().is_some_and(|s| s.eq_ignore_ascii_case("extensions")) {
                parent.parent().ok_or("无法确定 CEP 目录")?
            } else {
                parent
            };
            let backup = tempfile::Builder::new().prefix("AeLocalizer-CEP-backup-").tempdir_in(outside)
                .map_err(|e| format!("无法准备旧版扩展备份：{e}"))?;
            fs::rename(win_long_path(cep_dir), win_long_path(backup.path().join(crate::paths::PRODUCT_DIR)))
                .map_err(|e| format!("无法移出旧版扩展，请确认 AE 已关闭：{e}"))?;
            let saved = backup.keep().join(crate::paths::PRODUCT_DIR);
            notes.push(format!("旧版没有逐文件安装记录，已保留原目录：{}", saved.display()));
        }
    }
    if let Some(cfg) = &config {
        if delete_models {
            cleanup::packages(cfg, &records, &mut notes)?;
        } else {
            notes.push(format!("已保留 AI 模型（{} 与 {}）。", cfg.models_root, cfg.media_models_root));
        }
        if delete_user_data {
            cleanup::personal_data(cfg, &mut notes)?;
            if delete_models { cleanup::manager_copy(cfg, &mut notes)?; }
            fs::remove_file(config_file).map_err(|e| format!("无法移除路径配置：{e}"))?;
        } else {
            notes.push(format!("已保留个人工作区设置、主题与素材绑定（{}）。", cfg.workspace_root));
        }
        if delete_models && delete_user_data && let Err(e) = fs::remove_dir(&cfg.data_root)
            && e.kind() != io::ErrorKind::NotFound
        {
            notes.push(format!("已保留非空或被占用的数据目录 {}：{e}", cfg.data_root));
        }
    }
    if !skip_registry {
        #[cfg(windows)]
        crate::registry::unregister()?;
        remove_start_menu_shortcut()?;
    }
    Ok(FullUninstallOutcome {
        removed_cep_extension: has_cep, removed_models: config.is_some() && delete_models,
        removed_user_data: config.is_some() && delete_user_data, preserved_notes: notes,
    })
}

pub(crate) fn copy_self_to_data_root(data_root: &Path, previous: Option<&InstallPathsConfig>) -> Result<(), String> {
    let current = std::env::current_exe().map_err(|e| format!("无法定位安装管理器：{e}"))?;
    let dest = data_root.join(SETUP_EXE_NAME);
    if current == dest { return Ok(()); }
    // 升级只替换路径配置中已经登记的管理器。中断后重试可复用内容一致的副本。
    let registered = previous.and_then(|cfg| cfg.installer_executable.as_deref())
        .is_some_and(|path| Path::new(path) == dest);
    if let Some(meta) = metadata(&dest)? {
        if !meta.is_file() || is_link(&meta) {
            return Err(format!("管理器路径不是普通文件：{}", dest.display()));
        }
        if !registered {
            if hash_matches(&dest, &crate::downloader::sha256_file(&current)?)? { return Ok(()); }
            return Err(format!("目标已有未登记的同名文件，未覆盖：{}", dest.display()));
        }
    }
    let tmp = tempfile::NamedTempFile::new_in(data_root).map_err(|e| format!("无法暂存管理器：{e}"))?
        .into_temp_path();
    fs::copy(current, &tmp).map_err(|e| format!("无法复制安装管理器：{e}"))?;
    let result = if registered { tmp.persist(&dest) } else { tmp.persist_noclobber(&dest) };
    result.map_err(|e| format!("无法更新管理器 {}：{}", dest.display(), e.error))
}

pub fn register_manager(version: &str, data_root: &Path) -> Result<(), String> {
    #[cfg(windows)]
    {
        let manager = data_root.join(SETUP_EXE_NAME);
        let dir = start_menu_dir();
        check_directory_chain(&dir)?;
        crate::registry::register(version, data_root, &manager)?;
        fs::create_dir_all(&dir).map_err(|e| format!("无法创建开始菜单目录：{e}"))?;
        crate::win_ui::create_shortcut(&dir.join(MANAGER_SHORTCUT), &manager, data_root)?;
    }
    Ok(())
}

pub fn remove_dir_robust(target: &Path) -> io::Result<()> {
    match fs::remove_dir_all(win_long_path(target)) {
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(()),
        other => other,
    }
}

fn format_eta(seconds: u64) -> String {
    match seconds {
        0..60 => format!("约剩余 {seconds} 秒"),
        60..3600 => format!("约剩余 {} 分 {} 秒", seconds / 60, seconds % 60),
        _ => format!("约剩余 {} 小时 {} 分", seconds / 3600, seconds % 3600 / 60),
    }
}

const MANAGER_SHORTCUT: &str = "AeLocalizer 模型与安装管理器.lnk";

fn start_menu_dir() -> PathBuf {
    crate::paths::default_roaming_appdata().join("Microsoft/Windows/Start Menu/Programs/AeLocalizer · 映")
}

pub fn remove_start_menu_shortcut() -> Result<(), String> {
    let dir = start_menu_dir();
    check_directory_chain(&dir)?;
    if let Err(e) = fs::remove_file(dir.join(MANAGER_SHORTCUT)) && e.kind() != io::ErrorKind::NotFound {
        return Err(format!("无法删除快捷方式：{e}"));
    }
    if let Err(e) = fs::remove_dir(dir)
        && !matches!(e.kind(), io::ErrorKind::NotFound | io::ErrorKind::DirectoryNotEmpty)
    {
        return Err(format!("无法移除开始菜单目录：{e}"));
    }
    Ok(())
}
