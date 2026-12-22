use crate::{Error, Result, Target, TargetKind, fail};
use serde::{Deserialize, Serialize};
#[path = "../../src/content_hash.rs"]
mod content_hash;
pub(crate) use content_hash::sha256 as digest;
use std::collections::{BTreeMap, BTreeSet};
use std::fs::{self, File, Metadata, OpenOptions};
use std::io::{self, Read, Write};
use std::path::{Component, Path, PathBuf};
#[path = "../../src/staged.rs"]
mod staged;

pub(crate) const MAX_FILE: usize = 8 * 1024 * 1024;
pub(crate) type Changes = BTreeMap<String, Vec<u8>>;

pub(crate) fn absolute(path: &Path) -> Result<PathBuf> {
    if path.components().any(|part| part == Component::ParentDir) {
        return fail("文件路径包含上级目录引用");
    }
    let path = std::path::absolute(path)?;
    for component in path.components() {
        match component {
            Component::Normal(part) => {
                safe_component(part.to_str().ok_or_else(|| Error::Invalid("路径格式无效".into()))?)?;
            }
            #[cfg(windows)]
            Component::Prefix(prefix) => {
                use std::path::Prefix;
                if !matches!(
                    prefix.kind(),
                    Prefix::Disk(_)
                        | Prefix::VerbatimDisk(_)
                        | Prefix::UNC(..)
                        | Prefix::VerbatimUNC(..)
                ) {
                    return fail("不处理 Windows 设备路径");
                }
            }
            _ => {}
        }
    }
    check_path(&path)?;
    Ok(path)
}

fn safe_component(part: &str) -> Result<()> {
    if !crate::file_names::ordinary_component(part) {
        return fail("路径包含无效文件名");
    }
    Ok(())
}

fn is_link(metadata: &Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        metadata.file_attributes() & 0x400 != 0
    }
    #[cfg(not(windows))]
    {
        metadata.file_type().is_symlink()
    }
}

fn check_path(path: &Path) -> Result<()> {
    // Walk from the root so a Windows junction cannot hide traversal in an ancestor.
    let mut parent = PathBuf::new();
    for component in path.components() {
        parent.push(component);
        if !parent.has_root() || matches!(component, Component::Prefix(_)) {
            continue;
        }
        match fs::symlink_metadata(&parent) {
            Ok(metadata) if is_link(&metadata) => return fail("不处理链接或目录联接"),
            Ok(_) => {}
            Err(error) if error.kind() == io::ErrorKind::NotFound => break,
            Err(error) => return Err(error.into()),
        }
    }
    Ok(())
}

pub(crate) fn inside(root: &Path, relative: &str) -> Result<PathBuf> {
    let mut path = root.to_owned();
    for part in relative.split('/') {
        safe_component(part)?;
        path.push(part);
    }
    check_path(&path)?;
    Ok(path)
}

pub(crate) fn identity_path(path: &Path) -> String {
    let path = path.to_string_lossy();
    #[cfg(windows)]
    {
        let path = crate::windows_path::ordinary_path(&path);
        if path.is_ascii() {
            return path.replace('/', "\\").to_ascii_lowercase();
        }
        windows_case(&path.replace('/', "\\"))
    }
    #[cfg(not(windows))]
    path.into_owned()
}

#[cfg(windows)]
fn windows_case(path: &str) -> String {
    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn LCMapStringEx(
            locale: *const u16, flags: u32, source: *const u16, source_len: i32,
            destination: *mut u16, destination_len: i32,
            version: *mut std::ffi::c_void, reserved: *mut std::ffi::c_void, sort_handle: isize,
        ) -> i32;
    }
    const INVARIANT: [u16; 1] = [0];
    const LOWERCASE: u32 = 0x100;
    let source: Vec<_> = path.encode_utf16().collect();
    let size = source.len() as i32;
    let map = |destination: *mut u16, capacity: i32| unsafe {
        LCMapStringEx(
            INVARIANT.as_ptr(), LOWERCASE, source.as_ptr(), size, destination, capacity,
            std::ptr::null_mut(), std::ptr::null_mut(), 0,
        )
    };
    let length = map(std::ptr::null_mut(), 0);
    if length > 0 {
        let mut value = vec![0; length as usize];
        if map(value.as_mut_ptr(), length) == length
            && let Ok(mapped) = String::from_utf16(&value) {
            return mapped;
        }
    }
    eprintln!("Windows 路径大小写转换失败，使用 Unicode 小写转换");
    path.to_lowercase()
}

fn same_path(left: &str, right: &str) -> bool {
    left == right
        || (cfg!(windows) && identity_path(Path::new(left)) == identity_path(Path::new(right)))
}

pub(crate) fn read(path: &Path, max: usize) -> Result<Vec<u8>> {
    let file = File::open(path)?;
    if !file.metadata()?.is_file() {
        return fail(format!("不是普通文件：{}", path.display()));
    }
    let mut bytes = Vec::new();
    file.take(max as u64 + 1).read_to_end(&mut bytes)?;
    if bytes.len() > max {
        return fail(format!("文件超过大小上限：{}", path.display()));
    }
    Ok(bytes)
}

pub(crate) fn read_optional(path: &Path, max: usize) -> Result<Option<Vec<u8>>> {
    match read(path, max) {
        Ok(raw) => Ok(Some(raw)),
        Err(Error::Io(error)) if error.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error),
    }
}

pub(crate) fn atomic_write(path: &Path, bytes: &[u8], replace: bool) -> Result<()> {
    let folder = path.parent().ok_or_else(|| Error::Invalid("缺少目标目录".into()))?;
    let file = staged::staged_file(folder, bytes)?;
    if replace {
        file.persist(path)?;
    } else {
        file.persist_noclobber(path)?;
    }
    Ok(())
}

pub(crate) fn lock(directory: &Path) -> Result<File> {
    let directory = absolute(directory)?;
    let path = inside(&directory, "rust-write.lock")?;
    if inside(&directory, "write.lock")?.try_exists()? {
        return fail("旧版实例正在处理此面板或脚本");
    }
    fs::create_dir_all(&directory)?;
    let file = OpenOptions::new().create(true).truncate(false).write(true).open(path)?;
    file.try_lock().map_err(|_| Error::Invalid("另一实例正在处理此面板或脚本".into()))?;
    Ok(file)
}

#[derive(Debug, PartialEq, Eq, Serialize, Deserialize)]
struct Binding {
    kind: TargetKind,
    root: String,
    id: String,
    entry: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    manifest: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum Status {
    Prepared,
    Applied,
    Restored,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct Entry {
    path: String,
    before: Option<String>,
    after: String,
    #[serde(default)]
    previous: Option<String>,
    backup: Option<String>,
}

#[derive(Debug, Serialize, Deserialize)]
pub(crate) struct Transaction {
    binding: Binding,
    pub status: Status,
    files: Vec<Entry>,
}

impl Transaction {
    fn entry(&self, relative: &str) -> Option<&Entry> {
        // 只有旧记录大小写与实际文件不同时才需要调用 Windows 的路径比较。
        self.files.iter().find(|file| file.path == relative)
            .or_else(|| self.files.iter().find(|file| same_path(&file.path, relative)))
    }

    pub fn applied_hash(&self, relative: &str) -> Option<&str> {
        if self.status != Status::Applied {
            return None;
        }
        self.entry(relative).map(|entry| entry.after.as_str())
    }
}

pub(crate) struct Recovery<'a> {
    pub target: &'a Target,
    pub directory: PathBuf,
    pub binding_entry: &'a str,
}

impl Recovery<'_> {
    fn binding(&self) -> Result<Binding> {
        let target = self.target;
        let manifest = if target.kind == TargetKind::Cep { self.current(&target.entry)? } else { None };
        Ok(Binding {
            kind: target.kind,
            root: identity_path(&target.root),
            id: if target.kind == TargetKind::Jsx {
                self.binding_entry.into()
            } else {
                target.identifier.clone()
            },
            entry: self.binding_entry.into(),
            manifest,
        })
    }

    fn state_path(&self) -> Result<PathBuf> {
        inside(&self.directory, "transaction.json")
    }

    pub fn state(&self) -> Result<Option<Transaction>> {
        let Some(bytes) = read_optional(&self.state_path()?, MAX_FILE)? else {
            return Ok(None);
        };
        let record: Transaction = serde_json::from_slice(&bytes)?;
        if record.binding != self.binding()? {
            if record.status == Status::Restored {
                return Ok(None);
            }
            return fail("恢复记录身份不符");
        }

        let mut paths = BTreeSet::new();
        for entry in &record.files {
            let path = inside(&self.target.root, &entry.path)?;
            if !paths.insert(identity_path(&path))
                || (self.target.kind == TargetKind::Jsx
                    && !same_path(&entry.path, &self.target.entry))
                || (self.target.kind == TargetKind::Cep
                    && entry.path != crate::OVERLAY
                    && !crate::cep::is_page(&entry.path)) {
                return fail("恢复文件记录路径无效");
            }
            if let Some(backup) = &entry.backup {
                if backup.contains('/') || !backup.ends_with(".bin") {
                    return fail("备份路径无效");
                }
                inside(&self.directory, backup)?;
            }
            if entry.before.is_some() != entry.backup.is_some() {
                return fail("恢复文件记录格式不符");
            }
        }
        Ok(Some(record))
    }

    pub fn current(&self, relative: &str) -> Result<Option<String>> {
        let path = inside(&self.target.root, relative)?;
        Ok(content_hash::file_sha256(&path, (MAX_FILE * 2) as u64)?)
    }

    fn read_current(&self, relative: &str) -> Result<Option<Vec<u8>>> {
        read_optional(&inside(&self.target.root, relative)?, MAX_FILE * 2)
    }

    fn original(&self, entry: &Entry) -> Result<Option<Vec<u8>>> {
        let Some(backup) = &entry.backup else {
            return Ok(None);
        };
        let raw = read(&inside(&self.directory, backup)?, MAX_FILE * 2)?;
        if entry.before.as_deref() != Some(digest(&raw).as_str()) {
            return fail("备份哈希不符，未执行恢复");
        }
        Ok(Some(raw))
    }

    pub fn baseline(&self, relative: &str, state: Option<&Transaction>) -> Result<Option<Vec<u8>>> {
        if let Some(state) = state {
            if state.status == Status::Prepared {
                return fail("有未完成文件事务，请先恢复原文");
            }
            if state.status == Status::Applied
                && let Some(entry) = state.entry(relative) {
                if self.current(relative)?.as_ref() != Some(&entry.after) {
                    return fail(format!("文件已被外部修改，请先处理冲突：{relative}"));
                }
                return self.original(entry);
            }
        }
        self.read_current(relative)
    }

    fn save(&self, record: &Transaction) -> Result<()> {
        atomic_write(&self.state_path()?, &serde_json::to_vec_pretty(record)?, true)
    }

    fn snapshot(&self, raw: &[u8]) -> Result<String> {
        let mut temp = tempfile::Builder::new().prefix("original-").suffix(".bin")
            .tempfile_in(&self.directory)?;
        temp.write_all(raw)?;
        temp.as_file().sync_all()?;
        let (_, path) = temp.keep().map_err(|error| error.error)?;
        Ok(crate::name(&path))
    }

    fn replace(&self, relative: &str, data: Option<&[u8]>, exists: bool) -> Result<()> {
        let path = inside(&self.target.root, relative)?;
        match data {
            Some(data) => {
                // Windows renames can adopt the destination spelling. Keep the
                // file's actual spelling when a legacy record uses another case.
                let path = if cfg!(windows) && exists {
                    crate::canonical(&path)?
                } else {
                    path
                };
                atomic_write(&path, data, exists)?;
            }
            None if exists => fs::remove_file(path)?,
            None => {}
        }
        Ok(())
    }

    pub fn apply(
        &self,
        changes: &Changes,
        expected: &BTreeMap<String, Option<String>>,
    ) -> Result<usize> {
        let old = self.state()?;
        if old.as_ref().is_some_and(|state| state.status == Status::Prepared) {
            return fail("有未完成文件事务，请先恢复原文");
        }
        let applied = old.as_ref().filter(|state| state.status == Status::Applied);
        if let Some(state) = applied {
            let paths: BTreeSet<_> = changes.keys().map(|p| identity_path(Path::new(p))).collect();
            if state.files.iter().any(|file| !paths.contains(&identity_path(Path::new(&file.path)))) {
                return fail("目标页面集合已变化，请先恢复原文");
            }
        }
        fs::create_dir_all(absolute(&self.directory)?)?;
        let mut record = Transaction {
            binding: self.binding()?,
            status: Status::Prepared,
            files: Vec::new(),
        };
        let mut current = Vec::with_capacity(changes.len());
        for (relative, new) in changes {
            let previous = self.read_current(relative)?;
            let previous_digest = previous.as_deref().map(digest);
            if expected.get(relative) != Some(&previous_digest) {
                return fail(format!("写入前文件发生变化：{relative}"));
            }
            let previous_entry = old.as_ref().and_then(|state| state.entry(relative));
            let (before, backup) = if let Some(entry) = previous_entry.filter(|_| applied.is_some()) {
                if previous_digest.as_ref() != Some(&entry.after) {
                    return fail(format!("文件已被外部修改，请先处理冲突：{relative}"));
                }
                // 复用初次汉化前的备份，但每次更新仍须校验它的内容。
                self.original(entry)?;
                (entry.before.clone(), entry.backup.clone())
            } else {
                let backup = previous.as_deref().map(|bytes| self.snapshot(bytes)).transpose()?;
                (previous_digest.clone(), backup)
            };
            record.files.push(Entry {
                path: previous_entry.map_or_else(|| relative.clone(), |entry| entry.path.clone()),
                before,
                after: digest(new),
                previous: previous_digest,
                backup,
            });
            current.push(previous);
        }
        // 待写文件在替换前逐一复核，其他引用文件在事务开始前核对。
        for (relative, hash) in expected {
            if !changes.contains_key(relative) && self.current(relative)? != *hash {
                return fail(format!("写入前文件发生变化：{relative}"));
            }
        }
        self.save(&record)?;
        let mut attempted = 0;
        let result = (|| {
            for (entry, bytes) in record.files.iter().zip(changes.values()) {
                if self.target.kind == TargetKind::Cep
                    && self.current(crate::cep::SIGNATURE)?.is_some() {
                    return fail("扩展已出现签名，停止修改面板文件");
                }
                if self.current(&entry.path)? != entry.previous {
                    return fail(format!("写入前文件发生变化：{}", entry.path));
                }
                attempted += 1;
                self.replace(&entry.path, Some(bytes), entry.previous.is_some())?;
                if self.current(&entry.path)?.as_ref() != Some(&entry.after) {
                    return fail("写入回读不符，恢复记录已保留");
                }
            }
            record.status = Status::Applied;
            self.save(&record)
        })();
        if let Err(error) = result {
            let mut failures = Vec::new();
            for (entry, previous) in record.files.iter().zip(&current).take(attempted).rev() {
                if let Err(reason) = self.undo_write(entry, previous.as_deref()) {
                    failures.push(format!("{}：{reason}", entry.path));
                }
            }
            if !failures.is_empty() {
                return fail(format!("{error}。回滚未完成，已保留恢复记录：{}", failures.join("；")));
            }
            record.status = Status::Restored;
            self.save(old.as_ref().unwrap_or(&record))?;
            return Err(error);
        }
        Ok(record.files.len())
    }

    fn undo_write(&self, entry: &Entry, previous: Option<&[u8]>) -> Result<()> {
        let now = self.current(&entry.path)?;
        if now == entry.previous {
            return Ok(());
        }
        if now.as_ref() != Some(&entry.after) {
            return fail("文件在写入期间被外部修改，未覆盖");
        }
        self.replace(&entry.path, previous, true)?;
        if self.current(&entry.path)? != entry.previous {
            return fail("回滚后文件内容不符");
        }
        Ok(())
    }

    pub fn restore(&self) -> Result<usize> {
        let Some(mut record) = self.state()?.filter(|record| record.status != Status::Restored)
        else {
            return Ok(0);
        };
        let mut originals = Vec::new();
        for entry in &record.files {
            let original = self.original(entry)?;
            if !can_restore(entry, &self.current(&entry.path)?) {
                return fail(format!("文件已更新或被外部修改，未覆盖：{}", entry.path));
            }
            originals.push(original);
        }
        for (entry, original) in record.files.iter().zip(originals) {
            let now = self.current(&entry.path)?;
            if now == entry.before {
                continue;
            }
            if !can_restore(entry, &now) {
                return fail(format!("恢复前文件发生变化：{}", entry.path));
            }
            self.replace(&entry.path, original.as_deref(), now.is_some())?;
            if self.current(&entry.path)? != entry.before {
                return fail("恢复回读不符，记录已保留");
            }
        }
        record.status = Status::Restored;
        self.save(&record)?;
        Ok(record.files.len())
    }
}

fn can_restore(entry: &Entry, hash: &Option<String>) -> bool {
    hash == &entry.before || hash == &entry.previous || hash.as_ref() == Some(&entry.after)
}

pub(crate) fn compatible_home(profile: &Path, target: &Target) -> Result<(PathBuf, String)> {
    let canonical = profile.join(&target.key);
    if !cfg!(windows) || target.kind != TargetKind::Jsx || !profile.try_exists()? {
        return Ok((canonical, target.entry.clone()));
    }
    let root = identity_path(&target.root);
    let mut alias = None;
    let mut restored_alias = None;
    let mut several_restored = false;
    for candidate in fs::read_dir(profile)? {
        let candidate = candidate?;
        let name = candidate.file_name();
        let Some(key) = name.to_str() else { continue };
        if key == target.key || key.len() != 64 || !key.bytes().all(|byte| byte.is_ascii_hexdigit()) {
            continue;
        }
        let directory = candidate.path();
        let path = inside(&directory, "recovery/transaction.json")?;
        let Some(bytes) = read_optional(&path, MAX_FILE)? else { continue };
        let record = match serde_json::from_slice::<Transaction>(&bytes) {
            Ok(record) => record,
            Err(error) => {
                eprintln!("无法读取旧版恢复记录 {}：{error}", path.display());
                continue;
            }
        };
        let binding = record.binding;
        if binding.kind != TargetKind::Jsx
            || binding.root != root
            || binding.id != binding.entry
            || binding.entry == target.entry
            || !same_path(&binding.entry, &target.entry)
            || digest(format!("jsx\0{root}\0{}\0{}", binding.id, binding.entry).as_bytes()) != key {
            continue;
        }
        if record.status == Status::Restored {
            several_restored |= restored_alias.replace((directory, binding.entry)).is_some();
        } else if alias.replace((directory, binding.entry)).is_some() {
            return fail("脚本有多个旧版恢复记录，请先处理冲突");
        }
    }
    if let Some(alias) = alias {
        let recovery = Recovery {
            target,
            directory: canonical.join("recovery"),
            binding_entry: &target.entry,
        };
        if recovery.state()?.is_some_and(|state| state.status != Status::Restored) {
            return fail("脚本有多个恢复记录，请先处理冲突");
        }
        return Ok(alias);
    }
    if !several_restored
        && !inside(&canonical, "dictionary.json")?.try_exists()?
        && !inside(&canonical, "recovery/transaction.json")?.try_exists()?
        && let Some(restored) = restored_alias {
        return Ok(restored);
    }
    Ok((canonical, target.entry.clone()))
}
