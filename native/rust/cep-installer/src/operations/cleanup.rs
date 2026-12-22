use crate::catalog::PackageTarget;
use crate::paths::{InstallPathsConfig, InstalledPackageRecord, hex_id, is_link, metadata, nonempty_directory, plain_directory, win_long_path};
use crate::storage::{has_protected_deliverables, is_render_name, job_record};
use crate::paths::{InstalledFile, file_key};
use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::io::ErrorKind;
use std::path::Path;

pub(super) fn linked_root(path: &Path) -> Result<bool, String> {
    Ok(metadata(path)?.is_some_and(|m| is_link(&m)))
}

// 只沿实际枚举到的普通目录向下走。清单字符串仅用于匹配，不能作为删除路径。
fn clean(
    root: &Path,
    notes: &mut Vec<String>,
    owned: impl Fn(&Path, bool) -> Result<bool, String>,
) -> Result<(), String> {
    if linked_root(root)? {
        notes.push(format!("已保留链接：{}", root.display()));
        return Ok(());
    }
    if !plain_directory(root)? { return Ok(()); }
    let mut pending = vec![root.to_owned()];
    let mut directories = Vec::new();
    while let Some(dir) = pending.pop() {
        let long = win_long_path(&dir);
        plain_directory(&long)?;
        for item in crate::paths::entries(&long)? {
            let (entry, meta) = item?;
            let path = dir.join(entry.file_name());
            if is_link(&meta) || !(meta.is_file() || meta.is_dir()) {
                notes.push(format!("已保留链接或特殊文件：{}", path.display()));
                continue;
            }
            let relative = path.strip_prefix(root).map_err(|e| e.to_string())?;
            match owned(relative, meta.is_dir()) {
                Ok(true) if meta.is_dir() => pending.push(path),
                Ok(true) => fs::remove_file(win_long_path(&path))
                    .map_err(|e| format!("无法删除 {}：{e}", path.display()))?,
                Ok(false) => notes.push(format!("已保留未登记的文件或目录：{}", path.display())),
                Err(reason) => notes.push(format!("已保留 {}：{reason}", path.display())),
            }
        }
        directories.push(dir);
    }
    for dir in directories.into_iter().rev() {
        plain_directory(&win_long_path(&dir))?;
        match fs::remove_dir(win_long_path(&dir)) {
            Ok(()) => {}
            Err(e) if e.kind() == ErrorKind::DirectoryNotEmpty => {
                if dir == root { notes.push(format!("目录仍含未登记文件，已保留：{}", dir.display())); }
            }
            Err(e) => return Err(format!("无法移除目录 {}：{e}", dir.display())),
        }
    }
    Ok(())
}

// 多个记录指向同一文件时，任一外部来源、缺失摘要或摘要冲突都不能作为删除凭据。
fn ownership<'a>(
    records: impl Iterator<Item = &'a InstalledPackageRecord>,
) -> BTreeMap<(PackageTarget, String), Option<&'a InstalledFile>> {
    let mut files = BTreeMap::new();
    for record in records {
        for rel in &record.files {
            let key = file_key(rel);
            let info = record.file_info.get(&key);
            files.entry((record.target, key)).and_modify(|existing| {
                if *existing != info { *existing = None; }
            }).or_insert(info);
        }
    }
    files
}

fn verify_owned(path: &Path, file: Option<&InstalledFile>) -> Result<(), String> {
    let file = file.ok_or("缺少一致的安装文件摘要")?;
    if file.preexisting { return Err("安装前已存在的文件".into()); }
    if !crate::downloader::hash_matches(path, &file.sha256)? { return Err("文件在安装后被修改".into()); }
    Ok(())
}

// 升级和单包卸载都先扣除仍被引用的路径，只清理从旧记录中退出的受管文件。
pub(super) fn remove_recorded_files(
    cfg: &InstallPathsConfig, cep_dir: &Path, removing: &[&InstalledPackageRecord],
    remaining: &[&InstalledPackageRecord], notes: &mut Vec<String>,
) -> Result<(u64, u64), String> {
    let mut candidates = ownership(removing.iter().copied());
    for record in remaining {
        for rel in &record.files { candidates.remove(&(record.target, file_key(rel))); }
    }
    let (mut removed, mut bytes) = (0, 0u64);
    let mut prune = BTreeSet::new();
    for record in removing {
        let root = cfg.target_dir(record.target, cep_dir);
        let files: Vec<_> = record.files.iter()
            .filter(|rel| candidates.contains_key(&(record.target, file_key(rel)))).cloned().collect();
        if files.is_empty() { continue; }
        prune.extend(crate::package::package_directories(&root, &files)?);
        for rel in files {
            let Some(info) = candidates.remove(&(record.target, file_key(&rel))) else { continue };
            let full = win_long_path(root.join(rel));
            let Some(meta) = metadata(&full)? else { continue };
            if !meta.is_file() || is_link(&meta) {
                return Err(format!("不能按文件卸载链接或目录：{}", full.display()));
            }
            if let Err(reason) = verify_owned(&full, info) {
                notes.push(format!("已保留 {}：{reason}", full.display()));
                continue;
            }
            fs::remove_file(&full).map_err(|e| format!("无法删除组件文件 {}：{e}", full.display()))?;
            bytes = bytes.saturating_add(meta.len());
            removed += 1;
        }
    }
    for dir in prune.into_iter().rev() {
        match fs::remove_dir(win_long_path(&dir)) {
            Ok(()) => {}
            Err(e) if matches!(e.kind(), ErrorKind::DirectoryNotEmpty | ErrorKind::NotFound) => {}
            Err(e) => return Err(format!("无法清理空目录 {}：{e}", dir.display())),
        }
    }
    Ok((removed, bytes))
}

pub(super) fn managed_tree(
    root: &Path, target: PackageTarget, records: &[InstalledPackageRecord], notes: &mut Vec<String>,
) -> Result<(), String> {
    let files = ownership(records.iter().filter(|r| r.target == target));
    clean(root, notes, |rel, dir| {
        if dir { return Ok(true); }
        let Some(name) = rel.to_str() else { return Ok(false) };
        let Some(info) = files.get(&(target, file_key(name))) else { return Ok(false) };
        verify_owned(&win_long_path(root.join(rel)), *info)?;
        Ok(true)
    })
}

pub(super) fn manager_copy(cfg: &InstallPathsConfig, notes: &mut Vec<String>) -> Result<(), String> {
    let path = cfg.data_root_path().join(crate::paths::SETUP_EXE_NAME);
    if cfg.installer_executable.as_deref().map(Path::new) != Some(path.as_path()) { return Ok(()); }
    let current = std::env::current_exe().map_err(|e| format!("无法定位安装管理器：{e}"))?;
    let Some(meta) = metadata(&path)? else { return Ok(()) };
    if !meta.is_file() || is_link(&meta) || path == current {
        notes.push(format!("已保留链接、目录或正在运行的管理器：{}", path.display()));
        return Ok(());
    }
    if crate::downloader::sha256_file(&path)? != crate::downloader::sha256_file(&current)? {
        notes.push(format!("管理器副本内容不同，已保留：{}", path.display()));
        return Ok(());
    }
    fs::remove_file(&path).map_err(|e| format!("无法移除管理器副本 {}：{e}", path.display()))
}

pub(super) fn packages(
    cfg: &InstallPathsConfig,
    records: &[InstalledPackageRecord],
    notes: &mut Vec<String>,
) -> Result<(), String> {
    for (root, target) in [
        (cfg.models_root_path(), PackageTarget::ModelsRoot),
        (cfg.media_models_root_path(), PackageTarget::MediaModelsRoot),
    ] {
        managed_tree(&root, target, records, notes)?;
    }
    clean(&cfg.downloads_dir(), notes, |rel, dir| {
        let Some(name) = rel.to_str() else { return Ok(false) };
        let archive = name.strip_suffix(".part").unwrap_or(name);
        if !dir && crate::mam2::is_download(archive) { return Ok(true); }
        let package = archive.strip_prefix("aeloc-cep-").and_then(|s| s.split_once('-'));
        Ok(!dir && package.is_some_and(|(version, file)| {
            version.split('.').all(|n| n.parse::<u32>().is_ok())
                && (file == "core-cep.zxp" || file.strip_suffix(".zip").is_some_and(|id| {
                    id == "core-cep" || id.starts_with("pack-") || id.starts_with("runtime-")
                }))
        }))
    })?;
    let receipts: BTreeSet<_> = records.iter().map(|r| format!("{}.json", r.id)).collect();
    clean(&cfg.installed_registry_dir(), notes, |rel, dir| {
        Ok(!dir && rel.to_str().is_some_and(|name| receipts.contains(name)))
    })
}

fn instance_id(name: &str, len: usize) -> bool {
    name.split_once('-').is_some_and(|(pid, id)| {
        pid.parse::<u32>().is_ok_and(|p| p > 0) && hex_id(id, len)
    })
}

fn render_input(name: &str) -> bool {
    let name = name.to_ascii_lowercase();
    let Some((stem, ext)) = name.strip_prefix("input-").and_then(|s| s.split_once('.')) else {
        return false;
    };
    let digits = |s: &str| !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit());
    if let Some((input, frame)) = stem.split_once("-still-") {
        digits(input) && digits(frame) && matches!(ext, "png" | "tif" | "tiff")
    } else {
        digits(stem) && matches!(ext, "avi" | "mov" | "wav" | "aif" | "aiff" | "png" | "mp4" | "mxf")
    }
}

fn workspace_entry(rel: &Path, dir: bool) -> bool {
    let Some(path) = rel.to_str() else { return false };
    let parts: Vec<_> = path.split(std::path::MAIN_SEPARATOR).collect();
    match parts.as_slice() {
        ["workspace.json" | "ui-state.json" | "workspace-sync.json" | "ui-snapshot.json"
        | "library.json" | "snippets.json" | "param-notes.json" | "tutorials.json"] => !dir,
        [".lock" | "workspace.json.lock"] => true,
        ["workspace.json.lock" | ".lock", marker] => !dir && instance_id(
            marker.split_once(".released-").map_or(*marker, |(name, _)| name), 16),
        ["previews" | "thumbnails" | "renders" | "presets" | "backdrops"] => dir,
        [name] => !dir && name.starts_with("workspace.json."),
        ["renders", name] => is_render_name(name),
        ["renders", name, input] => !dir && is_render_name(name) && render_input(input),
        ["previews", key] if dir => hex_id(key, 64),
        ["previews", key, "video.webm"] => !dir && hex_id(key, 64),
        ["thumbnails", name] => !dir && name.split_once('.').is_some_and(|(key, ext)| {
            hex_id(key, 64) && matches!(ext, "jpg" | "png")
        }),
        ["backdrops", name] => !dir && name.split_once('.').is_some_and(|(id, ext)| {
            hex_id(id, 64) && matches!(ext, "png" | "jpg" | "jpeg" | "webp" | "mp4" | "webm")
        }),
        _ => false,
    }
}

pub(super) fn personal_data(cfg: &InstallPathsConfig, notes: &mut Vec<String>) -> Result<(), String> {
    let workspace = cfg.workspace_root_path();
    let reservations = workspace.join("render-reservations");
    clean(&workspace, notes, |rel, dir| {
        // 带预留记录的渲染输入由缓存清理核对任务引用和实际版本，卸载不能只按文件名删除。
        if dir && rel == Path::new("renders") && metadata(&reservations)?.is_some() {
            return Err("渲染输入仍需核对预留记录和任务引用".into());
        }
        // 默认预设目录由用户管理，连同子目录中的预设一起保留。空目录仍交给 clean 移除。
        if dir && rel == Path::new("presets") && nonempty_directory(&win_long_path(workspace.join(rel)))? {
            return Err("个人预设目录".into());
        }
        Ok(workspace_entry(rel, dir))
    })?;
    let cache = cfg.media_cache_root_path();
    clean(&cache, notes, |rel, dir| {
        let mut parts = rel.iter();
        let first = parts.next().and_then(|p| p.to_str());
        let second = parts.next();
        match (first, second) {
            (Some("jobs" | "registry" | "active-instances"), None) => Ok(dir),
            (Some("jobs"), Some(_)) => {
                // 在入栈前判断整个任务，避免先删除成品或运行中的中间文件。
                if parts.next().is_none() {
                    if !dir { return Ok(false) }
                    let job = job_record(&win_long_path(cache.join(rel)))?;
                    if job.is_active() { return Err("任务仍在排队或运行".into()); }
                    if has_protected_deliverables(&job) { return Err("成品任务可能仍被 AE 工程引用".into()); }
                }
                Ok(true)
            }
            (Some("registry" | "active-instances"), Some(name)) if !dir => {
                let Some(name) = name.to_str() else { return Ok(false) };
                let id = name.strip_prefix("revoked-").and_then(|s| s.strip_suffix(".json")).unwrap_or(name);
                Ok(instance_id(id, 32))
            }
            _ => Ok(false),
        }
    })
}
