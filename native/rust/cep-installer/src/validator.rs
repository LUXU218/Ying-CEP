use crate::catalog::format_bytes;
use crate::env_check::{query_volume_info, volume_root_for};
use serde::Serialize;
use std::path::{Path, PathBuf};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum IssueSeverity {
    Error,
    Warning,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ValidationIssue {
    pub code: &'static str,
    pub severity: IssueSeverity,
    pub message: String,
}

#[derive(Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PathValidationResult {
    pub ok: bool,
    pub normalized_path: String,
    pub volume_root: Option<String>,
    pub file_system: Option<String>,
    pub free_bytes: Option<u64>,
    pub required_bytes: u64,
    pub cep_free_bytes: Option<u64>,
    pub cep_required_bytes: u64,
    pub issues: Vec<ValidationIssue>,
    pub suggested_short_path: Option<String>,
}

#[derive(Debug, Clone)]
pub struct VolumeSnapshot {
    pub file_system: String,
    pub free_bytes: u64,
}

impl PathValidationResult {
    fn error(&mut self, code: &'static str, message: impl Into<String>) {
        self.ok = false;
        self.issues.push(ValidationIssue { code, severity: IssueSeverity::Error, message: message.into() });
    }

    pub fn ensure_valid(&self) -> Result<(), String> {
        match self.issues.iter().find(|i| i.severity == IssueSeverity::Error) {
            Some(issue) => Err(issue.message.clone()),
            None => Ok(()),
        }
    }
}

pub fn check_target(input: &str, cep: &Path, data_bytes: u64, cep_bytes: u64) -> PathValidationResult {
    validate_target_path(input, cep, data_bytes, cep_bytes, None, None, false)
}

fn volume(path: &Path) -> Option<VolumeSnapshot> {
    query_volume_info(path).map(|(_, file_system, _, free_bytes)| VolumeSnapshot { file_system, free_bytes })
}

pub fn validate_target_path(
    raw_input: &str, cep_dir: &Path, required_bytes: u64, cep_required_bytes: u64,
    data_volume: Option<VolumeSnapshot>, cep_volume: Option<VolumeSnapshot>, skip_write_probe: bool,
) -> PathValidationResult {
    let input = raw_input.trim();
    let path = Path::new(input);
    let volume_root = volume_root_for(path);
    let same_drive = volume_root.is_some() && volume_root == volume_root_for(cep_dir);
    let mut result = PathValidationResult {
        ok: true, normalized_path: input.into(), required_bytes, cep_required_bytes,
        suggested_short_path: volume_root.as_ref().map(|r| format!("{r}AeLocalizerData")),
        volume_root, ..Default::default()
    };
    if input.is_empty() {
        result.error("empty_path", "请选择模型与缓存存放文件夹。");
        return result;
    }
    if input.contains('\0') { result.error("invalid_chars", "路径包含非法控制字符，请重新选择目录。"); }
    if !path.is_absolute() { result.error("not_absolute", r"请填写完整盘符路径，例如 D:\AeLocalizerData。"); }
    if result.volume_root.as_ref().is_some_and(|root| clean_str(path) == clean_str(Path::new(root))) {
        result.error("drive_root_disallowed", "不能直接安装到磁盘根目录，请选择独立文件夹。");
    }
    if let Some(reason) = check_forbidden_overlap(path, cep_dir) { result.error("path_overlap", reason); }

    if let Some(vol) = data_volume.or_else(|| volume(path)) {
        result.free_bytes = Some(vol.free_bytes);
        if crate::env_check::is_fat(&vol.file_system) {
            result.error("fat32_unsupported", "FAT32 单文件上限为 4 GB，无法存放 AI 大模型，请改选 NTFS 或 exFAT 分区。");
        }
        result.file_system = Some(vol.file_system);
        let needed = if same_drive { required_bytes.saturating_add(cep_required_bytes) } else { required_bytes };
        if vol.free_bytes < needed {
            result.error("insufficient_space", format!(
                "目标盘剩余 {}，至少需要 {}（含下载暂存与解压缓冲，还差 {}）。请换盘或取消部分模型。",
                format_bytes(vol.free_bytes), format_bytes(needed), format_bytes(needed - vol.free_bytes),
            ));
        }
    } else if path.is_absolute() {
        result.error("drive_unavailable", "无法访问所选盘符，请确认磁盘已连接。");
    }
    result.cep_free_bytes = cep_volume.map(|v| v.free_bytes).or_else(|| {
        if same_drive { result.free_bytes } else { volume(cep_dir).map(|v| v.free_bytes) }
    });
    if !same_drive && cep_required_bytes > 0 {
        match result.cep_free_bytes {
            Some(n) if n < cep_required_bytes => result.error("insufficient_cep_space", format!(
                "AE 扩展区剩余空间仅 {}，安装核心插件需要 {}。", format_bytes(n), format_bytes(cep_required_bytes)
            )),
            None => result.error("drive_unavailable", "无法读取 AE 扩展区所在磁盘的剩余空间。"),
            _ => {}
        }
    }
    if result.ok && !skip_write_probe && let Err(err) = probe_writable(path) {
        result.error("not_writable", err);
    }
    let reason = match (!input.is_ascii(), input.chars().count() > 80) {
        (true, true) => "包含中文或特殊字符且超过 80 字符",
        (true, false) => "包含中文或特殊字符",
        (false, true) => "超过 80 字符",
        _ => return result,
    };
    let suggestion = result.suggested_short_path.as_deref().unwrap_or(r"D:\AeLocalizerData");
    result.issues.push(ValidationIssue {
        code: "path_compatibility_warning", severity: IssueSeverity::Warning,
        message: format!("当前路径{reason}，部分推理工具可能无法识别。建议改用英文短路径「{suggestion}」。"),
    });
    result
}

fn check_forbidden_overlap(target: &Path, cep_dir: &Path) -> Option<String> {
    if paths_overlap(target, cep_dir.parent().unwrap_or(cep_dir)) {
        return Some("数据目录不能与 Adobe CEP 扩展区重叠，请选择独立目录。".into());
    }
    let target = clean_str(target);
    for var in ["SystemRoot", "ProgramFiles", "ProgramFiles(x86)"] {
        if let Some(value) = std::env::var_os(var) && below(&target, &clean_str(Path::new(&value))) {
            return Some(format!("数据目录不能位于受保护的系统目录 {} 下，请选择普通文件夹。", value.to_string_lossy()));
        }
    }
    None
}

fn probe_writable(target: &Path) -> Result<(), String> {
    let dir = crate::paths::check_directory_chain(target)?.ok_or("目标盘符不存在或未就绪。")?;
    // NTFS 可以允许在盘根建文件夹，同时拒绝直接在盘根写文件。
    let probe = if dir == target { None } else {
        Some(tempfile::Builder::new().prefix("AeLocalizer-").tempdir_in(dir)
            .map_err(|e| format!("无法在 {} 创建目录，请改选可写文件夹。（系统错误 {}）", dir.display(), e.raw_os_error().unwrap_or(0)))?)
    };
    let inside = probe.as_ref().map_or(dir, |p| p.path());
    tempfile::NamedTempFile::new_in(inside)
        .map_err(|e| format!("无法写入 {}，请选择有写入权限的目录。（系统错误 {}）", target.display(), e.raw_os_error().unwrap_or(0)))?
        .close().map_err(|e| format!("当前目录无法清理临时文件：{e}"))?;
    if let Some(probe) = probe { probe.close().map_err(|e| format!("无法清理校验目录：{e}"))?; }
    Ok(())
}

fn clean_str(path: &Path) -> String {
    crate::paths::native_path(path).to_string_lossy().replace('/', "\\").trim_end_matches('\\').to_lowercase()
}

fn below(child: &str, parent: &str) -> bool {
    child.strip_prefix(parent).is_some_and(|rest| rest.is_empty() || rest.starts_with('\\'))
}

// 已有的父目录可能用 8.3 短名称或联接访问，比较前先解析到同一个绝对路径。
fn resolve_existing_prefix(path: &Path) -> Result<PathBuf, String> {
    if crate::paths::absolute_path(path) {
        for parent in path.ancestors() {
            match std::fs::canonicalize(parent) {
                Ok(prefix) => {
                    return Ok(prefix.join(path.strip_prefix(parent).map_err(|e| e.to_string())?));
                }
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => continue,
                Err(e) => return Err(format!("无法核对目录 {}：{e}", path.display())),
            }
        }
    }
    Err(format!("无法确认目录是否独立：{}", path.display()))
}

pub fn require_disjoint_paths(targets: &[&Path], protected: &[PathBuf]) -> Result<(), String> {
    let targets = targets.iter().map(|p| resolve_existing_prefix(p)).collect::<Result<Vec<_>, _>>()?;
    for active in protected {
        let live = resolve_existing_prefix(active)?;
        if targets.iter().any(|target| paths_overlap(target, &live)) {
            return Err(format!(
                "After Effects 正在使用 {}，请保存工程并关闭 AE 后继续。",
                active.display()
            ));
        }
    }
    Ok(())
}

pub fn paths_overlap(a: &Path, b: &Path) -> bool {
    let (a, b) = (clean_str(a), clean_str(b));
    below(&a, &b) || below(&b, &a)
}
