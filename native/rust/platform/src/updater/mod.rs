mod install;

use std::{cmp::Ordering, fs, io::{self, Read, Write}, path::{Path, PathBuf}, time::Duration};

use reqwest::{StatusCode, Url, blocking::{Client, Response}, redirect::Policy};
use serde::Serialize;
use serde_json::{Map, Value};
use sha2::{Digest, Sha256};
use thiserror::Error;

pub use install::{
    InstallLaunch, StagedUpdate, apply_staged_update, can_self_update, launch_install,
    launch_install_with_workbench, run_install_helper, run_install_helper_with_workbench,
    stage_verified_archive, user_install_dir,
};

pub const APP_VERSION: &str = "1.0.42";
pub const DEFAULT_UPDATE_REPOSITORY: &str = "LUXU218/AeLocalizer";
const SHORT_TIMEOUT: Duration = Duration::from_secs(8);
const DOWNLOAD_TIMEOUT: Duration = Duration::from_secs(30);
const CHUNK_SIZE: usize = 64 * 1024;
const MAX_MANIFEST: u64 = 8 * 1024 * 1024;

#[derive(Debug, Error)]
pub enum UpdateError {
    #[error("{0}")]
    Invalid(String),
    #[error("网络请求失败：{0}")]
    Network(#[from] reqwest::Error),
    #[error("更新文件操作失败：{0}")]
    Io(#[from] io::Error),
    #[error("更新压缩包无效：{0}")]
    Zip(#[from] zip::result::ZipError),
    #[error("更新清单无法读取：{0}")]
    Manifest(#[from] serde_json::Error),
}

fn invalid(message: impl Into<String>) -> UpdateError {
    UpdateError::Invalid(message.into())
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize)]
pub struct UpdateInfo {
    pub has_update: bool,
    pub latest: String,
    pub download_url: String,
    pub sha256: String,
    pub notes: String,
}

pub fn normalize_github_repository(input: &str) -> Result<String, UpdateError> {
    let input = input.trim();
    let input = input.strip_suffix('/').unwrap_or(input);
    if input.is_empty() {
        return Ok(String::new());
    }
    let lower = input.to_ascii_lowercase();
    let repository = if let Some(address) = lower.strip_prefix("https://github.com/") {
        let start = input.len() - address.len();
        let components: Vec<_> = address.split('/').collect();
        let mut value = match components.as_slice() {
            [owner, name] | [owner, name, "releases"] | [owner, name, "releases", "latest"] => {
                &input[start..start + owner.len() + 1 + name.len()]
            }
            _ => "",
        };
        if value.to_ascii_lowercase().ends_with(".git") {
            value = &value[..value.len() - 4];
        }
        value
    } else {
        input
    };
    if let Some((owner, name)) = repository.split_once('/')
        && owner.split('-')
            .all(|part| !part.is_empty() && part.bytes().all(|byte| byte.is_ascii_alphanumeric()))
        && !matches!(name, "" | "." | "..")
        && name.bytes().all(|byte| byte.is_ascii_alphanumeric() || b"_.-".contains(&byte)) {
        return Ok(repository.to_owned());
    }
    Err(invalid("请输入 GitHub 仓库地址或 owner/repo"))
}

pub fn compare_versions(left: &str, right: &str) -> i8 {
    fn prefixes(version: &str) -> impl Iterator<Item = &str> {
        version.trim().trim_start_matches(['v', 'V']).split('.')
            .map(|segment| {
                let segment = segment.trim();
                let digits = segment.bytes().take_while(u8::is_ascii_digit).count();
                segment[..digits].trim_start_matches('0')
            })
    }
    let mut left = prefixes(left);
    let mut right = prefixes(right);
    loop {
        let (first, second) = match (left.next(), right.next()) {
            (None, None) => return 0,
            (first, second) => (first.unwrap_or(""), second.unwrap_or("")),
        };
        match first.len().cmp(&second.len()).then_with(|| first.cmp(second)) {
            Ordering::Equal => {}
            Ordering::Less => return -1,
            Ordering::Greater => return 1,
        }
    }
}

fn text_field(object: &Map<String, Value>, name: &str) -> String {
    match object.get(name) {
        None | Some(Value::Null | Value::Bool(false)) => String::new(),
        Some(Value::String(text)) => text.clone(),
        Some(Value::Number(number)) if number.as_f64() == Some(0.0) => String::new(),
        Some(value) => value.to_string(),
    }
}

pub fn parse_manifest(raw: &[u8]) -> Result<Map<String, Value>, UpdateError> {
    let value: Value = serde_json::from_str(&String::from_utf8_lossy(raw))?;
    let Value::Object(mut manifest) = value else {
        return Err(invalid("清单不是 JSON 对象"));
    };
    let version = required_version(&manifest)?;
    manifest.insert("version".to_owned(), Value::String(version));
    Ok(manifest)
}

fn required_version(manifest: &Map<String, Value>) -> Result<String, UpdateError> {
    let version = text_field(manifest, "version");
    let version = version.trim();
    if version.is_empty() {
        return Err(invalid("清单缺 version 字段"));
    }
    Ok(version.to_owned())
}

pub fn check(app_version: &str, manifest: &Map<String, Value>) -> Result<UpdateInfo, UpdateError> {
    let latest = required_version(manifest)?;
    Ok(UpdateInfo {
        has_update: compare_versions(&latest, app_version) > 0,
        latest,
        download_url: text_field(manifest, "url"),
        sha256: text_field(manifest, "sha256").trim().to_ascii_lowercase(),
        notes: text_field(manifest, "notes"),
    })
}

fn release_notes(body: &str) -> String {
    let lines: Vec<_> = body.lines().collect();
    let mut section: Option<(usize, usize)> = None;
    let mut fence: Option<(u8, usize)> = None;
    for (index, &line) in lines.iter().enumerate() {
        let marker = line.trim_start_matches(' ');
        if line.len() - marker.len() > 3 {
            continue;
        }
        let bytes = marker.as_bytes();
        let kind = bytes.first().copied().unwrap_or_default();
        let width = bytes.iter().take_while(|&&byte| byte == kind).count();
        if let Some((open_kind, open_width)) = fence {
            if kind == open_kind && width >= open_width && marker[width..].trim().is_empty() {
                fence = None;
            }
            continue;
        }
        if matches!(kind, b'`' | b'~') && width >= 3 {
            fence = Some((kind, width));
            continue;
        }
        if kind != b'#' || width > 6 {
            continue;
        }
        let heading = &marker[width..];
        if !heading.is_empty() && !heading.starts_with([' ', '\t']) {
            continue;
        }
        if let Some((start, level)) = section {
            if width <= level {
                return lines[start..index].join("\n").trim().to_owned();
            }
        } else {
            let heading = heading.trim();
            let before_hashes = heading.trim_end_matches('#');
            let heading = if before_hashes.ends_with([' ', '\t']) {
                before_hashes.trim_end_matches([' ', '\t'])
            } else {
                heading
            };
            if heading == "本版更新" {
                section = Some((index + 1, width));
            }
        }
    }
    section.map_or_else(String::new, |(start, _)| {
        lines[start..].join("\n").trim().to_owned()
    })
}

pub fn select_github_release(
    repository: &str,
    app_version: &str,
    release: &Value,
) -> Result<UpdateInfo, UpdateError> {
    let repository = normalize_github_repository(repository)?;
    if !release.is_object() || ["draft", "prerelease"].iter()
        .any(|key| !matches!(release[*key], Value::Bool(false) | Value::Null)) {
        return Err(invalid("GitHub 未返回正式版本"));
    }
    let tag = release["tag_name"].as_str().unwrap_or("");
    let version = tag.strip_prefix(['v', 'V']).unwrap_or(tag);
    let valid_segment =
        |segment: &str| !segment.is_empty() && segment.bytes().all(|b| b.is_ascii_digit());
    if version.split('.').count() != 3 || !version.split('.').all(valid_segment) {
        return Err(invalid("GitHub 版本标签格式无效，应为 vX.Y.Z"));
    }
    let mut result = UpdateInfo {
        latest: version.to_owned(),
        has_update: compare_versions(version, app_version) > 0,
        ..UpdateInfo::default()
    };
    if !result.has_update {
        return Ok(result);
    }

    let name = format!("AeLocalizer-{version}-win64.zip");
    let asset = release["assets"].as_array().into_iter().flatten()
        .find(|item| item["name"] == name && item["state"] == "uploaded")
        .ok_or_else(|| invalid(format!("v{version} 缺少 Windows x64 更新包 {name}")))?;
    let digest = asset["digest"].as_str().unwrap_or("").to_ascii_lowercase();
    let digest = digest.strip_prefix("sha256:").filter(|digest| valid_digest(digest))
        .ok_or_else(|| invalid(format!("v{version} 的更新包缺少有效的 SHA-256 摘要")))?;

    let url = asset["browser_download_url"].as_str().unwrap_or("");
    let prefix = format!("https://github.com/{repository}/");
    let resource = format!("releases/download/{tag}/{name}");
    if !url.get(..prefix.len()).is_some_and(|value| value.eq_ignore_ascii_case(&prefix))
        || url.get(prefix.len()..) != Some(resource.as_str()) {
        return Err(invalid("GitHub 更新包的下载地址无效"));
    }
    result.download_url = url.to_owned();
    result.sha256 = digest.to_owned();
    result.notes = release_notes(release["body"].as_str().unwrap_or(""));
    Ok(result)
}

pub fn fetch_manifest(
    url: &str,
    timeout: Duration,
    direct: bool,
) -> Result<Map<String, Value>, UpdateError> {
    parse_manifest(&read_response(url, timeout, direct)?)
}

pub fn check_github_release(repository: &str, app_version: &str) -> Result<UpdateInfo, UpdateError> {
    let repo = normalize_github_repository(repository)?;
    if repo.is_empty() {
        return Err(invalid("未配置 GitHub 仓库"));
    }
    let endpoint = format!("https://api.github.com/repos/{repo}/releases/latest");
    let raw = match read_response(&endpoint, SHORT_TIMEOUT, false) {
        Err(UpdateError::Network(error)) if error.status() == Some(StatusCode::NOT_FOUND) => {
            return Err(invalid("未找到公开的正式版本，请检查仓库地址及 Releases"));
        }
        result => result?,
    };
    select_github_release(&repo, app_version, &serde_json::from_slice(&raw)?)
}

fn open_response(url: &str, timeout: Duration, direct: bool) -> Result<Response, UpdateError> {
    let policy = Policy::custom(|attempt| {
        if attempt.previous().len() >= 10 {
            return attempt.error("too many redirects");
        }
        if attempt.url().scheme() != "https"
            && attempt.previous().iter().any(|url| url.scheme() == "https") {
            return attempt.error("HTTPS downgrade");
        }
        attempt.follow()
    });
    let builder = Client::builder().redirect(policy).connect_timeout(timeout).timeout(timeout)
        .user_agent("AeLocalizer-Updater");
    let builder = if direct { builder.no_proxy() } else { builder };
    let client = builder.build()?;
    Ok(client.get(url).send()?.error_for_status()?)
}

fn read_response(url: &str, timeout: Duration, direct: bool) -> Result<Vec<u8>, UpdateError> {
    fn read(mut response: impl Read) -> Result<Vec<u8>, UpdateError> {
        let mut raw = Vec::new();
        response.by_ref().take(MAX_MANIFEST + 1).read_to_end(&mut raw)?;
        if raw.len() as u64 > MAX_MANIFEST {
            return Err(invalid("更新清单过大"));
        }
        Ok(raw)
    }
    with_direct_retry(direct, |mode| read(open_response(url, timeout, mode)?))
}

fn with_direct_retry<T>(direct: bool, call: impl Fn(bool) -> Result<T, UpdateError>) -> Result<T, UpdateError> {
    match call(direct) {
        Err(UpdateError::Network(_) | UpdateError::Io(_)) if !direct => {
            eprintln!("更新服务请求失败，尝试直连");
            call(true)
        }
        result => result,
    }
}

pub fn download_verified(
    info: &UpdateInfo,
    dest_dir: &Path,
    progress: impl FnMut(u64, i16),
) -> Result<PathBuf, UpdateError> {
    if !info.has_update
        || !valid_digest(&info.sha256)
        || !Url::parse(&info.download_url).is_ok_and(|url| url.scheme() == "https") {
        return Err(invalid("缺少可校验的更新包"));
    }
    download(&info.download_url, dest_dir, &info.sha256, progress, DOWNLOAD_TIMEOUT, false)
}

pub fn download(
    url: &str,
    dest_dir: &Path,
    sha256: &str,
    mut progress: impl FnMut(u64, i16),
    timeout: Duration,
    direct: bool,
) -> Result<PathBuf, UpdateError> {
    let parsed = Url::parse(url).map_err(|_| invalid("更新包的下载地址无效"))?;
    if !matches!(parsed.scheme(), "https" | "http") {
        return Err(invalid("更新包的下载地址无效"));
    }
    let candidate = parsed.path_segments().and_then(|mut segments| segments.next_back()).unwrap_or("");
    let name = candidate.replace(['\\', '/', ':', '*', '?', '"', '<', '>', '|'], "_");
    let name = name.trim();
    let name = if ordinary_component(name) {
        name
    } else {
        "aeloc-update.bin"
    };
    let hash = sha256.trim().to_ascii_lowercase();
    if !hash.is_empty() && !valid_digest(&hash) {
        return Err(invalid("更新包缺少有效的 SHA-256 摘要"));
    }
    let mut response = with_direct_retry(direct, |mode| open_response(url, timeout, mode))?;
    let expected = response.content_length();
    publish_download(&mut response, expected, dest_dir, name, &hash, &mut progress)
}

fn publish_download(
    mut reader: impl Read,
    expected: Option<u64>,
    dest_dir: &Path,
    name: &str,
    hash: &str,
    mut progress: impl FnMut(u64, i16),
) -> Result<PathBuf, UpdateError> {
    let target = dest_dir.join(name);
    fs::create_dir_all(dest_dir)?;
    let mut staged = tempfile::Builder::new().suffix(".part").tempfile_in(dest_dir)?;
    let mut hasher = Sha256::new();
    let mut total = 0_u64;
    let mut chunk = [0_u8; CHUNK_SIZE];
    loop {
        let size = reader.read(&mut chunk)?;
        if size == 0 {
            break;
        }
        staged.write_all(&chunk[..size])?;
        hasher.update(&chunk[..size]);
        total += size as u64;
        let percent = expected.filter(|size| *size > 0).map_or(-1, |size| {
            (total.saturating_mul(100) / size).min(100) as i16
        });
        progress(total, percent);
    }
    if expected.is_some_and(|size| size != total) {
        return Err(invalid("更新包下载不完整"));
    }
    verify_digest(hasher, hash)?;
    staged.as_file().sync_all()?;
    staged.persist(&target).map_err(|error| error.error)?;
    Ok(target)
}

fn valid_digest(digest: &str) -> bool {
    digest.len() == 64 && digest.bytes().all(|byte| byte.is_ascii_hexdigit())
}

fn verify_digest(hasher: Sha256, expected: &str) -> Result<(), UpdateError> {
    let digest = hex::encode(hasher.finalize());
    if !expected.is_empty() && !digest.eq_ignore_ascii_case(expected) {
        return Err(invalid(format!("更新包校验不符（sha256 {}…）", &digest[..12])));
    }
    Ok(())
}

use crate::file_names::ordinary_component;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_verified_downloads_replace_the_final_file() {
        let root = tempfile::tempdir().unwrap();
        let name = "update.zip";
        let contents = b"verified update payload";
        let hash = hex::encode(Sha256::digest(contents));
        let mut progress = Vec::new();
        let path = publish_download(
            contents.as_slice(),
            Some(contents.len() as u64),
            root.path(),
            name,
            &hash,
            |size, percent| progress.push((size, percent)),
        )
        .unwrap();

        assert_eq!(path, root.path().join(name));
        assert_eq!(fs::read(&path).unwrap(), contents);
        assert_eq!(progress, [(contents.len() as u64, 100)]);

        for (body, length) in [
            (b"tampered".as_slice(), Some(8)),
            (contents.as_slice(), Some(500)),
        ] {
            assert!(publish_download(body, length, root.path(), name, &hash, |_, _| {}).is_err());
            assert_eq!(fs::read(&path).unwrap(), contents);
            assert_eq!(fs::read_dir(root.path()).unwrap().count(), 1);
        }
    }
}
