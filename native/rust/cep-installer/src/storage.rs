use crate::operations::remove_dir_robust;
use crate::paths::{
    InstallPathsConfig, check_directory_chain, entries, is_link, metadata, path_key, plain_directory, read_json, win_long_path,
};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::HashSet;
use std::collections::hash_map::RandomState;
use std::hash::BuildHasher;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};
use std::{fs, io};

#[derive(Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StorageBreakdown {
    pub models_bytes: u64,
    pub media_models_bytes: u64,
    pub workspace_bytes: u64,
    pub cache_bytes: u64,
    pub downloads_bytes: u64,
    pub total_bytes: u64,
    pub partial: bool,
}

#[derive(Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ClearCacheOutcome {
    pub freed_bytes: u64,
    pub removed_items: u64,
    pub skipped_active_jobs: u64,
    pub preserved_output_jobs: usize,
    pub skipped_items: u64,
}

// Windows 枚举时已带有文件大小。直接使用 DirEntry 的元数据，避免给每个文件额外发一次查询。
fn measure(root: &Path, workspace: bool, for_deletion: bool) -> Result<(u64, u64), String> {
    if check_directory_chain(root)? != Some(root) { return Ok((0, 0)); }
    let protected = if workspace { protected_paths(root)? } else { HashSet::new() };
    let mut totals = [0u64; 2];
    let root = win_long_path(root);
    let previews = root.join("previews");
    let mut pending = vec![(root.clone(), false)];
    while let Some((dir, cache)) = pending.pop() {
        for item in entries(&dir)? {
            let (entry, meta) = item?;
            if is_link(&meta) {
                if for_deletion { return Err(format!("目录包含链接 {}", entry.path().display())); }
                continue;
            }
            let cache = cache && !(workspace && keep_preview(&protected, &entry.path(), dir == previews));
            if meta.is_dir() {
                let top = workspace && dir == root
                    && matches!(entry.file_name().to_str(), Some("previews" | "thumbnails" | "renders"));
                pending.push((entry.path(), cache || top));
            } else if meta.is_file() {
                totals[cache as usize] += meta.len();
            }
        }
    }
    Ok((totals[0], totals[1]))
}

pub fn library_bytes(path: &Path) -> Result<u64, String> {
    measure(path, false, true).map(|(bytes, _)| bytes)
}

pub fn compute_storage_breakdown(config: &InstallPathsConfig) -> StorageBreakdown {
    let mut partial = false;
    let mut usage = |path: &Path, workspace| match measure(path, workspace, false) {
        Ok(total) => total,
        Err(err) => {
            eprintln!("{err}");
            partial = true;
            (0, 0)
        }
    };
    let models_bytes = usage(&config.models_root_path(), false).0;
    let media_models_bytes = usage(&config.media_models_root_path(), false).0;
    let (workspace_bytes, workspace_cache) = usage(&config.workspace_root_path(), true);
    let jobs = usage(&config.media_cache_root_path().join("jobs"), false).0;
    let downloads_bytes = usage(&config.downloads_dir(), false).0;
    let cache_bytes = workspace_cache + jobs;
    StorageBreakdown {
        models_bytes, media_models_bytes, workspace_bytes, cache_bytes, downloads_bytes, partial,
        total_bytes: models_bytes + media_models_bytes + workspace_bytes + cache_bytes + downloads_bytes,
    }
}

#[derive(Deserialize)]
pub(crate) struct JobRecord {
    id: Option<String>,
    state: String,
    kind: Option<String>,
    #[serde(default, rename = "deliveredToAe")]
    delivered_to_ae: bool,
    error: Option<Value>,
    options: Option<Value>,
    inputs: Option<Vec<Value>>,
    results: Option<Vec<Value>>,
}

impl JobRecord {
    pub(crate) fn is_active(&self) -> bool {
        matches!(self.state.as_str(), "queued" | "running")
    }
}

pub(crate) fn has_protected_deliverables(job: &JobRecord) -> bool {
    let store_failed = job.state == "failed"
        && job.error.as_ref().and_then(|e| e["code"].as_str()) == Some("job_store_failed");
    if job.state != "completed" && !store_failed { return false; }
    if job.delivered_to_ae { return true; }
    if !matches!(job.kind.as_deref(), Some("matte" | "enhance" | "audio" | "quickExport" | "sceneExport"))
        || job.options.as_ref().is_some_and(|o| {
            o["preview"] == true || o["pickFrame"] == true || o["deduplicate"] == "review"
        })
    {
        return false;
    }
    job.results.iter().flatten().any(|result| {
        result["artifacts"].as_array().is_some_and(|artifacts| {
            artifacts.iter().any(|a| a.is_object() && a["mediaType"] != "srt")
        })
    })
}

fn collect_input_renders(job: &JobRecord, active_renders: &mut HashSet<PathBuf>) {
    for input in job.inputs.iter().flatten() {
        let Some(file) = input["path"].as_str() else { continue };
        let path = path_key(Path::new(file));
        active_renders.extend(path.ancestors().filter(|dir| {
            dir.file_name().and_then(|s| s.to_str()).is_some_and(is_render_name)
        }).map(Path::to_owned));
    }
}

fn keeps_render_inputs(job: &JobRecord) -> bool {
    if job.state != "completed" { return false; }
    if job.options.as_ref().is_some_and(|o| o["pickFrame"] == true) { return true; }
    if job.kind.as_deref() == Some("matte") && !job.options.as_ref().is_some_and(|o| o["preview"] == true) {
        return job.results.iter().flatten().any(|result| {
            result["artifacts"].as_array().is_some_and(|artifacts| {
                artifacts.iter().any(|a| {
                    a["mediaType"] == "sequence"
                        && a["path"].as_str().is_some_and(|p| Path::new(p).is_file())
                })
            })
        });
    }
    false
}

pub(crate) fn is_render_name(name: &str) -> bool {
    name.strip_prefix("ae-").is_some_and(|suffix| {
        suffix.len() == 6 && suffix.bytes().all(|b| b.is_ascii_alphanumeric())
    })
}

pub(crate) fn job_record(path: &Path) -> Result<JobRecord, String> {
    let name = path.file_name().and_then(|s| s.to_str()).ok_or("任务目录名无效")?;
    if !crate::paths::hex_id(name, 32) { return Err("不是媒体任务目录".into()); }
    let record = path.join("job.json");
    if !metadata(&record)?.is_some_and(|m| m.is_file() && !is_link(&m)) {
        return Err("任务记录不是普通文件".into());
    }
    let job: JobRecord = read_json(&record)?;
    // 旧记录只有 state 字段。带有 id 的记录必须与目录相符。
    if job.id.as_deref().is_some_and(|id| id != name) { return Err("任务记录与目录不符".into()); }
    match job.state.as_str() {
        "queued" | "running" | "completed" | "failed" | "canceled" => Ok(job),
        _ => Err("任务状态未确认".into()),
    }
}

fn preserve_job(
    path: &Path,
    active_renders: &mut HashSet<PathBuf>,
    outcome: &mut ClearCacheOutcome,
) -> Result<bool, String> {
    let job = job_record(path)?;
    if !job.is_active() {
        let keep = has_protected_deliverables(&job);
        if keep || keeps_render_inputs(&job) {
            collect_input_renders(&job, active_renders);
        }
        outcome.preserved_output_jobs += usize::from(keep);
        return Ok(keep);
    }
    outcome.skipped_active_jobs += 1;
    collect_input_renders(&job, active_renders);
    Ok(true)
}

#[derive(Clone, Copy)]
enum CacheKind {
    Preview,
    Render,
    Job,
}

fn clear_entry(
    entry: &fs::DirEntry,
    kind: CacheKind,
    reservations_dir: &Path,
    active_renders: &mut HashSet<PathBuf>,
    outcome: &mut ClearCacheOutcome,
) -> Result<(), String> {
    let path = entry.path();
    let is_job = matches!(kind, CacheKind::Job);
    let meta = entry.metadata().map_err(|e| e.to_string())?;
    if is_link(&meta) || (is_job && !meta.is_dir()) { return Err("保留链接或非任务目录".into()); }
    if matches!(kind, CacheKind::Render) {
        if !meta.is_dir() || !entry.file_name().to_str().is_some_and(is_render_name) {
            return Err("非 AE 临时渲染目录".into());
        }
        if active_renders.contains(&path_key(&path)) { return Err("活动或受保护任务仍在使用渲染输入".into()); }
        crate::render::clear(&path, reservations_dir, &mut outcome.freed_bytes)?;
        outcome.removed_items += 1;
        return Ok(());
    }
    if is_job && preserve_job(&path, active_renders, outcome)? { return Ok(()); }
    let bytes = if meta.is_dir() {
        let size = measure(&path, false, true)?.0;
        // 遍历大任务时其他面板可能已重启任务，删除前再确认状态。
        if is_job && preserve_job(&path, active_renders, outcome)? { return Ok(()); }
        remove_dir_robust(&path).map_err(|e| e.to_string())?;
        size
    } else if meta.is_file() {
        fs::remove_file(&path).map_err(|e| e.to_string())?;
        meta.len()
    } else {
        return Err("保留特殊文件".into());
    };
    outcome.freed_bytes += bytes;
    outcome.removed_items += 1;
    Ok(())
}

struct WorkspaceLock {
    directory: PathBuf,
    marker: PathBuf,
}

impl WorkspaceLock {
    fn acquire(workspace: &Path) -> io::Result<Option<Self>> {
        let directory = win_long_path(workspace.join("workspace.json.lock"));
        // CEP 会回收空锁目录。先写入 PID 和 16 位十六进制标记，再一次性发布目录。
        let mut staged = tempfile::tempdir_in(win_long_path(workspace))?;
        let pid = std::process::id();
        let token = format!("{:016x}", RandomState::new().hash_one(staged.path()));
        let name = format!("{pid}-{token}");
        let proof = serde_json::json!({"pid": pid, "lockToken": token});
        fs::write(staged.path().join(&name), proof.to_string())?;
        let deadline = Instant::now() + Duration::from_millis(300);
        let lock_present = || metadata(&directory).map(|m| m.is_some()).map_err(io::Error::other);
        while Instant::now() < deadline {
            if !lock_present()? {
                match fs::rename(staged.path(), &directory) {
                    Ok(()) => {
                        staged.disable_cleanup(true);
                        return Ok(Some(Self { marker: directory.join(name), directory }));
                    }
                    Err(e) if !lock_present()? => return Err(e),
                    Err(_) => {} // 其他写入者先发布了锁，继续等待。
                }
            }
            let remaining = deadline.saturating_duration_since(Instant::now());
            std::thread::sleep(remaining.min(Duration::from_millis(20)));
        }
        Ok(None)
    }
}

impl Drop for WorkspaceLock {
    fn drop(&mut self) {
        // 标记不在原位时不能删除同名的新锁，也不能递归删除其他写入者的文件。
        if let Err(e) = fs::remove_file(&self.marker).and_then(|_| fs::remove_dir(&self.directory)) {
            eprintln!("无法释放工作区锁 {}：{e}", self.directory.display());
        }
    }
}

fn keep_preview(protected: &HashSet<PathBuf>, path: &Path, preview: bool) -> bool {
    if !protected.is_empty() && protected.contains(&path_key(path)) { return true; }
    preview && path.file_name().and_then(|s| s.to_str()).is_some_and(|s| {
        let name = s.to_ascii_lowercase();
        name.starts_with("preset-") && [".webm", ".mp4", ".png"].iter().any(|ext| name.ends_with(ext))
    })
}

// 旧预览与转码缓存混放。保护引用文件及其父目录，避免递归删除共享文件。
fn protected_paths(workspace: &Path) -> Result<HashSet<PathBuf>, String> {
    let file = win_long_path(workspace.join("workspace.json"));
    let Some(meta) = metadata(&file)? else { return Ok(HashSet::new()) };
    if !meta.is_file() || is_link(&meta) { return Err(format!("工作区配置不是普通文件：{}", file.display())); }
    let state: Value = read_json(&file)?;
    let mut keep = HashSet::new();
    let registered = state["paths"].as_array().into_iter().flatten();
    let media = state["metadata"].as_object().into_iter().flat_map(|map| map.values())
        .flat_map(|row| [&row["presetVideoPath"], &row["presetImagePath"], &row["samplePath"], &row["backgroundPath"]]);
    for path in registered.chain(media).filter_map(Value::as_str) {
        keep.extend(Path::new(path).ancestors().map(path_key));
    }
    Ok(keep)
}

pub fn clear_cache(config: &InstallPathsConfig) -> Result<ClearCacheOutcome, String> {
    let mut outcome = ClearCacheOutcome::default();
    let workspace = config.workspace_root_path();
    let mut active_renders = HashSet::new();
    // 两次任务状态检查都可能发现活动输入，待任务目录扫描完再清理渲染目录。
    let roots = [
        (config.media_cache_root_path().join("jobs"), CacheKind::Job),
        (workspace.join("renders"), CacheKind::Render),
        (workspace.join("thumbnails"), CacheKind::Preview),
        (workspace.join("previews"), CacheKind::Preview),
    ];
    for (dir, _) in &roots { check_directory_chain(dir)?; }
    let _lock = if plain_directory(&win_long_path(&workspace))? {
        match WorkspaceLock::acquire(&workspace).map_err(|e| format!("无法锁定工作区：{e}"))? {
            Some(lock) => Some(lock),
            None => {
                eprintln!("工作区正忙，已跳过缓存清理。");
                outcome.skipped_items += 1;
                return Ok(outcome);
            }
        }
    } else {
        None
    };
    let protected = protected_paths(&workspace)?;
    let previews = workspace.join("previews");
    let reservations = workspace.join("render-reservations");
    let mut unknown_inputs = false;
    for (dir, kind) in roots {
        let entries = match fs::read_dir(&dir) {
            Ok(entries) => entries,
            Err(e) if e.kind() == io::ErrorKind::NotFound => continue,
            Err(e) => return Err(format!("无法读取缓存目录 {}：{e}", dir.display())),
        };
        for result in entries {
            let entry = result.map_err(|e| format!("无法枚举缓存目录 {}：{e}", dir.display()))?;
            if keep_preview(&protected, &entry.path(), dir == previews) {
                if matches!(kind, CacheKind::Job) {
                    unknown_inputs = true;
                    outcome.skipped_items += 1;
                } else if matches!(kind, CacheKind::Render) {
                    outcome.skipped_items += 1;
                }
                continue;
            }
            // 缺少任一任务的输入清单时，无法排除跨任务复用，保留本次全部渲染输入。
            if matches!(kind, CacheKind::Render) && unknown_inputs {
                outcome.skipped_items += 1;
                continue;
            }
            if let Err(e) = clear_entry(&entry, kind, &reservations, &mut active_renders, &mut outcome) {
                if matches!(kind, CacheKind::Job) { unknown_inputs = true; }
                eprintln!("已保留 {}：{e}", entry.path().display());
                outcome.skipped_items += 1;
            }
        }
    }
    Ok(outcome)
}
