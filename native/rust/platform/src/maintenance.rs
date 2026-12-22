//! Maintenance for the selected After Effects installation.

use std::{collections::BTreeMap, fs::{self, File}, io, path::{Path, PathBuf}};

use serde::{Deserialize, Serialize};
use sha2::Digest;

use crate::files::{atomic_write, file_digest, lock_file, read_optional};

const BASELINE: &str = "module_baseline.json";
const FIXER: &str = "00_UTF8_Fixer.aex";

#[derive(Deserialize, Serialize, PartialEq)]
struct Module {
    sha256: String,
}

type Modules = BTreeMap<String, Module>;
type Baseline = BTreeMap<String, Modules>;

pub fn installed_exe(install: &Path) -> Option<PathBuf> {
    [install.join("Support Files"), install.to_path_buf()].into_iter()
        .map(|folder| folder.join("AfterFX.exe")).find(|path| path.is_file())
}

pub fn verify_modules(root: &Path, version: &str, image: &Path) -> io::Result<()> {
    check_modules(root, version, image, false).map(|_| ())
}

pub fn trust_modules(root: &Path, version: &str, image: &Path) -> io::Result<usize> {
    check_modules(root, version, image, true)
}

fn check_modules(root: &Path, version: &str, image: &Path, retrust: bool) -> io::Result<usize> {
    let _lock = lock_file(root, "module-baseline.lock")?;
    let path = root.join(BASELINE);
    let mut baseline = Baseline::new();
    if let Some(bytes) = read_optional(&path)? {
        let stored: serde_json::Value = serde_json::from_slice(&bytes)?;
        // 旧版全局记录没有 AE 版本号，不能用它确认当前版本。
        if stored.get("AfterFX.exe").is_none() {
            baseline = serde_json::from_value(stored)?;
        }
    }
    let current = read_modules(image)?;
    let count = current.len();
    if !retrust && let Some(previous) = baseline.get(version) {
        let changed: Vec<_> = previous.keys()
            .chain(current.keys().filter(|name| !previous.contains_key(*name)))
            .filter(|name| previous.get(*name) != current.get(*name)).map(String::as_str).collect();
        if !changed.is_empty() {
            return Err(io::Error::other(format!(
                "AE 模块已变更（{}）。确认安装来源后，在引擎页点击「重新信任」。",
                changed.join("、")
            )));
        }
        return Ok(count);
    }
    baseline.insert(version.into(), current);
    atomic_write(&path, &serde_json::to_vec_pretty(&baseline)?)?;
    Ok(count)
}

fn read_modules(image: &Path) -> io::Result<Modules> {
    let parent = image.parent().ok_or_else(|| io::Error::other("找不到 AE 安装目录"))?;
    let mut hashes = Modules::new();
    for (name, path) in [
        ("AfterFX.exe", image.to_path_buf()),
        ("FLT.dll", parent.join("FLT.dll")),
    ] {
        let mut file = match File::open(&path) {
            Ok(file) => file,
            Err(error) if name == "FLT.dll" && error.kind() == io::ErrorKind::NotFound => continue,
            Err(error) => {
                return Err(io::Error::new(error.kind(), format!("无法读取 {name}：{error}")));
            }
        };
        let sha256 = hex::encode(file_digest(&mut file)?.finalize());
        hashes.insert(name.into(), Module { sha256 });
    }
    Ok(hashes)
}

fn fixer_path(install: &Path) -> PathBuf {
    install.join("Support Files/Plug-ins").join(FIXER)
}

pub fn fixer_installed(install: &Path) -> bool {
    fixer_path(install).is_file()
}

pub fn install_fixer(root: &Path, install: &Path) -> io::Result<bool> {
    let _lock = lock_file(root, "fixer.lock")?;
    let path = fixer_path(install);
    let folder = path.parent().expect("fixer directory");
    if !folder.is_dir() {
        return Err(io::Error::other("找不到 AE 插件目录"));
    }
    if path.is_file() {
        return Ok(false);
    }
    let backup = fs::read(root.join("fixer_backup").join(FIXER)).map_err(|error| {
        if error.kind() == io::ErrorKind::NotFound {
            io::Error::new(error.kind(), format!("找不到备份的 {FIXER}"))
        } else {
            error
        }
    })?;
    let staged = crate::files::staged_file(folder, &backup).map_err(fixer_permission)?;
    match staged.persist_noclobber(&path) {
        Ok(_) => Ok(true),
        Err(error) if error.error.kind() == io::ErrorKind::AlreadyExists && path.is_file() => {
            Ok(false)
        }
        Err(error) => Err(fixer_permission(error.error)),
    }
}

pub fn remove_fixer(root: &Path, install: &Path) -> io::Result<bool> {
    let _lock = lock_file(root, "fixer.lock")?;
    let path = fixer_path(install);
    let Some(bytes) = read_optional(&path)? else { return Ok(false) };
    atomic_write(&root.join("fixer_backup").join(FIXER), &bytes)?;
    fs::remove_file(&path).map_err(fixer_permission)?;
    Ok(true)
}

fn fixer_permission(error: io::Error) -> io::Error {
    if error.kind() == io::ErrorKind::PermissionDenied {
        io::Error::new(error.kind(), "无法写入 AE 插件目录，请检查管理员权限并关闭 AE")
    } else {
        error
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn accepts_legacy_version_buckets_and_blocks_changed_modules_until_explicit_retrust() {
        let run = tempfile::tempdir().unwrap();
        let install = run.path().join("Support Files");
        fs::create_dir(&install).unwrap();
        let image = install.join("AfterFX.exe");
        fs::write(&image, b"first").unwrap();
        fs::write(install.join("FLT.dll"), b"layout").unwrap();
        let baseline = read_modules(&image).unwrap();
        let root = run.path().join("config");
        let fixture = serde_json::json!({"2024": baseline, "2025": {"AfterFX.exe": {"sha256":"other","size":1}}});
        atomic_write(&root.join(BASELINE), &serde_json::to_vec(&fixture).unwrap()).unwrap();
        verify_modules(&root, "2024", &image).unwrap();
        fs::write(&image, b"updated").unwrap();
        assert!(
            verify_modules(&root, "2024", &image)
                .unwrap_err()
                .to_string()
                .contains("重新信任")
        );
        assert_eq!(trust_modules(&root, "2024", &image).unwrap(), 2);
        verify_modules(&root, "2024", &image).unwrap();
        assert!(verify_modules(&root, "2025", &image).is_err());
        fs::remove_file(install.join("FLT.dll")).unwrap();
        assert!(verify_modules(&root, "2024", &image).is_err());
    }

    #[test]
    fn fixer_remains_installed_if_backup_fails() {
        let run = tempfile::tempdir().unwrap();
        let root = run.path().join("config");
        let install = run.path().join("AE");
        let path = fixer_path(&install);
        atomic_write(&path, b"original").unwrap();
        atomic_write(&root.join("fixer_backup"), b"blocks backup directory").unwrap();
        assert!(remove_fixer(&root, &install).is_err());
        assert_eq!(fs::read(&path).unwrap(), b"original");
        fs::remove_file(root.join("fixer_backup")).unwrap();
        assert!(remove_fixer(&root, &install).unwrap());
        assert!(!fixer_installed(&install));
        assert!(install_fixer(&root, &install).unwrap());
        assert_eq!(fs::read(path).unwrap(), b"original");
    }
}
