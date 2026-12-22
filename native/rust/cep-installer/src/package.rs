use crate::catalog::{PackageSpec, PackageTarget};
use crate::downloader::{TransferControl, hash_matches, sha256_file};
use crate::env_check::require_inactive_paths;
use crate::paths::{
    CepState, InstallPathsConfig, InstalledPackageRecord, cep_state, check_directory_chain,
    is_link, metadata, nonempty_directory, package_path, plain_directory, read_installed_records,
    remove_installed_record, save_installed_record, verify_cep_owner, win_long_path,
    InstalledFile, entries, file_key, read_json, receipt,
};
use chrono::Utc;
use std::collections::{BTreeMap, BTreeSet};
use std::fs::{self, File};
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};
use tempfile::TempDir;
use zip::ZipArchive;

#[derive(Debug)]
pub(crate) struct StagedPackage {
    staging: TempDir,
    files: Vec<String>,
    snapshot: Snapshot,
}

/// 同盘解压并校验所有关键文件，核验完成前不修改已安装内容。
pub(crate) fn extract_package_atomically(
    archive_path: &Path, pkg: &PackageSpec, paths_config: &InstallPathsConfig, cep_dir: &Path,
    control: &TransferControl, mut on_entry: impl FnMut(usize, usize),
) -> Result<StagedPackage, String> {
    let staging_parent = match pkg.target {
        PackageTarget::CepExtension => cep_dir.parent().ok_or("无法确定 CEP 扩展父目录。")?,
        _ => Path::new(&paths_config.data_root),
    };
    fs::create_dir_all(staging_parent)
        .map_err(|e| format!("无法创建暂存父目录 {}：{e}", staging_parent.display()))?;

    let staging = tempfile::Builder::new().prefix(".staging-").tempdir_in(staging_parent)
        .map_err(|e| format!("无法创建解压暂存目录 {}：{e}", staging_parent.display()))?;
    let stage_dir = staging.path();
    let extracted_files = if let Some(item) = crate::mam2::checkpoint(&pkg.id) {
        item.validate(pkg)?;
        let name = item.relative();
        let output = win_long_path(stage_dir.join(&name));
        fs::create_dir_all(output.parent().ok_or("模型文件缺少父目录")?)
            .map_err(|e| format!("创建 MAM2 暂存目录失败：{e}"))?;
        copy_checkpoint(archive_path, &output, item.bytes, control, &mut on_entry)?;
        vec![name]
    } else {
        extract_zip(archive_path, stage_dir, control, on_entry)?
    };
    if pkg.id == crate::mam2::FEATURE && extracted_files != ["models.matte.lock.json"] {
        return Err("MAM2 配置包应只含模型校验清单。".into());
    }

    if extracted_files.is_empty() { return Err(format!("组件 {} 没有可安装的文件。", pkg.name)); }
    if pkg.target == PackageTarget::CepExtension { verify_cep_owner(stage_dir, &[])?; }
    // 从解压落盘的文件读取一次摘要，供关键文件校验、安装记录和事务回滚共用。
    let snapshot = Snapshot::read(stage_dir)?;
    if snapshot.files.len() != extracted_files.len()
        || extracted_files.iter().any(|file| !snapshot.files.contains_key(&file_key(file)))
    {
        return Err(format!("组件 {} 的暂存文件已变化。", pkg.name));
    }
    for vf in &pkg.verify_files {
        let Some(file) = snapshot.files.get(&file_key(&vf.path)) else {
            return Err(format!("安装包 {} 解压后缺少关键文件：{}", pkg.name, vf.path));
        };
        if let Some(hash) = &vf.sha256
            && (!crate::downloader::valid_sha256(hash) || !file.sha256.eq_ignore_ascii_case(hash.trim()))
        {
            return Err(format!("安装包 {} 关键文件哈希校验失败：{}", pkg.name, vf.path));
        }
    }
    Ok(StagedPackage { staging, files: extracted_files, snapshot })
}

// 官方 .pt 文件自身可能使用 ZIP 容器。必须原样保存，并由暂存快照再次校验。
fn copy_checkpoint(
    input: &Path, output: &Path, bytes: u64, control: &TransferControl, progress: &mut impl FnMut(usize, usize),
) -> Result<(), String> {
    let mut src = File::open(input).map_err(|e| format!("无法读取 MAM2 文件：{e}"))?;
    let mut dest = File::create_new(output).map_err(|e| format!("无法暂存 MAM2 文件：{e}"))?;
    let mut buf = vec![0; 1024 * 1024];
    let mut copied = 0;
    loop {
        control.wait_if_paused()?;
        let n = src.read(&mut buf).map_err(|e| format!("读取 MAM2 权重失败：{e}"))?;
        if n == 0 { break; }
        copied += n as u64;
        if copied > bytes { return Err("MAM2 权重超过预期大小。".into()); }
        dest.write_all(&buf[..n]).map_err(|e| format!("写入 MAM2 权重失败：{e}"))?;
        if copied % (16 * 1024 * 1024) == 0 || copied == bytes { progress(copied as usize, bytes as usize); }
    }
    if copied != bytes { return Err("MAM2 权重文件不完整。".into()); }
    dest.flush().map_err(|e| format!("保存 MAM2 权重失败：{e}"))
}

fn extract_zip(
    archive_path: &Path, stage_dir: &Path, control: &TransferControl, mut on_entry: impl FnMut(usize, usize),
) -> Result<Vec<String>, String> {
    let file = File::open(archive_path)
        .map_err(|e| format!("无法打开压缩包 {}：{e}", archive_path.display()))?;
    let mut archive = ZipArchive::new(file)
        .map_err(|e| format!("安装包格式无效或已损坏（{}）：{e}", archive_path.display()))?;
    let total = archive.len();
    let mut extracted_files = Vec::with_capacity(total);
    let mut directories = BTreeSet::new();

    for i in 0..total {
        if i % 32 == 0 { control.wait_if_paused()?; }
        let mut entry = archive.by_index(i).map_err(|e| format!("读取压缩包条目失败：{e}"))?;
        let enclosed = entry.enclosed_name().ok_or_else(|| format!("压缩包路径越界（ZipSlip）：{}", entry.name()))?;
        let relative = enclosed.to_string_lossy().replace('\\', "/");
        if !package_path(relative.trim_end_matches('/')) {
            return Err(format!("压缩包路径无效（ZipSlip）：{}", entry.name()));
        }
        let out_path = win_long_path(stage_dir.join(&enclosed));
        let dir = if entry.is_dir() { &out_path } else { out_path.parent().ok_or("压缩包条目缺少父目录")? };
        if !directories.contains(dir) {
            fs::create_dir_all(dir).map_err(|e| format!("创建目录失败（{}）：{e}", dir.display()))?;
            directories.insert(dir.to_owned());
        }
        if !entry.is_dir() {
            let mut out = File::create_new(&out_path).map_err(|e| format!("写入文件失败（{relative}）：{e}"))?;
            io::copy(&mut entry, &mut out).map_err(|e| format!("解压文件失败（{relative}）：{e}"))?;
            extracted_files.push(relative);
        }
        if i % 40 == 0 || i + 1 == total { on_entry(i + 1, total); }
    }
    Ok(extracted_files)
}

pub(crate) struct PublishedPackage {
    staging: TempDir,
    publication: Publication,
    data_root: PathBuf,
    pub(crate) record: InstalledPackageRecord,
    pub(crate) previous_record: Option<InstalledPackageRecord>,
}

impl PublishedPackage {
    pub(crate) fn commit(self) {
        if let Err(error) = self.publication.backup.close() { eprintln!("无法清理组件备份：{error}"); }
        // 整目录安装已将暂存目录改名为目标目录。原路径不再归本次安装所有。
        if self.publication.changes.iter().any(|change| change.key.is_none() && change.published) {
            drop(self.staging.keep());
        } else if let Err(error) = self.staging.close() {
            eprintln!("无法清理组件暂存：{error}");
        }
    }

    pub(crate) fn rollback(self) -> Result<(), String> {
        // 安装记录也可能已被其他写入者替换。此时不能用旧包或旧记录覆盖新的提交。
        let path = receipt(&self.data_root, &self.record.id);
        let check_record = || {
            check_directory_chain(&self.data_root.join(".installed"))?;
            if !metadata(&path)?.is_some_and(|m| m.is_file() && !is_link(&m))
                || read_json::<InstalledPackageRecord>(&path)? != self.record
            {
                return Err(format!("安装记录已变化，拒绝回滚 {}", path.display()));
            }
            Ok(())
        };
        if let Err(error) = check_record() {
            return Err(self.publication.retain(error));
        }
        self.publication.rollback()?;
        check_record()?;
        match &self.previous_record {
            Some(prev) => save_installed_record(&self.data_root, prev),
            None => remove_installed_record(&self.data_root, &self.record.id),
        }.map_err(|e| format!("无法恢复安装记录 {}：{e}", self.record.id))?;
        if let Err(error) = self.staging.close() { eprintln!("无法清理组件暂存：{error}"); }
        Ok(())
    }
}

impl StagedPackage {
    pub(crate) fn publish(
        self, pkg: &PackageSpec, version: &str, config: &InstallPathsConfig, cep_dir: &Path, control: &TransferControl,
    ) -> Result<PublishedPackage, String> {
        control.wait_if_paused()?;
        let data = config.data_root_path();
        let target = config.target_dir(pkg.target, cep_dir);
        let core = pkg.target == PackageTarget::CepExtension;
        let existing_records = read_installed_records(&data)?;
        let previous_record = existing_records.iter().find(|r| r.id == pkg.id).cloned();
        let stage = self.staging.path();
        check_directory_chain(&target)?;
        let mut managed = BTreeSet::new();
        let replace = if core {
            verify_cep_owner(stage, &[])?;
            match cep_state(&target, &existing_records)? {
                CepState::Empty => Some(PublishMode::Empty),
                // 受管核心可能与旧版媒体库和目录联接共存。按登记文件更新，保留目录里的其他内容。
                CepState::Intact if existing_records.iter().any(|r| r.target == pkg.target && !r.file_info.is_empty()) => None,
                CepState::Intact => Some(PublishMode::ReplaceExtension),
                CepState::Repair => None,
            }
        } else if !nonempty_directory(&target)? {
            Some(PublishMode::Empty)
        } else {
            None
        };
        let mode = if let Some(mode) = replace {
            mode
        } else {
            let mut external = BTreeSet::new();
            for rec in existing_records.iter().filter(|r| r.target == pkg.target) {
                for rel in &rec.files {
                    let key = file_key(rel);
                    if rec.file_info.get(&key).is_some_and(|f| f.preexisting) {
                        external.insert(key);
                    } else {
                        managed.insert(key);
                    }
                }
            }
            managed.retain(|key| !external.contains(key));
            PublishMode::Merge(&self.files, &managed)
        };

        control.wait_if_paused()?;
        require_inactive_paths(&[cep_dir, &target, &data])?;
        let mut record = InstalledPackageRecord {
            schema_version: 1, id: pkg.id.clone(), version: version.to_owned(), target: pkg.target,
            sha256: pkg.sha256.trim().to_owned(), installed_bytes: pkg.installed_bytes,
            installed_at: Utc::now().to_rfc3339(), cep_manifest_sha256: None, files: self.files.clone(),
            cep_directory: core.then(|| crate::paths::native_path(cep_dir)), file_info: BTreeMap::new(),
        };
        let publication = publish_files(stage, &target, mode, self.snapshot, |snapshot| {
            if core {
                let manifest = snapshot.files.get(&file_key("CSXS/manifest.xml")).ok_or("缺少扩展清单摘要")?;
                record.cep_manifest_sha256 = Some(manifest.sha256.clone());
            }
            record.file_info.clone_from(&snapshot.files);
            save_installed_record(&data, &record)
        })?;
        Ok(PublishedPackage { staging: self.staging, publication, data_root: data, record, previous_record })
    }
}

#[derive(Clone, Copy)]
pub(crate) enum PublishMode<'a> {
    Empty,
    ReplaceExtension,
    Merge(&'a [String], &'a BTreeSet<String>),
}

#[derive(Debug, Default, PartialEq, Eq)]
pub(crate) struct Snapshot {
    files: BTreeMap<String, InstalledFile>,
    directories: BTreeSet<PathBuf>,
}

impl Snapshot {
    // 整目录回滚还要比对全部目录和文件名，不能把发布后新增的内容一起移回暂存区。
    pub(crate) fn read(root: &Path) -> Result<Self, String> {
        if !plain_directory(root)? { return Err(format!("组件目录不存在：{}", root.display())); }
        let mut snapshot = Self::default();
        let mut pending = vec![PathBuf::new()];
        while let Some(dir) = pending.pop() {
            for item in entries(&win_long_path(root.join(&dir)))? {
                let (entry, meta) = item?;
                let rel = dir.join(entry.file_name());
                if is_link(&meta) || !(meta.is_file() || meta.is_dir()) {
                    return Err(format!("组件目录含链接或特殊文件：{}", entry.path().display()));
                }
                if meta.is_dir() {
                    snapshot.directories.insert(rel.clone());
                    pending.push(rel);
                } else {
                    let key = file_key(rel.to_str().ok_or("组件路径编码无效")?);
                    let file = InstalledFile { sha256: sha256_file(&entry.path())?, preexisting: false };
                    if snapshot.files.insert(key, file).is_some() {
                        return Err(format!("组件内有重复文件：{}", rel.display()));
                    }
                }
            }
        }
        Ok(snapshot)
    }
}

#[derive(Debug)]
struct Change {
    source: PathBuf,
    destination: PathBuf,
    key: Option<String>,
    backed_up: bool,
    published: bool,
}

#[derive(Debug)]
pub(crate) struct Publication {
    backup: TempDir,
    snapshot: Snapshot,
    changes: Vec<Change>,
    created_dirs: Vec<PathBuf>,
}

impl Publication {
    fn retain(self, error: String) -> String {
        format!("{error}。旧文件保留在 {}。", self.backup.keep().display())
    }

    fn restore(&self, index: usize, change: &Change) -> Result<(), String> {
        let dst = &change.destination;
        check_directory_chain(dst.parent().ok_or("安装路径缺少父目录")?)?;
        if change.published {
            let unchanged = if let Some(key) = &change.key {
                let expected = self.snapshot.files.get(key).ok_or("缺少发布文件摘要")?;
                metadata(dst)?.is_some_and(|m| m.is_file() && !is_link(&m)) && hash_matches(dst, &expected.sha256)?
            } else {
                Snapshot::read(dst)? == self.snapshot
            };
            if !unchanged { return Err("发布后目标已被替换或修改，拒绝覆盖".into()); }
            move_new(dst, &change.source)?;
        }
        if change.backed_up {
            move_new(&self.backup.path().join(index.to_string()), dst)?;
        }
        Ok(())
    }

    fn rollback(self) -> Result<(), String> {
        let mut failures = Vec::new();
        for (index, change) in self.changes.iter().enumerate().rev() {
            if let Err(e) = self.restore(index, change) {
                let old = if change.backed_up { format!("，原文件在备份目录的 {index}") } else { String::new() };
                failures.push(format!("无法撤回 {}{old}：{e}", change.destination.display()));
            }
        }
        // 后装包创建的目录也属于这次发布，否则前一个整目录包会把它们误判为外部新增。
        for dir in self.created_dirs.iter().rev() {
            if let Err(e) = fs::remove_dir(dir) && e.kind() != io::ErrorKind::NotFound {
                failures.push(format!("保留新增目录 {}：{e}", dir.display()));
            }
        }
        if !failures.is_empty() { return Err(self.retain(failures.join("；"))); }
        if let Err(error) = self.backup.close() { eprintln!("无法清理组件备份：{error}"); }
        Ok(())
    }
}

// Windows 的 fs::rename 默认替换已有文件。恢复备份时必须拒绝刚写入目标位置的文件。
fn move_new(from: &Path, to: &Path) -> Result<(), String> {
    #[cfg(windows)]
    let result = {
        use std::os::windows::ffi::OsStrExt;
        use windows_sys::Win32::Storage::FileSystem::MoveFileW;
        let wide = |path: &Path| win_long_path(path).as_os_str().encode_wide().chain(Some(0)).collect::<Vec<_>>();
        if unsafe { MoveFileW(wide(from).as_ptr(), wide(to).as_ptr()) } == 0 {
            Err(io::Error::last_os_error())
        } else {
            Ok(())
        }
    };
    #[cfg(not(windows))]
    let result = if metadata(to)?.is_some() {
        Err(io::Error::from(io::ErrorKind::AlreadyExists))
    } else {
        fs::rename(from, to)
    };
    result.map_err(|e| format!("无法将 {} 移至 {}：{e}", from.display(), to.display()))
}

/// 单包登记失败与整批提交失败使用同一份发布指纹和逆序回滚逻辑。
pub(crate) fn publish_files(
    stage: &Path,
    target: &Path,
    mode: PublishMode<'_>,
    snapshot: Snapshot,
    save_record: impl FnOnce(&Snapshot) -> Result<(), String>,
) -> Result<Publication, String> {
    let backup = tempfile::Builder::new().prefix(".rollback-")
        .tempdir_in(stage.parent().ok_or("暂存路径缺少父目录")?)
        .map_err(|e| format!("无法准备组件回退目录：{e}"))?;
    let mut tx = Publication {
        backup, snapshot, changes: Vec::new(), created_dirs: Vec::new(),
    };
    let result = (|| {
        let count = if let PublishMode::Merge(files, _) = mode {
            for dir in package_directories(target, files)? {
                let path = win_long_path(dir);
                if !plain_directory(&path)? {
                    fs::create_dir(&path).map_err(|e| format!("创建组件目录失败 {}：{e}", path.display()))?;
                    tx.created_dirs.push(path);
                }
            }
            files.len()
        } else {
            1
        };
        for i in 0..count {
            let (src, dst, key) = match mode {
                PublishMode::Merge(list, _) => (
                    win_long_path(stage.join(&list[i])), win_long_path(target.join(&list[i])), Some(file_key(&list[i])),
                ),
                _ => (stage.to_owned(), target.to_owned(), None),
            };
            let mut backed_up = false;
            if let Some(meta) = metadata(&dst)? {
                let valid = if key.is_some() { meta.is_file() } else { meta.is_dir() };
                if is_link(&meta) || !valid {
                    return Err(format!("安装目标类型异常，未替换 {}。", dst.display()));
                }
                if let (PublishMode::Merge(_, managed), Some(key)) = (mode, &key) && !managed.contains(key) {
                    let file = tx.snapshot.files.get_mut(key).ok_or_else(|| format!("缺少暂存文件：{key}"))?;
                    if !hash_matches(&dst, &file.sha256)? {
                        return Err(format!("目标目录已存在未由安装器管理的同名文件且内容不同，已中止以保护原有文件：{}", dst.display()));
                    }
                    // 同内容的外部文件仅复用。后续升级和共享包也必须沿用它的外部来源。
                    file.preexisting = true;
                    continue;
                }
                if matches!(mode, PublishMode::Empty) {
                    fs::remove_dir(&dst).map_err(|e| format!("目标目录已变化或被占用 {}：{e}", dst.display()))?;
                } else {
                    move_new(&dst, &tx.backup.path().join(tx.changes.len().to_string()))?;
                    backed_up = true;
                }
            }
            let index = tx.changes.len();
            tx.changes.push(Change { source: src, destination: dst, key, backed_up, published: false });
            let change = &mut tx.changes[index];
            move_new(&change.source, &change.destination)?;
            change.published = true;
        }
        save_record(&tx.snapshot)
    })();
    if let Err(mut error) = result {
        if let Err(e) = tx.rollback() { error.push_str(&format!("；{e}")); }
        return Err(error);
    }
    Ok(tx)
}

// 同一包通常有数万个文件。每个父目录只检查一次，阻止穿过目录联接写入或删除外部文件。
pub(crate) fn package_directories(root: &Path, files: &[String]) -> Result<BTreeSet<PathBuf>, String> {
    check_directory_chain(root)?;
    let mut directories = BTreeSet::new();
    for rel in files {
        let path = root.join(rel);
        if !path.starts_with(root) || !crate::paths::absolute_path(&path) {
            return Err(format!("组件目录越界：{}", path.display()));
        }
        for dir in path.ancestors().skip(1).take_while(|&d| d != root) {
            if directories.contains(dir) { break; }
            directories.insert(dir.to_owned());
        }
    }
    for dir in &directories { plain_directory(&win_long_path(dir))?; }
    Ok(directories)
}
