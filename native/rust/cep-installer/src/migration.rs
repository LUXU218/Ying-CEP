use crate::catalog::format_bytes;
use crate::downloader::TransferControl;
use crate::operations::{ProgressUpdate, copy_self_to_data_root, register_manager};
use crate::paths::{
    InstallPathsConfig, SETUP_EXE_NAME, check_directory_chain, is_link, load_install_paths, metadata, plain_directory,
    native_path, read_installed_records, win_long_path, write_install_paths,
};
use crate::validator::{check_target, paths_overlap};
use serde::Serialize;
use std::collections::HashSet;
use std::fs::{self, File};
use std::io::Read;
use std::path::{Path, PathBuf};
use std::time::SystemTime;

mod workspace;

// 整包把几套体积较大的运行库挂在扩展目录下。只接受清单对应的本地运行库，
// 解析出的源目录单独核对、只读复制，普通目录扫描仍拒绝所有其他链接。
pub fn bundled_libraries(config: &InstallPathsConfig, cep_dir: &Path) -> Result<Vec<(PathBuf, PathBuf)>, String> {
    let root = config.media_models_root_path();
    if root != cep_dir.join("runtime/media") || !cep_dir.join("CSXS/manifest.xml").is_file() {
        return Ok(Vec::new());
    }
    let mut libraries = Vec::new();
    for (id, marker) in [("asr", "audiocpp_cli.exe"), ("matte", "weights"),
                         ("matte-v2", "matanyone"), ("svfi", "upstream-interpolation")] {
        let entry = root.join(id);
        if !metadata(&entry)?.as_ref().is_some_and(is_link) { continue; }
        let target = native_path(&fs::canonicalize(&entry)
            .map_err(|e| format!("无法定位外接模型 {}：{e}", entry.display()))?);
        let manifest = root.join(format!("models.{id}.lock.json"));
        if target.parent().is_none() || target.to_string_lossy().starts_with(r"\\")
            || check_directory_chain(&target)? != Some(target.as_path())
            || !metadata(&manifest)?.is_some_and(|m| m.is_file() && !is_link(&m))
            || !metadata(&target.join(marker))?.is_some_and(|m| !is_link(&m))
            || config.roots().iter().any(|p| paths_overlap(p, &target))
            || libraries.iter().any(|(_, p): &(PathBuf, PathBuf)| paths_overlap(p, &target))
        {
            return Err(format!("外接运行库目录无法核实：{}", entry.display()));
        }
        libraries.push((entry, target));
    }
    Ok(libraries)
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MigrateOutcome {
    pub old_data_root: String,
    pub new_data_root: String,
    pub copied_files: u64,
    pub copied_bytes: u64,
    pub removed_old: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub registration_error: Option<String>,
}

impl MigrateOutcome {
    fn update_registration(&self, catalog_version: &str) -> Result<(), String> {
        crate::env_check::require_ae_closed()?;
        let root = Path::new(&self.new_data_root);
        let records = read_installed_records(root)?;
        let core = records.iter().find(|r| r.id == "core-cep");
        register_manager(core.map_or(catalog_version, |r| r.version.as_str()), root)
    }
}

struct Entry {
    source: PathBuf,
    destination: PathBuf,
    size: u64,
    modified: SystemTime,
    verified_destination: Option<(u64, SystemTime)>,
}

impl Entry {
    fn copy_if_missing(&self) -> Result<(), String> {
        let dst = &self.destination;
        if let Some(m) = metadata(dst)? {
            if m.is_file() && !is_link(&m) && m.len() == self.size { return Ok(()); }
            return Err(format!("目标已有不同文件或链接，未覆盖：{}", dst.display()));
        }
        // 复制中断后不能把半个模型留在正式文件名下。
        let tmp = tempfile::NamedTempFile::new_in(dst.parent().ok_or("目标文件没有父目录")?)
            .map_err(|e| format!("无法暂存 {}：{e}", dst.display()))?.into_temp_path();
        let written = fs::copy(&self.source, &tmp)
            .map_err(|e| format!("无法复制 {}：{e}", self.source.display()))?;
        if written != self.size { return Err(format!("复制期间源文件大小变化：{}", self.source.display())); }
        tmp.persist_noclobber(dst).map_err(|e| format!("无法保存 {}：{}", dst.display(), e.error))
    }

    fn fingerprint(path: &Path) -> Result<(u64, SystemTime), String> {
        let meta = metadata(path)?.filter(|m| m.is_file() && !is_link(m))
            .ok_or_else(|| format!("迁移期间文件被替换：{}", path.display()))?;
        let time = meta.modified().map_err(|e| format!("无法读取文件时间 {}：{e}", path.display()))?;
        Ok((meta.len(), time))
    }

    fn check_unchanged(&self) -> Result<(), String> {
        if Self::fingerprint(&self.source)? != (self.size, self.modified)
            || Some(Self::fingerprint(&self.destination)?) != self.verified_destination
        {
            return Err(format!("迁移期间文件发生变化，已保留原文件：{}", self.source.display()));
        }
        Ok(())
    }

    fn verify(&mut self, left: &mut [u8], right: &mut [u8], control: &TransferControl) -> Result<(), String> {
        let dst = &self.destination;
        let fingerprint = Self::fingerprint(dst)?;
        if fingerprint.0 != self.size { return Err(format!("迁移期间文件大小发生变化：{}", dst.display())); }
        let open = |p: &Path| File::open(p).map_err(|e| format!("无法打开 {}：{e}", p.display()));
        let (mut src_file, mut dst_file) = (open(&self.source)?, open(dst)?);
        let mut remaining = self.size;
        while remaining > 0 {
            control.wait_if_paused()?;
            let n = remaining.min(left.len() as u64) as usize;
            src_file.read_exact(&mut left[..n]).and_then(|_| dst_file.read_exact(&mut right[..n]))
                .map_err(|e| format!("读取迁移文件失败（{}）：{e}", dst.display()))?;
            if left[..n] != right[..n] {
                return Err(format!("同名文件内容不同，已保留两份文件，未切换目录：{}", dst.display()));
            }
            remaining -= n as u64;
        }
        self.verified_destination = Some(fingerprint);
        Ok(())
    }
}

#[derive(Default)]
struct Migration {
    files: Vec<Entry>,
    directories: Vec<(PathBuf, PathBuf)>,
    total_bytes: u64,
}

impl Migration {
    fn collect(&mut self, source: &Path, destination: &Path, control: &TransferControl,
               libraries: &[(PathBuf, PathBuf)]) -> Result<(), String> {
        if !plain_directory(source)? { return Ok(()); }
        let mut pending = vec![(source.to_owned(), destination.to_owned())];
        while let Some((src, dst)) = pending.pop() {
            control.wait_if_paused()?;
            plain_directory(&dst)?;
            for item in crate::paths::entries(&win_long_path(&src))? {
                let (entry, meta) = item?;
                let from = entry.path();
                let to = win_long_path(dst.join(entry.file_name()));
                if is_link(&meta) && src == source
                    && let Some((_, actual)) = libraries.iter().find(|(link, _)| *link == native_path(&from))
                {
                    pending.push((actual.clone(), to));
                    continue;
                }
                if is_link(&meta) || (!meta.is_file() && !meta.is_dir()) {
                    return Err(format!("迁移目录包含链接或特殊文件，未切换目录：{}", from.display()));
                }
                if meta.is_dir() {
                    pending.push((from, to));
                } else {
                    self.total_bytes = self.total_bytes.saturating_add(meta.len());
                    self.files.push(Entry {
                        source: from, destination: to, size: meta.len(), verified_destination: None,
                        modified: meta.modified().map_err(|e| format!("无法读取修改时间：{e}"))?,
                    });
                }
            }
            self.directories.push((src, dst));
        }
        Ok(())
    }

    fn protected_sources(&self, old: &InstallPathsConfig) -> Result<HashSet<PathBuf>, String> {
        use crate::paths::path_key;
        // AEP 仍可能使用旧绝对路径，分层成果和媒体成品在原位置保留。
        let mut protected = HashSet::from([path_key(&old.workspace_root_path().join("layers"))]);
        let jobs = win_long_path(old.media_cache_root_path().join("jobs"));
        let key = path_key(&jobs);
        let was_present = self.directories.iter().any(|(dir, _)| path_key(dir) == key);
        if !plain_directory(&jobs)? && !was_present { return Ok(protected); }
        for item in crate::paths::entries(&jobs)? {
            let (entry, meta) = item?;
            if is_link(&meta) { return Err(format!("旧任务目录包含链接：{}", entry.path().display())); }
            if !meta.is_dir() || !entry.file_name().to_str().is_some_and(|n| crate::paths::hex_id(n, 32)) {
                continue;
            }
            let job_dir = entry.path();
            let keep = match crate::storage::job_record(&job_dir) {
                Ok(job) => job.is_active() || crate::storage::has_protected_deliverables(&job),
                Err(err) => {
                    eprintln!("无法核验旧任务，已保留 {}：{err}", job_dir.display());
                    true
                }
            };
            if keep { protected.insert(path_key(&job_dir)); }
        }
        Ok(protected)
    }

    fn remove_sources(&self, config_file: &Path, protected: &HashSet<PathBuf>) -> bool {
        let mut complete = true;
        let is_protected_source = |path: &Path| {
            crate::paths::path_key(path).ancestors().any(|dir| protected.contains(dir))
        };
        // 仅删除本次核验过的文件。源目录中新写入的文件、未迁移的下载包及受保护媒体成品必须保留。
        for file in &self.files {
            if paths_overlap(&file.source, config_file) || is_protected_source(&file.source) {
                complete = false;
                continue;
            }
            if let Err(e) = file.check_unchanged().and_then(|_| {
                fs::remove_file(&file.source)
                    .map_err(|e| format!("无法删除旧文件 {}：{e}", file.source.display()))
            }) {
                eprintln!("{e}");
                complete = false;
            }
        }
        for (dir, _) in self.directories.iter().rev() {
            if is_protected_source(dir) {
                complete = false;
                continue;
            }
            if let Err(e) = fs::remove_dir(dir)
                && e.kind() != std::io::ErrorKind::NotFound
            {
                eprintln!("已保留原目录 {}：{e}", dir.display());
                complete = false;
            }
        }
        complete
    }
}

pub fn migrate_data_root(
    old_config: &InstallPathsConfig, new_data_root: &Path, cep_dir: &Path, config_file: &Path,
    remove_old: bool, skip_ae_running_check: bool, register_version: Option<&str>, control: &TransferControl,
    on_progress: impl FnMut(ProgressUpdate),
) -> Result<MigrateOutcome, String> {
    migrate_selected(old_config, new_data_root, cep_dir, config_file, false, remove_old,
        skip_ae_running_check, register_version, control, on_progress)
}

pub fn migrate_selected(
    old_config: &InstallPathsConfig, new_data_root: &Path, cep_dir: &Path, config_file: &Path,
    models_only: bool, remove_old: bool, skip_ae_running_check: bool, register_version: Option<&str>, control: &TransferControl,
    mut on_progress: impl FnMut(ProgressUpdate),
) -> Result<MigrateOutcome, String> {
    let _transaction = crate::paths::lock_installer(config_file)?;
    if !skip_ae_running_check { crate::env_check::require_ae_closed()?; }
    control.wait_if_paused()?;
    let previous = load_install_paths(config_file)?;
    if previous.as_ref().is_some_and(|cfg| cfg != old_config) {
        return Err("原路径配置已更改，请刷新后再迁移。".into());
    }
    let old_root = old_config.data_root_path();
    let libraries = bundled_libraries(old_config, cep_dir)?;
    let mut targets = old_config.roots().to_vec();
    targets.extend([cep_dir, config_file, new_data_root]);
    for (_, path) in &libraries {
        if paths_overlap(path, new_data_root) { return Err(format!("目标与外接模型目录重叠：{}", path.display())); }
        targets.push(path);
    }
    crate::env_check::require_inactive_paths(&targets)?;
    if paths_overlap(&old_root, new_data_root) || !plain_directory(&old_root)? {
        return Err("原数据目录不存在或与新目录重叠，请选择独立的数据目录。".into());
    }
    check_directory_chain(new_data_root)?;
    let mut plan = Migration::default();
    let managed = libraries.is_empty() && previous.is_some()
        && old_config.can_clean_migrated_sources(models_only, cep_dir);
    let sources = old_config.content_dirs().chain([(old_config.installed_registry_dir(), ".installed")]);
    for (source, name) in sources {
        if paths_overlap(&source, new_data_root) {
            return Err(format!("目标目录与原数据目录重叠：{}", source.display()));
        }
        if models_only && matches!(name, "workspace" | "cache") { continue; }
        check_directory_chain(&source)?;
        plan.collect(&source, &new_data_root.join(name), control, &libraries)?;
    }

    let required = plan.total_bytes.saturating_add(512 * 1024 * 1024);
    check_target(&new_data_root.to_string_lossy(), cep_dir, required, 0).ensure_valid()?;
    let manager = new_data_root.join(SETUP_EXE_NAME);
    let mut config = InstallPathsConfig::from_data_root(new_data_root, Some(&manager));
    if models_only {
        config.workspace_root = old_config.workspace_root.clone();
        config.media_cache_root = old_config.media_cache_root.clone();
    }
    for (dir, name) in config.content_dirs() {
        if models_only && matches!(name, "workspace" | "cache") { continue; }
        plain_directory(&dir)?;
        fs::create_dir_all(&dir).map_err(|e| format!("无法创建目录 {}：{e}", dir.display()))?;
    }
    for (_, dir) in &plan.directories {
        fs::create_dir_all(dir).map_err(|e| format!("无法创建迁移目录 {}：{e}", dir.display()))?;
    }
    let count = plan.files.len();
    let mut bytes = 0u64;
    for (idx, file) in plan.files.iter().enumerate() {
        control.wait_if_paused()?;
        file.copy_if_missing()?;
        bytes += file.size;
        if idx % 30 == 0 || idx + 1 == count {
            let fraction = 0.7 * bytes as f32 / plan.total_bytes.max(1) as f32;
            let detail = format!("已处理 {}/{count} 个文件（{} / {}）",
                idx + 1, format_bytes(bytes), format_bytes(plan.total_bytes));
            on_progress(ProgressUpdate::new(fraction, if models_only { "正在复制模型…" } else { "正在迁移模型与工作区…" }, detail));
        }
    }

    // 相同长度不代表内容相同。分块比较新旧文件，复用缓冲区以限制大模型的峰值内存。
    let mut left = vec![0; 1024 * 1024];
    let mut right = vec![0; left.len()];
    for (idx, file) in plan.files.iter_mut().enumerate() {
        control.wait_if_paused()?;
        if idx % 30 == 0 {
            let fraction = 0.7 + 0.29 * idx as f32 / count as f32;
            on_progress(ProgressUpdate::new(fraction, "正在核对迁移文件…", format!("正在核对第 {}/{count} 个文件", idx + 1)));
        }
        file.verify(&mut left, &mut right, control)?;
    }
    control.wait_if_paused()?;
    // 核验大模型耗时较长，前面已核验的文件可能在此期间被替换。
    for file in &plan.files {
        control.wait_if_paused()?;
        file.check_unchanged()?;
    }
    // 枚举失败时仍在旧盘，既不切换配置也不开始删除。
    let protected = (remove_old && managed).then(|| if models_only { Ok(HashSet::new()) } else { plan.protected_sources(old_config) }).transpose()
        .map_err(|e| format!("无法完整枚举旧任务，未切换目录或删除原文件：{e}"))?;
    copy_self_to_data_root(new_data_root, None)?;
    let switch = || {
        control.wait_if_paused()?;
        crate::env_check::require_inactive_paths(&targets)?;
        if load_install_paths(config_file)? != previous || bundled_libraries(old_config, cep_dir)? != libraries {
            return Err("迁移期间路径配置被其他程序更改，未切换目录。".into());
        }
        write_install_paths(config_file, &config)
    };
    if models_only {
        switch()?;
    } else {
        workspace::remap_and_switch(&mut plan.files, old_config, &config, control, switch)?;
    }
    let removed_old = protected.is_some_and(|paths| plan.remove_sources(config_file, &paths));
    let mut outcome = MigrateOutcome {
        old_data_root: old_config.data_root.clone(), new_data_root: config.data_root,
        copied_files: count as u64, copied_bytes: bytes, removed_old, registration_error: None,
    };
    if let Some(version) = register_version {
        outcome.registration_error = outcome.update_registration(version).err();
    }
    on_progress(ProgressUpdate::new(1.0, "换盘迁移完成", format!("已切换至新目录：{}", new_data_root.display())));
    Ok(outcome)
}
