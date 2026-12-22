use crate::paths::{entries, is_link, metadata, plain_directory, read_json, win_long_path};
use serde::Deserialize;
use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::path::Path;

// 与 CEP 的 bigint lstat 一致。目录按卷、文件索引和创建时间识别，文件还要比较大小、修改时间和变更时间。
#[cfg(windows)]
fn identity(path: &Path, directory: bool, remove_version: Option<&str>) -> Result<(String, String), String> {
    use std::os::windows::{fs::OpenOptionsExt, io::AsRawHandle};
    use windows_sys::Win32::Storage::FileSystem::{
        BY_HANDLE_FILE_INFORMATION, DELETE, FILE_ATTRIBUTE_DIRECTORY, FILE_ATTRIBUTE_REPARSE_POINT,
        FILE_BASIC_INFO, FILE_DISPOSITION_INFO, FILE_FLAG_BACKUP_SEMANTICS, FILE_FLAG_OPEN_REPARSE_POINT,
        FILE_READ_ATTRIBUTES, FILE_SHARE_READ, FileBasicInfo, FileDispositionInfo,
        GetFileInformationByHandle, GetFileInformationByHandleEx, SetFileInformationByHandle,
    };

    let mut options = fs::OpenOptions::new();
    options.custom_flags(FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT);
    if remove_version.is_some() {
        options.access_mode(FILE_READ_ATTRIBUTES | DELETE).share_mode(FILE_SHARE_READ);
    } else {
        options.access_mode(FILE_READ_ATTRIBUTES);
    }
    let file = options.open(win_long_path(path)).map_err(|e| format!("无法打开渲染项 {}：{e}", path.display()))?;
    let handle = file.as_raw_handle();
    let mut info = BY_HANDLE_FILE_INFORMATION::default();
    let mut basic = FILE_BASIC_INFO::default();
    if unsafe { GetFileInformationByHandle(handle, &mut info) } == 0 || unsafe {
        GetFileInformationByHandleEx(handle, FileBasicInfo, (&mut basic as *mut FILE_BASIC_INFO).cast(),
            std::mem::size_of::<FILE_BASIC_INFO>() as u32)
    } == 0 {
        return Err(format!("无法查询渲染身份 {}：{}", path.display(), std::io::Error::last_os_error()));
    }
    let dev = info.dwVolumeSerialNumber;
    let ino = (u64::from(info.nFileIndexHigh) << 32) | u64::from(info.nFileIndexLow);
    if ino == 0 || info.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT != 0
        || (info.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY != 0) != directory
    {
        return Err(format!("无法确认渲染项身份：{}", path.display()));
    }
    let size = (u64::from(info.nFileSizeHigh) << 32) | u64::from(info.nFileSizeLow);
    let ns = |ticks: i64| (i128::from(ticks) - 116_444_736_000_000_000) * 100;
    let id = format!("{dev}:{ino}:{}", ns(basic.CreationTime));
    let version = format!("{id}:{size}:{}:{}", ns(basic.LastWriteTime), ns(basic.ChangeTime));
    if let Some(expected) = remove_version {
        if version != expected { return Err(format!("渲染文件版本已变化：{}", path.display())); }
        // 在同一独占写入和删除的句柄上核验并删除，避免路径被换成另一个文件。
        let disposition = FILE_DISPOSITION_INFO { DeleteFile: true };
        if unsafe {
            SetFileInformationByHandle(handle, FileDispositionInfo, (&disposition as *const FILE_DISPOSITION_INFO).cast(),
                std::mem::size_of::<FILE_DISPOSITION_INFO>() as u32)
        } == 0 {
            return Err(format!("无法删除渲染文件 {}：{}", path.display(), std::io::Error::last_os_error()));
        }
    }
    Ok((id, version))
}

#[cfg(not(windows))]
fn identity(_: &Path, _: bool, _: Option<&str>) -> Result<(String, String), String> {
    Err("当前平台无法核验 Windows 渲染身份，已保留渲染文件".into())
}

pub(crate) fn directory_id(path: &Path) -> Result<String, String> {
    identity(path, true, None).map(|(id, _)| id)
}

pub(crate) fn file_version(path: &Path) -> Result<String, String> {
    identity(path, false, None).map(|(_, version)| version)
}

// AE 可以更改视频扩展名，也可能为静帧加帧号。按输入序号和预留的类型匹配槽位。
pub(crate) fn slot(name: &str, expected: &[String]) -> Option<usize> {
    let lower = name.to_ascii_lowercase();
    let rest = lower.strip_prefix("input-")?;
    let digits = rest.bytes().take_while(u8::is_ascii_digit).count();
    if digits == 0 || rest.starts_with('0') { return None; }
    let index = rest[..digits].parse::<usize>().ok()?.checked_sub(1)?;
    let ext = expected.get(index)?.strip_prefix(&format!("input-{}.", index + 1))?;
    let tail = &rest[digits..];
    let valid = match ext {
        "png" => tail == ".png",
        "wav" => matches!(tail, ".wav" | ".aif" | ".aiff"),
        "avi" | "mov" => matches!(tail, ".avi" | ".mov" | ".mp4" | ".mxf" | ".wav" | ".aif" | ".aiff")
            || tail.strip_prefix("-still-").is_some_and(|suffix| {
                let n = suffix.bytes().take_while(u8::is_ascii_digit).count();
                n > 0 && matches!(&suffix[n..], ".png" | ".tif" | ".tiff")
            }),
        _ => false,
    };
    valid.then_some(index)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Reservation {
    version: u32,
    session: String,
    directory_id: String,
    expected: Vec<String>,
    active: Vec<String>,
    released: Vec<Released>,
}

#[derive(Deserialize)]
struct Released {
    name: String,
    version: String,
}

pub(crate) fn clear(path: &Path, reservations: &Path, freed: &mut u64) -> Result<(), String> {
    let name = path.file_name().and_then(|s| s.to_str()).ok_or("无效的渲染目录名")?;
    let record_path = win_long_path(reservations.join(format!("{name}.json")));
    if !plain_directory(reservations)? || !metadata(&record_path)?.is_some_and(|m| m.is_file() && !is_link(&m)) {
        return Err("缺少可核验的渲染预留记录".into());
    }
    let record: Reservation = read_json(&record_path)?;
    if record.version != 1 || record.session.trim().is_empty() || record.session.encode_utf16().count() > 128
        || record.expected.is_empty() || !record.active.is_empty()
    {
        return Err("渲染预留仍在使用或记录不完整".into());
    }
    let check_directory = || {
        if directory_id(path)? != record.directory_id { return Err("渲染目录身份已变化".to_owned()); }
        Ok(())
    };
    check_directory()?;
    let mut files = BTreeMap::new();
    let mut slots = BTreeSet::new();
    for item in &record.released {
        let index = slot(&item.name, &record.expected).ok_or("已释放文件与预留槽位不符")?;
        if !slots.insert(index) { return Err("渲染槽位重复释放".into()); }
        files.insert(&item.name, &item.version);
    }
    if slots.len() != record.expected.len() { return Err("仍有渲染槽位未释放".into()); }

    let mut verified = Vec::new();
    let path = win_long_path(path);
    for entry in entries(&path)? {
        let (item, meta) = entry?;
        if is_link(&meta) || !meta.is_file() { return Err("渲染目录含子目录、链接或特殊文件".into()); }
        let name = item.file_name().into_string().map_err(|_| "无法确认渲染文件名")?;
        let version = files.remove(&name).ok_or("渲染目录含未登记的文件")?;
        if file_version(&item.path())? != *version { return Err("渲染文件已被修改".into()); }
        verified.push((item.path(), version, meta.len()));
    }
    if !files.is_empty() { return Err("渲染文件与释放记录不完整".into()); }
    for (file, version, size) in verified {
        check_directory()?;
        identity(&file, false, Some(version))?;
        *freed += size;
    }
    // 预检后新写入的文件会使空目录删除失败，不能递归清除。
    check_directory()?;
    fs::remove_dir(&path).map_err(|e| format!("渲染目录已变化或被占用：{e}"))?;
    fs::remove_file(&record_path).map_err(|e| format!("无法清理渲染预留记录 {}：{e}", record_path.display()))
}
