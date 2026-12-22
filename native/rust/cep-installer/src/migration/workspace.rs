use super::Entry;
use crate::downloader::TransferControl;
use crate::paths::{
    InstallPathsConfig, check_directory_chain, hex_id, is_link, metadata, native_path, read_json, win_long_path,
    write_atomically, write_json_atomically,
};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::fs;
use std::path::{Component, Path, PathBuf};

fn normalize(value: &str) -> String {
    if cfg!(windows) { value.to_lowercase() } else { value.to_owned() }
}

fn is_known_library_asset(path: &Path) -> bool {
    let Some(ext) = path.extension().and_then(|s| s.to_str()) else { return false };
    matches!(
        ext.to_ascii_lowercase().as_str(),
        "mp4" | "mov" | "avi" | "mkv" | "webm" | "mxf" | "wmv" | "flv" | "m4v" | "ts"
            | "png" | "jpg" | "jpeg" | "webp" | "gif" | "bmp" | "tif" | "tiff" | "psd" | "svg" | "tga" | "exr"
            | "mp3" | "wav" | "aac" | "flac" | "ogg" | "m4a" | "aif" | "aiff"
            | "aelocpreset" | "ffx"
    )
}

fn is_render_reservation_file(path: &Path, reservations: &Path) -> bool {
    let path = native_path(path);
    let Some(relative) = relative_to(&path, reservations) else { return false };
    let mut parts = relative.iter();
    let Some(name) = parts.next().and_then(|s| s.to_str()) else { return false };
    parts.next().is_none()
        && name.strip_suffix(".json").is_some_and(crate::storage::is_render_name)
}

fn refresh_render_reservation(
    state: &mut Value, record_path: &Path, old_renders: &Path, new_renders: &Path,
) -> Result<(), String> {
    use crate::render::{directory_id, file_version, slot};
    let stem = record_path.file_stem().ok_or("预留记录缺少渲染目录名")?;
    let source = old_renders.join(stem);
    let destination = new_renders.join(stem);
    if !crate::paths::plain_directory(&source)? || !crate::paths::plain_directory(&destination)? {
        return Ok(());
    }
    // 只迁移原来就匹配的身份，避免给用户替换过的文件重新签发可清理的版本。
    if state["directoryId"] != directory_id(&source)? {
        eprintln!("原渲染目录身份不符，保留原始预留记录：{}", source.display());
        return Ok(());
    }
    let expected: Vec<String> = serde_json::from_value(state["expected"].clone())
        .map_err(|e| format!("渲染预留槽位无效 {}：{e}", record_path.display()))?;
    let released = state.get_mut("released").and_then(Value::as_array_mut).ok_or("渲染释放记录无效")?;
    for item in released {
        let name = item["name"].as_str().filter(|name| slot(name, &expected).is_some())
            .ok_or("渲染释放文件名与预留槽位不符")?;
        let old = source.join(name);
        let new = destination.join(name);
        if metadata(&win_long_path(&old))?.is_some_and(|m| m.is_file() && !is_link(&m))
            && item["version"] == file_version(&old)?
        {
            item["version"] = Value::String(file_version(&new)?);
        } else {
            eprintln!("渲染文件已变化，保留原始版本记录：{}", old.display());
        }
    }
    state["directoryId"] = Value::String(directory_id(&destination)?);
    Ok(())
}

fn asset_id(path: &str) -> String {
    hex::encode(Sha256::digest(normalize(path).as_bytes()))
}

fn relative_to<'a>(path: &'a Path, root: &Path) -> Option<&'a Path> {
    let mut parts = path.components();
    for component in root.components() {
        if normalize(parts.next()?.as_os_str().to_str()?) != normalize(component.as_os_str().to_str()?) {
            return None;
        }
    }
    Some(parts.as_path())
}

fn map_path<'a>(path: &Path, roots: impl IntoIterator<Item = &'a (PathBuf, PathBuf)>) -> Result<Option<PathBuf>, String> {
    for (old, new) in roots {
        let Some(relative) = relative_to(path, old) else { continue };
        if relative.components().any(|p| !matches!(p, Component::Normal(_))) {
            return Err(format!("workspace.json 包含越界路径：{}", path.display()));
        }
        let mut target = new.clone();
        target.extend(relative.components());
        return Ok(Some(target));
    }
    Ok(None)
}

struct Roots {
    workspace: (PathBuf, PathBuf),
    data: (PathBuf, PathBuf),
}

impl Roots {
    fn remap(&self, value: &mut Value, file: bool) -> Result<Option<(String, String)>, String> {
        let Value::String(text) = value else { return Ok(None) };
        let source = native_path(Path::new(text));
        let Some(mut target) = map_path(&source, [&self.workspace, &self.data])? else { return Ok(None) };
        if file {
            check_directory_chain(target.parent().ok_or("工作区文件缺少父目录")?)?;
            if !metadata(&win_long_path(&target))?.is_some_and(|m| m.is_file() && !is_link(&m)) {
                return Err(format!("workspace.json 引用的文件不可用：{}", target.display()));
            }
            #[cfg(windows)]
            {
                // 旧配置可能混用大小写，写回磁盘上实际的文件名。
                let real = fs::canonicalize(win_long_path(&target))
                    .map_err(|e| format!("无法解析工作区目标 {}：{e}", target.display()))?;
                target = native_path(&real);
            }
        }
        let mapped = target.into_os_string().into_string().map_err(|_| "迁移目标路径编码无效")?;
        let original = std::mem::replace(text, mapped);
        Ok(Some((original, text.clone())))
    }

    fn update(&self, state: &mut Value, files: &[Entry]) -> Result<(), String> {
        let object = state.as_object_mut().ok_or("workspace.json 顶层必须是对象")?;
        let mut ids = BTreeMap::new();
        if let Some(paths) = object.get_mut("paths").and_then(Value::as_array_mut) {
            for item in paths {
                if let Some((old, new)) = self.remap(item, true)? {
                    ids.insert(asset_id(&old), asset_id(&new));
                }
            }
        }
        if let Some(directory) = object.get_mut("directory") { self.remap(directory, false)?; }
        if let Some(dirs) = object.get_mut("directories").and_then(Value::as_object_mut) {
            for dir in dirs.values_mut() {
                self.remap(dir, false)?;
            }
        }
        if let Some(lists) = object.get_mut("folderLists").and_then(Value::as_object_mut) {
            for list in lists.values_mut().filter_map(Value::as_array_mut) {
                for dir in list {
                    self.remap(dir, false)?;
                }
            }
        }
        let Some(metadata) = object.get_mut("metadata").and_then(Value::as_object_mut) else {
            return Ok(());
        };
        // 目录扫描得到的预设与普通素材不一定在 paths 中。遍历本次核验的工作区与数据盘媒体文件，统一迁移元数据 ID。
        for entry in files {
            if !is_known_library_asset(&entry.destination) { continue; }
            let new = native_path(&entry.destination);
            let old_opt = relative_to(&new, &self.workspace.1)
                .map(|rel| self.workspace.0.join(rel))
                .or_else(|| relative_to(&new, &self.data.1).map(|rel| self.data.0.join(rel)));
            if let Some(old) = old_opt {
                ids.insert(
                    asset_id(old.to_str().ok_or("原素材路径编码无效")?),
                    asset_id(new.to_str().ok_or("新素材路径编码无效")?),
                );
            }
        }
        for entry in metadata.values_mut() {
            for field in ["presetVideoPath", "presetImagePath"] {
                if let Some(path) = entry.get_mut(field) { self.remap(path, true)?; }
            }
            for field in ["samplePath", "backgroundPath"] {
                if let Some(path) = entry.get_mut(field) { self.remap(path, false)?; }
            }
        }
        for (old, new) in ids {
            if old != new && let Some(entry) = metadata.remove(&old) {
                if metadata.contains_key(&new) {
                    return Err(format!("workspace.json 中新旧素材的元数据冲突，未覆盖：{new}"));
                }
                metadata.insert(new, entry);
            }
        }
        Ok(())
    }
}

fn is_job_file(path: &Path, jobs: &Path) -> bool {
    if !path.file_name().is_some_and(|name| name.eq_ignore_ascii_case("job.json")) { return false; }
    let path = native_path(path);
    let Some(relative) = relative_to(&path, jobs) else { return false };
    let mut parts = relative.iter();
    parts.next().and_then(|s| s.to_str()).is_some_and(|id| hex_id(id, 32)) && parts.count() == 1
}

fn remap_job_paths(value: &mut Value, roots: &[(PathBuf, PathBuf)], is_path: bool) -> Result<(), String> {
    match value {
        // 嵌套数组沿用容器的含义。对象按字段重新判断，避免把字幕、名称和错误信息当作路径。
        Value::Object(fields) => fields.iter_mut().try_for_each(|(key, field)| {
            let path_field = matches!(key.as_str(),
                "path" | "file" | "sourcePath" | "previewPath" | "originalPreviewPath" | "outputPath"
                | "originalPath" | "enhancedPath" | "samplePath" | "backgroundPath"
                | "presetVideoPath" | "presetImagePath" | "paths" | "files" | "inputs" | "results"
                | "artifacts" | "thumbnails" | "matteSequence" | "history"
            );
            remap_job_paths(field, roots, path_field)
        }),
        Value::Array(items) => items.iter_mut().try_for_each(|item| remap_job_paths(item, roots, is_path)),
        Value::String(text) if is_path && Path::new(text.as_str()).is_absolute() => {
            // 历史任务允许引用已清理的临时文件，含上级目录的原始路径原样保留。
            let path = native_path(Path::new(text.as_str()));
            if !path.components().any(|c| c == Component::ParentDir)
                && let Some(target) = map_path(&path, roots)?
            {
                *text = target.into_os_string().into_string().map_err(|_| "迁移目标路径编码无效")?;
            }
            Ok(())
        }
        _ => Ok(()),
    }
}

pub(super) fn remap_and_switch(
    files: &mut [Entry],
    old: &InstallPathsConfig,
    new: &InstallPathsConfig,
    control: &TransferControl,
    switch: impl FnOnce() -> Result<(), String>,
) -> Result<(), String> {
    let roots = Roots {
        workspace: (native_path(&old.workspace_root_path()), native_path(&new.workspace_root_path())),
        data: (native_path(&old.data_root_path()), native_path(&new.data_root_path())),
    };
    let workspace = win_long_path(roots.workspace.1.join("workspace.json"));
    if !files.iter().any(|entry| entry.destination == workspace) && metadata(&workspace)?.is_some() {
        return Err(format!("目标已有未参与迁移的工作区，未切换目录：{}", workspace.display()));
    }
    // 与复制计划使用相同的四个目录。自定义目录嵌套时优先匹配更具体的路径。
    let jobs = native_path(&new.media_cache_root_path()).join("jobs");
    let reservations = roots.workspace.1.join("render-reservations");
    let old_renders = roots.workspace.0.join("renders");
    let renders_dir = roots.workspace.1.join("renders");
    let mut job_roots: Vec<_> = old.content_dirs()
        .map(|(source, name)| (native_path(&source), roots.data.1.join(name))).collect();
    job_roots.sort_by_key(|(path, _)| std::cmp::Reverse(path.components().count()));

    let mut rewritten = Vec::new();
    let result = (|| {
        for index in 0..files.len() {
            let path = &files[index].destination;
            let is_ws = path == &workspace;
            let is_job = !is_ws && is_job_file(path, &jobs);
            let is_reservation = !is_ws && !is_job && is_render_reservation_file(path, &reservations);
            if !is_ws && !is_job && !is_reservation { continue; }
            control.wait_if_paused()?;
            files[index].check_unchanged()?;
            let parsed: Value = read_json(path)?;
            let mut state = parsed.clone();
            if is_ws {
                roots.update(&mut state, files)?;
            } else if is_job {
                remap_job_paths(&mut state, &job_roots, false)?;
            } else {
                refresh_render_reservation(&mut state, path, &old_renders, &renders_dir)?;
            }
            files[index].check_unchanged()?;
            if state == parsed { continue; }
            write_json_atomically(path, &state)?;
            // 仅更新目标指纹，清理旧盘时仍按复制前的大小和修改时间检查源文件。
            let fingerprint = Entry::fingerprint(path)?;
            files[index].verified_destination = Some(fingerprint);
            rewritten.push(index);
        }
        for &index in &rewritten {
            files[index].check_unchanged()?;
        }
        switch()
    })();

    if let Err(mut error) = result {
        // 从仍经核验的源文件恢复，避免把所有历史任务的原文同时留在内存里。
        for index in rewritten.into_iter().rev() {
            let entry = &files[index];
            let rollback = entry.check_unchanged().and_then(|_| {
                let original = fs::read(&entry.source).map_err(|e| e.to_string())?;
                entry.check_unchanged()?;
                write_atomically(&entry.destination, &original)
            });
            if let Err(e) = rollback {
                error.push_str(&format!("；恢复新盘副本失败 {}：{e}", entry.destination.display()));
            }
        }
        return Err(error);
    }
    Ok(())
}
