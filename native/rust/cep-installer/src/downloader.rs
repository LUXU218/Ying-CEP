use crate::catalog::InstallerCatalog;
use crate::paths::{is_link, metadata};
use reqwest::StatusCode;
use reqwest::blocking::Client;
use reqwest::header::{CONTENT_RANGE, RANGE};
use sha2::{Digest, Sha256};
use std::fs::{self, File, OpenOptions};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::thread;
use std::time::{Duration, Instant};

#[derive(Debug, Default)]
pub struct TransferControl {
    paused: AtomicBool,
    cancelled: AtomicBool,
}

impl TransferControl {
    pub fn new() -> Arc<Self> { Arc::new(Self::default()) }

    pub fn toggle_pause(&self) -> bool { !self.paused.fetch_xor(true, Ordering::SeqCst) }

    pub fn cancel(&self) {
        self.cancelled.store(true, Ordering::SeqCst);
        self.paused.store(false, Ordering::SeqCst);
    }

    pub fn is_paused(&self) -> bool { self.paused.load(Ordering::SeqCst) }

    pub fn is_cancelled(&self) -> bool { self.cancelled.load(Ordering::SeqCst) }

    pub fn wait_if_paused(&self) -> Result<(), String> {
        while self.is_paused() && !self.is_cancelled() {
            thread::sleep(Duration::from_millis(120));
        }
        if self.is_cancelled() {
            return Err("已取消操作，未完成的下载进度已保留，下次打开可断点续传。".into());
        }
        Ok(())
    }
}

#[derive(Debug, Clone)]
pub struct TransferProgress {
    pub downloaded_bytes: u64,
    pub total_bytes: u64,
    pub speed_bps: u64,
    pub eta_seconds: Option<u64>,
    pub source_label: String,
    pub resumed: bool,
}

pub fn sha256_file(path: &Path) -> Result<String, String> {
    let file = File::open(path).map_err(|e| format!("无法打开文件 {}：{e}", path.display()))?;
    let mut reader = std::io::BufReader::with_capacity(1024 * 1024, file);
    let mut hasher = Sha256::new();
    std::io::copy(&mut reader, &mut hasher).map_err(|e| format!("读取文件校验失败 {}：{e}", path.display()))?;
    Ok(hex::encode(hasher.finalize()))
}

pub fn valid_sha256(hash: &str) -> bool {
    crate::paths::hex_id(hash.trim(), 64)
}

pub fn hash_matches(path: &Path, expected_hex: &str) -> Result<bool, String> {
    if !valid_sha256(expected_hex) {
        return Err(format!("清单未提供有效的 SHA-256，无法校验 {}。", path.display()));
    }
    Ok(sha256_file(path)?.eq_ignore_ascii_case(expected_hex.trim()))
}

pub fn validate_download_url(raw: &str) -> Result<(), String> {
    let trimmed = raw.trim();
    let parsed = reqwest::Url::parse(trimmed)
        .map_err(|_| format!("在线地址格式无效：{trimmed}"))?;
    let host = parsed.host_str()
        .ok_or_else(|| format!("在线地址缺少有效主机名：{trimmed}"))?;
    match parsed.scheme() {
        "https" => Ok(()),
        "http" => {
            let bare = host.trim_matches(|c| c == '[' || c == ']');
            let loopback = bare.eq_ignore_ascii_case("localhost")
                || bare.parse::<std::net::IpAddr>().is_ok_and(|ip| ip.is_loopback());
            if loopback { Ok(()) } else {
                Err(format!("在线清单与安装包下载仅允许 HTTPS，已拒绝明文 HTTP 地址：{trimmed}"))
            }
        }
        _ => Err(format!("不受支持的在线地址协议：{trimmed}")),
    }
}

pub fn build_http_client() -> Result<Client, String> {
    let redirect = reqwest::redirect::Policy::custom(|attempt| {
        if attempt.previous().len() >= 10 {
            return attempt.error("下载重定向次数过多。");
        }
        if attempt.previous().first().is_some_and(|url| url.scheme() == "https")
            && attempt.url().scheme() != "https"
        {
            return attempt.error("HTTPS 下载不能重定向到非加密地址。");
        }
        match validate_download_url(attempt.url().as_str()) {
            Ok(()) => attempt.follow(),
            Err(err) => attempt.error(err),
        }
    });
    Client::builder().redirect(redirect).connect_timeout(Duration::from_secs(20)).timeout(Duration::from_secs(3600))
        .user_agent("AeLocalizerSetup/1.0").build().map_err(|e| format!("初始化网络客户端失败：{e}"))
}

pub type CatalogSource = (InstallerCatalog, String, Option<PathBuf>);

pub fn resolve_catalog(source: Option<&str>, offline: Option<&Path>) -> Result<CatalogSource, String> {
    let local = offline.map(Path::to_owned);
    if let Some(src) = source.map(str::trim) {
        let hint = "已载入指定安装清单".into();
        if src.starts_with("http://") || src.starts_with("https://") {
            validate_download_url(src)?;
            let response = build_http_client()?.get(src).timeout(Duration::from_secs(20)).send()
                .map_err(|e| format!("无法连接在线清单 {src}：{e}"))?;
            if !response.status().is_success() {
                return Err(format!("在线清单返回异常状态码：{}", response.status()));
            }
            let body = response.text().map_err(|e| format!("读取在线清单内容失败：{e}"))?;
            return Ok((InstallerCatalog::from_json_str(&body)?, hint, local));
        }
        let path = Path::new(src);
        let parent = path.parent().filter(|p| !p.as_os_str().is_empty()).unwrap_or(Path::new("."));
        return Ok((InstallerCatalog::load_from_file(path)?, hint, Some(offline.unwrap_or(parent).to_owned())));
    }
    let exe = std::env::current_exe().map_err(|e| format!("无法定位当前安装器：{e}"))?;
    if let Some(dir) = offline.or_else(|| exe.parent()) {
        let path = dir.join("installer-catalog.json");
        if path.try_exists().map_err(|e| format!("无法读取清单 {}：{e}", path.display()))? {
            return Ok((InstallerCatalog::load_from_file(&path)?, format!("离线清单：{}", dir.display()), Some(dir.into())));
        }
    }
    Ok((InstallerCatalog::builtin_default(), "仅预览，请导入含 installer-catalog.json 的目录".into(), local))
}

// 优先按原名查找。只有压缩包允许改名，且大小与 SHA-256 必须同时一致。
pub fn find_offline_package(
    sources: &[PathBuf], name: &str, archive_size: Option<u64>, digest: &str,
) -> Result<Option<PathBuf>, String> {
    for src in sources {
        let candidates = if src.is_dir() {
            vec![src.join(name), src.join("packages").join(name)]
        } else if src.file_name().is_some_and(|n| n.eq_ignore_ascii_case(name)) {
            vec![src.clone()]
        } else {
            continue;
        };
        for path in candidates {
            if !path.try_exists().map_err(|e| format!("无法检查离线包 {}：{e}", path.display()))? { continue; }
            if hash_matches(&path, digest)? { return Ok(Some(path)); }
            let error = format!("离线包 {} 校验未通过（SHA-256 不匹配）。", path.display());
            if archive_size.is_some() { return Err(error); }
            eprintln!("{error} 将继续查找 VC++ 运行库。");
        }
    }
    let Some(size) = archive_size.filter(|&n| n > 0) else { return Ok(None) };
    for src in sources {
        if src.is_file() {
            if src.metadata().map_err(|e| e.to_string())?.len() == size && hash_matches(src, digest)? {
                return Ok(Some(src.clone()));
            }
        } else if src.is_dir() {
            for item in crate::paths::entries(src)? {
                let (entry, meta) = item?;
                let path = entry.path();
                if !path.extension().is_some_and(|s| s.eq_ignore_ascii_case("zip") || s.eq_ignore_ascii_case("zxp")) {
                    continue;
                }
                if meta.is_file() && meta.len() == size && hash_matches(&path, digest)? {
                    return Ok(Some(path));
                }
            }
        }
    }
    Ok(None)
}

impl TransferProgress {
    fn complete(size: u64, source_label: String, resumed: bool) -> Self {
        Self {
            downloaded_bytes: size, total_bytes: size, speed_bps: 0, eta_seconds: Some(0), source_label, resumed,
        }
    }
}

pub fn download_with_resume(
    urls: &[String], dest: &Path, expected_size: u64, expected_sha256: &str,
    control: &TransferControl, mut report: impl FnMut(TransferProgress),
) -> Result<PathBuf, String> {
    if !valid_sha256(expected_sha256) { return Err("清单缺少有效的 SHA-256，无法下载并验证安装包。".into()); }
    if let Some(parent) = dest.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("无法创建下载目录 {}：{e}", parent.display()))?;
    }
    if let Some(size) = file_size(dest)? && hash_matches(dest, expected_sha256)? {
        report(TransferProgress::complete(size, "复用已下载本地缓存".into(), true));
        return Ok(dest.into());
    }
    if urls.is_empty() { return Err("没有可用的下载地址，请导入本地离线包或检查清单配置。".into()); }
    for url in urls { validate_download_url(url)?; }

    let mut part = dest.as_os_str().to_owned();
    part.push(".part");
    let part = Path::new(&part);
    let client = build_http_client()?;
    let mut last_error = String::new();
    let (mut stalled, mut mirror) = (0, 0);

    // 有进展时留在同一镜像续传，无进展时轮换两轮。每个包最多请求 30 次。
    for attempt in 1..=30 {
        control.wait_if_paused()?;
        let url = &urls[mirror];
        let label = if crate::mam2::CHECKPOINTS.iter().any(|item| &item.url == url) {
            "Hugging Face · MAM2 作者仓库".to_owned()
        } else if url.starts_with("https://github.com/LUXU218/Ying-CEP/releases/download/") {
            "GitHub · 映运行库".to_owned()
        } else {
            format!("镜像源 {}/{}", mirror + 1, urls.len())
        };
        let before = file_size(part)?.unwrap_or(0);
        let target = DownloadTarget { part, expected_size, expected_sha256, control, label: &label };
        match target.download(&client, url, before, &mut report) {
            Ok(progress) => {
                fs::rename(part, dest).map_err(|e| format!("无法保存校验完成的安装包 {}：{e}", dest.display()))?;
                report(progress);
                return Ok(dest.into());
            }
            Err(err) if control.is_cancelled() => return Err(err),
            Err(err) => last_error = format!("{label}（{url}）：{err}"),
        }
        eprintln!("{last_error}");
        if file_size(part)?.unwrap_or(0) > before {
            stalled = 0;
        } else {
            stalled += 1;
            mirror = (mirror + 1) % urls.len();
        }
        if stalled == urls.len() * 2 || attempt == 30 { break; }
        thread::sleep(Duration::from_millis(350));
    }
    Err(format!("所有下载源均失败，已保留当前断点进度以便稍后重试。最后错误：{last_error}"))
}

struct DownloadTarget<'a> {
    part: &'a Path,
    expected_size: u64,
    expected_sha256: &'a str,
    control: &'a TransferControl,
    label: &'a str,
}

impl DownloadTarget<'_> {
    fn download(
        self, client: &Client, url: &str, mut existing: u64, report: &mut impl FnMut(TransferProgress),
    ) -> Result<TransferProgress, String> {
        let Self { part, expected_size, expected_sha256, control, label } = self;
        let completed = || format!("{label} · 断点校验完成");
        if expected_size > 0 && existing >= expected_size {
            if existing == expected_size && hash_matches(part, expected_sha256)? {
                return Ok(TransferProgress::complete(existing, completed(), true));
            }
            discard_part(part)?;
            existing = 0;
        }

        let mut req = client.get(url);
        if existing > 0 { req = req.header(RANGE, format!("bytes={existing}-")); }

        // 重定向后的临时签名地址不能出现在安装日志或用户截图中。
        let mut resp = req.send().map_err(|e| format!("网络连接失败：{}", e.without_url()))?;
        let status = resp.status();

        if status == StatusCode::RANGE_NOT_SATISFIABLE {
            if existing > 0 && hash_matches(part, expected_sha256)? {
                return Ok(TransferProgress::complete(existing, completed(), true));
            }
            discard_part(part)?;
            return Err("断点偏移失效，已自动重置准备重试。".into());
        }

        if !status.is_success() { return Err(format!("服务器返回 HTTP {status}")); }

        let partial = status == StatusCode::PARTIAL_CONTENT;
        let total_bytes = if partial {
            let range = resp.headers().get(CONTENT_RANGE).and_then(|v| v.to_str().ok());
            checked_range_total(range, existing, expected_size, resp.content_length())?
        } else {
            resp.content_length().unwrap_or(expected_size)
        };
        let resumed = partial && existing > 0;
        let initial = if resumed { existing } else { 0 };
        let mut progress = TransferProgress {
            downloaded_bytes: initial, total_bytes: total_bytes.max(initial), speed_bps: 0, eta_seconds: None,
            source_label: label.into(), resumed,
        };
        if file_size(part)?.unwrap_or(0) != existing {
            return Err("等待下载时断点文件已被修改，未写入当前响应。".into());
        }
        let mut file = if resumed {
            OpenOptions::new().append(true).open(part).map_err(|e| format!("无法打开断点文件继续写入：{e}"))?
        } else {
            // 服务器忽略 Range 时从头写入新文件，避免截断同名链接指向的内容。
            discard_part(part)?;
            File::create_new(part).map_err(|e| format!("无法创建下载临时文件：{e}"))?
        };

        let started = Instant::now();
        let mut last_tick = started;
        let mut buf = vec![0u8; 256 * 1024];
        report(progress.clone());
        loop {
            control.wait_if_paused()?;
            let n = resp.read(&mut buf).map_err(|e| format!("下载传输中断（已保存断点）：{e}"))?;
            if n == 0 { break; }
            progress.downloaded_bytes += n as u64;
            if expected_size > 0 && progress.downloaded_bytes > expected_size {
                drop(file);
                discard_part(part)?;
                return Err("下载内容超过清单声明的大小，已丢弃并切换下载源。".into());
            }
            file.write_all(&buf[..n]).map_err(|e| format!("写入目标盘失败（请检查剩余空间）：{e}"))?;
            if last_tick.elapsed() >= Duration::from_millis(120) {
                let received = progress.downloaded_bytes;
                let speed = ((received - initial) as f64 / started.elapsed().as_secs_f64()) as u64;
                progress.speed_bps = speed;
                progress.total_bytes = total_bytes.max(received);
                progress.eta_seconds = total_bytes.checked_sub(received).filter(|n| *n > 0)
                    .and_then(|n| n.checked_div(speed));
                report(progress.clone());
                last_tick = Instant::now();
            }
        }

        file.flush().map_err(|e| format!("刷新下载文件缓冲失败：{e}"))?;
        drop(file);
        let downloaded = progress.downloaded_bytes;
        if expected_size > 0 && downloaded != expected_size {
            return Err(format!(
                "下载字节数不完整（已收到 {downloaded}，预期 {expected_size}），保留断点重试。"
            ));
        }

        if !hash_matches(part, expected_sha256)? {
            discard_part(part)?;
            return Err("文件 SHA-256 校验失败，已丢弃损坏文件并切换备用源重试。".into());
        }

        Ok(TransferProgress::complete(downloaded, format!("{label} · 校验通过"), resumed))
    }
}

fn discard_part(path: &Path) -> Result<(), String> {
    match fs::remove_file(path) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(format!("无法移除无效的断点文件 {}：{e}", path.display())),
    }
}

fn file_size(path: &Path) -> Result<Option<u64>, String> {
    match metadata(path)? {
        Some(m) if is_link(&m) || !m.is_file() => Err(format!("下载路径不是普通文件：{}", path.display())),
        meta => Ok(meta.map(|m| m.len())),
    }
}

// 先核对响应区间再追加。偏移错误时保留已下载的部分，交给下一个镜像继续。
pub(crate) fn checked_range_total(
    header: Option<&str>, offset: u64, expected_size: u64, content_length: Option<u64>,
) -> Result<u64, String> {
    let invalid = "服务器返回的续传范围与本地断点不符。";
    let (unit, range) = header.ok_or(invalid)?.trim().split_once(' ').ok_or(invalid)?;
    let (span, size) = range.split_once('/').ok_or(invalid)?;
    let (start, end) = span.split_once('-').ok_or(invalid)?;
    let number = |s: &str| s.parse::<u64>().map_err(|_| invalid);
    let total = if size == "*" { expected_size } else { number(size)? };
    let end = number(end)?;
    if !unit.eq_ignore_ascii_case("bytes")
        || number(start)? != offset
        || end < offset
        || end == u64::MAX
        || (expected_size > 0 && expected_size != total)
        || (size != "*" && total == 0)
        || (total > 0 && end >= total)
        || content_length.is_some_and(|n| n != end - offset + 1)
    {
        return Err(invalid.into());
    }
    Ok(total)
}
