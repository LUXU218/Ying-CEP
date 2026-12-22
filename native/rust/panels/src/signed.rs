use crate::cep::{MANIFEST, Manifest, SIGNATURE};
use crate::files::{
    MAX_FILE, absolute, atomic_write, digest, identity_path, inside, lock, read, read_optional,
};
use crate::{
    COPY_PREFIX, Error, Localizer, Report, Result, Target, TargetKind, Text, Translations, fail,
    inspect,
};
use std::collections::BTreeSet;
use std::fs::{self, File, OpenOptions};
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};
use zip::ZipArchive;

const SIGNER_HASH: &str = "dc2e711a46504830062ac1afede1f8ee08c1e21399b6c30d7d38cf907c35bcf5";
const SIGNER_SIZE: usize = 5_518_896;
const OWNER_FILE: &str = "aelocalizer-source.txt";
const MAX_ARCHIVE: u64 = 1024 * 1024 * 1024;
const MAX_MEMBERS: usize = 100_000;

fn signer_bytes(path: &Path) -> Result<Vec<u8>> {
    let raw = read(path, SIGNER_SIZE)?;
    if raw.len() != SIGNER_SIZE || digest(&raw) != SIGNER_HASH {
        return fail("请选择 Adobe 官方 Windows 64 位 ZXPSignCmd 4.1.103");
    }
    Ok(raw)
}

pub fn verified_signer(path: &Path) -> Result<PathBuf> {
    let path = absolute(path)?;
    signer_bytes(&path)?;
    Ok(path)
}

impl Localizer {
    fn signed_source(&self) -> Result<Target> {
        let target = self.check_identity()?;
        if target.kind != TargetKind::Cep || !target.signed || !target.reason.is_empty() {
            return fail("仅支持带签名的第三方 CEP 原版扩展");
        }
        Ok(target)
    }

    pub fn signed_copy_installed(&self, root: &Path) -> Result<bool> {
        let target = self.signed_source()?;
        Ok(owned_copy(&absolute(root)?, &target)?.is_dir())
    }

    pub fn remove_signed_copy(&self, root: &Path) -> Result<bool> {
        let target = self.signed_source()?;
        let _lock = lock(&self.home)?;
        let root = absolute(root)?;
        ensure_separate(&target.root, &root)?;
        let destination = owned_copy(&root, &target)?;
        if !destination.is_dir() {
            return Ok(false);
        }
        let scratch = tempfile::Builder::new().prefix("aeloc-cep-remove-").tempdir_in(&root)?;
        fs::rename(destination, scratch.path().join("previous"))?;
        Ok(true)
    }

    pub fn install_signed_copy(
        &self,
        report: &Report,
        translations: &Translations,
        signer: &Path,
        extensions_root: &Path,
    ) -> Result<String> {
        let signer = signer_bytes(&absolute(signer)?)?;
        self.install_with(report, translations, extensions_root, |source, scratch| {
            sign(&signer, source, scratch)
        })
    }

    fn install_with(
        &self,
        report: &Report,
        translations: &Translations,
        root: &Path,
        sign_copy: impl FnOnce(&Path, &Path) -> Result<PathBuf>,
    ) -> Result<String> {
        let _lock = lock(&self.home)?;
        let target = self.signed_source()?;
        let (_, changes) = self.prepare(report, translations)?;
        let root = absolute(root)?;
        ensure_separate(&target.root, &root)?;
        let destination = owned_copy(&root, &target)?;
        fs::create_dir_all(&root)?;
        let scratch = tempfile::Builder::new().prefix("aeloc-cep-").tempdir_in(&root)?;
        let source = scratch.path().join("source");
        fs::create_dir(&source)?;
        copy_source(&target.root, &source)?;
        self.check_report(report)?;
        for (relative, expected) in &report.hashes {
            if relative == SIGNATURE {
                continue;
            }
            let raw = read_optional(&inside(&source, relative)?, MAX_FILE * 2)?;
            if raw.as_deref().map(digest) != *expected {
                return fail(format!("复制时扩展文件已变化，请重新读取界面文字：{relative}"));
            }
        }
        for (relative, data) in changes {
            let path = inside(&source, &relative)?;
            atomic_write(&path, &data, path.exists())?;
        }
        let manifest_path = inside(&source, MANIFEST)?;
        let document = Text::decode(&read(&manifest_path, MAX_FILE)?)?;
        let bundle = destination.file_name().and_then(|name| name.to_str()).unwrap_or_default();
        let (localized, menus) =
            Manifest::parse(&document.value)?.localized(&document.value, bundle, &target.name)?;
        atomic_write(&manifest_path, &document.encode(&localized)?, true)?;
        atomic_write(&inside(&source, OWNER_FILE)?, target.key.as_bytes(), false)?;

        let signed_package = sign_copy(&source, scratch.path())?;
        let prepared = scratch.path().join("prepared");
        fs::create_dir(&prepared)?;
        extract_package(&signed_package, &prepared)?;
        let signed = inspect(&prepared)?;
        let ownership = read(&inside(&prepared, OWNER_FILE)?, 256)?;
        if !signed.signed || signed.identifier != bundle || ownership != target.key.as_bytes() {
            return fail("CEP 签名包缺少汉化副本的签名或所有权记录");
        }

        self.check_report(report)?;
        let previous = scratch.path().join("previous");
        if owned_copy(&root, &target)?.exists() {
            fs::rename(&destination, &previous)?;
        }
        if let Err(error) = fs::rename(&prepared, &destination) {
            if previous.exists() && fs::rename(&previous, &destination).is_err() {
                return fail(format!(
                    "安装失败，上一版副本保留在：{}",
                    scratch.keep().join("previous").display()
                ));
            }
            return Err(error.into());
        }
        Ok(menus)
    }
}

fn ensure_separate(source: &Path, root: &Path) -> Result<()> {
    let source = identity_path(source);
    if root.ancestors().any(|ancestor| identity_path(ancestor) == source) {
        return fail("汉化副本须安装在原扩展目录之外");
    }
    Ok(())
}

fn owned_copy(root: &Path, target: &Target) -> Result<PathBuf> {
    let relative = format!("{COPY_PREFIX}p{}", &target.key[..24]);
    let destination = inside(root, &relative)?;
    if destination.try_exists()?
        && (!destination.is_dir()
            || read_optional(&inside(&destination, OWNER_FILE)?, 256)?.as_deref()
                != Some(target.key.as_bytes())) {
        return fail("汉化副本目录已被占用，请检查同名 CEP 扩展");
    }
    Ok(destination)
}

fn copy_source(source: &Path, destination: &Path) -> Result<()> {
    let mut stack = vec![String::new()];
    let mut members = 0usize;
    let mut bytes = 0u64;
    while let Some(relative) = stack.pop() {
        let folder = if relative.is_empty() {
            source.to_owned()
        } else {
            inside(source, &relative)?
        };
        for entry in fs::read_dir(folder)? {
            let entry = entry?;
            let name = entry.file_name();
            let name = name.to_str().ok_or_else(|| Error::Invalid("扩展包含无效文件名".into()))?;
            if relative.is_empty()
                && matches!(name.to_ascii_lowercase().as_str(), "meta-inf" | ".debug" | "mimetype") {
                continue;
            }
            let child = if relative.is_empty() {
                name.to_owned()
            } else {
                format!("{relative}/{name}")
            };
            let original = inside(source, &child)?;
            let copy = inside(destination, &child)?;
            let metadata = fs::metadata(&original)?;
            members += 1;
            if members > MAX_MEMBERS {
                return fail("CEP 扩展文件数量超过上限");
            }
            if metadata.is_dir() {
                fs::create_dir(&copy)?;
                stack.push(child);
            } else if metadata.is_file() {
                bytes = bytes.checked_add(metadata.len()).filter(|&size| size <= MAX_ARCHIVE)
                    .ok_or_else(|| Error::Invalid("CEP 扩展文件超过大小上限".into()))?;
                let mut input = File::open(original)?.take(metadata.len() + 1);
                let mut output = OpenOptions::new().write(true).create_new(true).open(copy)?;
                if io::copy(&mut input, &mut output)? != metadata.len() {
                    return fail("复制时扩展文件大小已变化");
                }
            } else {
                return fail("CEP 扩展包含非普通文件");
            }
        }
    }
    Ok(())
}

fn extract_package(package: &Path, root: &Path) -> Result<()> {
    let mut archive = ZipArchive::new(File::open(package)?).map_err(archive_error)?;
    if archive.len() > MAX_MEMBERS {
        return fail("CEP 签名包文件数量超过上限");
    }
    let mut paths = BTreeSet::new();
    let mut size = 0u64;
    for directory in 0..archive.len() {
        let mut member = archive.by_index(directory).map_err(archive_error)?;
        if member.enclosed_name().is_none() || member.is_symlink() {
            return fail("CEP 签名包包含无效文件路径");
        }
        let relative = member.name().trim_end_matches('/');
        let path = inside(root, relative)?;
        if !paths.insert(identity_path(&path)) {
            return fail("CEP 签名包包含重复文件路径");
        }
        if member.is_dir() {
            fs::create_dir_all(path)?;
            continue;
        }
        let member_size = member.size();
        size = size.checked_add(member_size).filter(|&size| size <= MAX_ARCHIVE)
            .ok_or_else(|| Error::Invalid("CEP 签名包超过大小上限".into()))?;
        let parent = path.parent().ok_or_else(|| Error::Invalid("CEP 签名包缺少目标目录".into()))?;
        fs::create_dir_all(parent)?;
        let mut output = OpenOptions::new().create_new(true).write(true).open(path)?;
        if io::copy(&mut member.by_ref().take(member_size + 1), &mut output)? != member_size {
            return fail("CEP 签名包文件大小与记录不符");
        }
        output.flush()?;
    }
    if !inside(root, SIGNATURE)?.is_file() {
        return fail("CEP 签名包缺少签名文件");
    }
    Ok(())
}

fn archive_error(error: zip::result::ZipError) -> Error {
    Error::Invalid(format!("CEP 签名包无法读取：{error}"))
}

fn sign(signer: &[u8], source: &Path, scratch: &Path) -> Result<PathBuf> {
    let executable = scratch.join("ZXPSignCmd.exe");
    atomic_write(&executable, signer, false)?;
    let certificate = scratch.join("local.p12");
    let package = scratch.join("localized.zxp");
    let mut random = [0; 24];
    getrandom::fill(&mut random)
        .map_err(|error| Error::Invalid(format!("无法生成本地证书密码：{error}")))?;
    let password = hex::encode(random);
    let mut command = Command::new(&executable);
    command.args(["-selfSignedCert", "US", "Local", "AeLocalizer", "Local CEP", &password]).arg(&certificate);
    run_signer(command, scratch, "创建本地证书")?;
    let mut command = Command::new(&executable);
    command.arg("-sign").arg(source).arg(&package).arg(&certificate).arg(&password);
    run_signer(command, scratch, "签名汉化副本")?;
    let mut command = Command::new(&executable);
    // 本地证书没有在线撤销服务，仍需校验生成的 ZXP 签名。
    command.arg("-verify").arg(&package).arg("-skipOnlineRevocationChecks");
    run_signer(command, scratch, "校验汉化副本签名")?;
    Ok(package)
}

fn run_signer(mut command: Command, scratch: &Path, action: &str) -> Result<()> {
    command.current_dir(scratch).stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x08000000);
    }
    let mut child = command.spawn()?;
    let deadline = Instant::now() + Duration::from_secs(90);
    loop {
        match child.try_wait() {
            Ok(Some(status)) if status.success() => return Ok(()),
            Ok(Some(status)) => return fail(format!("Adobe ZXPSignCmd 无法{action}（{status}）")),
            Ok(None) if Instant::now() < deadline => std::thread::sleep(Duration::from_millis(50)),
            Ok(None) => {
                let _ = child.kill();
                let _ = child.wait();
                return fail(format!("Adobe ZXPSignCmd {action}超时"));
            }
            Err(error) => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(error.into());
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn verified_package_fixture_installs_updates_and_removes_only_its_copy() {
        let work = tempfile::tempdir().unwrap();
        let source = work.path().join("vendor");
        fs::create_dir_all(source.join("CSXS")).unwrap();
        fs::create_dir(source.join("META-INF")).unwrap();
        let manifest = br#"<ExtensionManifest ExtensionBundleId="demo.panel"><ExtensionList><Extension Id="demo.panel.main"/></ExtensionList><DispatchInfoList><Extension Id="demo.panel.main"><DispatchInfo><Resources><MainPath>index.html</MainPath></Resources><UI><Menu>Demo &amp; Tools</Menu></UI></DispatchInfo></Extension></DispatchInfoList></ExtensionManifest>"#;
        let page = b"<html><body><button>Apply</button></body></html>";
        fs::write(source.join(MANIFEST), manifest).unwrap();
        fs::write(source.join("index.html"), page).unwrap();
        fs::write(source.join(SIGNATURE), b"vendor signature").unwrap();
        let localizer =
            Localizer::new(inspect(&source).unwrap(), work.path().join("profile")).unwrap();
        let report = localizer.scan().unwrap();
        let root = work.path().join("extensions");
        for (translation, unicode) in [("应用", r"\u5e94\u7528"), ("确定", r"\u786e\u5b9a")] {
            let words = Translations::from([("Apply".into(), translation.into())]);
            let menus = localizer
                .install_with(&report, &words, &root, |staged, scratch| {
                    assert!(!staged.join(SIGNATURE).exists());
                    let path = scratch.join("fixture.zxp");
                    let mut writer = zip::ZipWriter::new(File::create(&path)?);
                    let options = zip::write::SimpleFileOptions::default();
                    for relative in [MANIFEST, "index.html", crate::OVERLAY, OWNER_FILE] {
                        writer
                            .start_file(relative, options)
                            .map_err(archive_error)?;
                        writer.write_all(&fs::read(staged.join(relative))?)?;
                    }
                    writer
                        .start_file(SIGNATURE, options)
                        .map_err(archive_error)?;
                    writer.write_all(b"fixture signature")?;
                    writer.finish().map_err(archive_error)?;
                    Ok(path)
                })
                .unwrap();
            assert_eq!(menus, "Demo & Tools (简体中文)");
            let installed = owned_copy(&root, localizer.target()).unwrap();
            let copy = inspect(&installed).unwrap();
            assert!(localizer.signed_copy_installed(&root).unwrap());
            assert_ne!(copy.identifier, localizer.target().identifier);
            let contents = fs::read_to_string(installed.join(MANIFEST)).unwrap();
            assert_eq!(
                contents
                    .matches(&format!("Id=\"{}.1\"", copy.identifier))
                    .count(),
                2
            );
            assert!(contents.contains("Demo &amp; Tools (简体中文)"));
            assert!(
                fs::read_to_string(installed.join(crate::OVERLAY))
                    .unwrap()
                    .contains(unicode)
            );
            assert_eq!(
                fs::read(installed.join(SIGNATURE)).unwrap(),
                b"fixture signature"
            );
        }
        assert!(localizer.remove_signed_copy(&root).unwrap());
        assert!(!localizer.signed_copy_installed(&root).unwrap());
        assert_eq!(fs::read(source.join(MANIFEST)).unwrap(), manifest);
        assert_eq!(fs::read(source.join("index.html")).unwrap(), page);
        assert_eq!(
            fs::read(source.join(SIGNATURE)).unwrap(),
            b"vendor signature"
        );
    }
}
