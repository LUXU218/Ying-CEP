use serde::Serialize;
#[cfg(windows)]
use crate::registry::{Key, from_wide, wide};
#[cfg(windows)]
use windows_sys::Win32::System::Registry::{HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE, RRF_RT_REG_DWORD, RRF_RT_REG_QWORD};
use std::collections::BTreeSet;
use std::fs;
use std::path::{Path, PathBuf};

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DriveInfo {
    pub letter: String,
    pub root: String,
    pub label: String,
    pub file_system: String,
    pub is_system_drive: bool,
    pub is_removable: bool,
    pub total_bytes: u64,
    pub free_bytes: u64,
    pub is_fat32_blocked: bool,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AeInstallInfo {
    pub version_label: String,
    pub executable: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GpuInfo {
    pub name: String,
    pub vendor: String,
    pub vram_bytes: u64,
    pub is_nvidia: bool,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EnvironmentCheck {
    pub ae_installs: Vec<AeInstallInfo>,
    pub ae_running: bool,
    pub ae_script_pref_enabled: Option<bool>,
    pub drives: Vec<DriveInfo>,
    pub recommended_data_root: String,
    pub only_system_drive: bool,
    pub gpus: Vec<GpuInfo>,
    pub has_nvidia_gpu: bool,
    pub gpu_summary: String,
    pub gpu_advice: String,
    pub vc_redist_installed: bool,
    pub vc_redist_version: Option<String>,
}

pub fn run_environment_check(min_vc_version: &str) -> EnvironmentCheck {
    let drives = enumerate_drives();
    let (recommended_data_root, only_system_drive) = pick_recommended_data_root(&drives);
    let gpus = detect_gpus();
    let (gpu_summary, gpu_advice) = summarize_gpu(&gpus);
    let (vc_redist_installed, vc_redist_version) = check_vc_redist(min_vc_version);
    EnvironmentCheck {
        ae_installs: detect_ae_installs(&drives),
        ae_running: is_after_effects_running(),
        ae_script_pref_enabled: detect_ae_script_network_pref(),
        drives, recommended_data_root, only_system_drive,
        has_nvidia_gpu: gpus.iter().any(|g| g.is_nvidia),
        gpus, gpu_summary, gpu_advice, vc_redist_installed, vc_redist_version,
    }
}

pub fn is_fat(fs: &str) -> bool { fs.eq_ignore_ascii_case("FAT") || fs.eq_ignore_ascii_case("FAT32") }

pub fn pick_recommended_data_root(drives: &[DriveInfo]) -> (String, bool) {
    let best = drives.iter().filter(|d| !d.is_system_drive && !d.is_fat32_blocked)
        .max_by_key(|d| d.free_bytes);
    let drive = best.or_else(|| drives.iter().find(|d| d.is_system_drive));
    let letter = drive.map_or("C", |d| d.letter.as_str());
    (format!(r"{letter}:\AeLocalizerData"), best.is_none())
}

pub fn summarize_gpu(gpus: &[GpuInfo]) -> (String, String) {
    if let Some(nv) = gpus.iter().find(|g| g.is_nvidia) {
        let vram = if nv.vram_bytes >= 1024 * 1024 * 1024 {
            format!("（显存约 {:.0} GB）", nv.vram_bytes as f64 / 1073741824.0)
        } else {
            String::new()
        };
        return (
            format!("{}{vram}", nv.name),
            "检测到 NVIDIA 显卡。兼容的显卡和驱动可用 CUDA 加速精细抠图、分离与补帧。".to_string(),
        );
    }
    if let Some(primary) = gpus.first() {
        return (
            primary.name.clone(),
            "未检测到 NVIDIA 独立显卡。可以选择约 70 MB 的轻量超分和补帧组件，或使用 CPU 抠图和分离。".to_string(),
        );
    }
    (
        "未识别到独立显卡".to_string(),
        "无法确认显卡型号。建议先安装基础组件，按需添加支持 CPU 的功能。".to_string(),
    )
}

pub fn version_at_least(installed: &str, required: &str) -> bool {
    fn parse(raw: &str) -> Option<[u32; 4]> {
        let mut parts = [0; 4];
        for (i, value) in raw.trim().trim_start_matches(['v', 'V']).split('.').enumerate() {
            *parts.get_mut(i)? = value.parse().ok()?;
        }
        Some(parts)
    }
    parse(installed).zip(parse(required)).is_some_and(|(a, b)| a >= b)
}

fn entries(path: &Path) -> impl Iterator<Item = fs::DirEntry> {
    let dir = match fs::read_dir(path) {
        Ok(dir) => Some(dir),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => None,
        Err(e) => { eprintln!("无法扫描 {}：{e}", path.display()); None }
    };
    dir.into_iter().flatten().filter_map(|r| r.inspect_err(|e| eprintln!("目录枚举失败：{e}")).ok())
}

fn detect_ae_script_network_pref() -> Option<bool> {
    let base = crate::paths::default_roaming_appdata().join("Adobe/After Effects");
    let mut versions: Vec<_> = entries(&base).map(|e| e.path()).filter(|p| p.is_dir()).collect();
    versions.sort_by_cached_key(|p| {
        p.file_name().unwrap_or_default().to_string_lossy().split('.')
            .filter_map(|s| s.parse::<u32>().ok()).collect::<Vec<_>>()
    });
    for file in versions.iter().rev().flat_map(|dir| entries(dir)) {
        let name = file.file_name();
        let name = name.to_string_lossy();
        if !name.starts_with("Adobe After Effects") || !name.ends_with("Prefs.txt") { continue; }
        let bytes = match fs::read(file.path()) {
            Ok(bytes) => bytes,
            Err(e) => { eprintln!("无法读取 AE 首选项 {name}：{e}"); continue; }
        };
        for line in String::from_utf8_lossy(&bytes).lines() {
            let Some((key, value)) = line.split_once('=') else { continue };
            if key.contains("Pref_SCRIPTING_FILE_NETWORK_SECURITY") {
                match value.trim().trim_matches('"') {
                    "1" => return Some(true),
                    "0" => return Some(false),
                    _ => eprintln!("无法识别 AE 脚本权限值：{value}"),
                }
            }
        }
    }
    None
}

// AE 打开时，独立离线副本不得触及实际扩展区、个人配置或配置指向的外置数据。
pub fn require_inactive_paths(targets: &[&Path]) -> Result<(), String> {
    use crate::paths::{
        CONFIG_FILE_NAME, PRODUCT_DIR, default_cep_extension_dir, default_config_file,
        default_local_appdata, load_install_paths,
    };
    if !after_effects_running()? { return Ok(()); }
    let product = default_local_appdata().join(PRODUCT_DIR);
    let mut protected = vec![
        default_cep_extension_dir().parent().ok_or("无法定位 CEP 扩展区")?.to_owned(),
        product.clone(),
    ];
    for variable in ["CommonProgramFiles", "CommonProgramFiles(x86)"] {
        if let Some(dir) = std::env::var_os(variable) {
            protected.push(PathBuf::from(dir).join("Adobe/CEP/extensions"));
        }
    }
    for file in BTreeSet::from([product.join(CONFIG_FILE_NAME), default_config_file()]) {
        if let Some(cfg) = load_install_paths(&file)? { protected.extend(cfg.roots().map(PathBuf::from)); }
        protected.push(file);
    }
    for variable in ["AELOC_CEP_WORKSPACE_ROOT", "AELOC_CEP_MEDIA_ROOT", "AELOC_CEP_MODELS_ROOT", "AELOC_CEP_LLM_ROOT"] {
        if let Some(value) = std::env::var_os(variable).filter(|v| !v.is_empty()) {
            protected.push(PathBuf::from(value));
        }
    }
    crate::validator::require_disjoint_paths(targets, &protected)
}

pub fn require_ae_closed() -> Result<(), String> {
    if after_effects_running()? {
        return Err("请先保存工程并关闭 After Effects，避免替换正在使用的文件。".into());
    }
    Ok(())
}

pub fn is_after_effects_running() -> bool {
    after_effects_running().unwrap_or_else(|err| {
        eprintln!("{err}");
        true
    })
}

#[cfg(windows)]
fn after_effects_running() -> Result<bool, String> {
    use windows_sys::Win32::Foundation::{CloseHandle, ERROR_NO_MORE_FILES, INVALID_HANDLE_VALUE};
    use windows_sys::Win32::System::Diagnostics::ToolHelp::{
        CreateToolhelp32Snapshot, PROCESSENTRY32W, Process32FirstW, Process32NextW,
        TH32CS_SNAPPROCESS,
    };

    unsafe {
        let snapshot = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
        if snapshot == INVALID_HANDLE_VALUE || snapshot.is_null() {
            return Err(format!("无法确认 AE 运行状态：{}", std::io::Error::last_os_error()));
        }
        let mut entry: PROCESSENTRY32W = std::mem::zeroed();
        entry.dwSize = std::mem::size_of::<PROCESSENTRY32W>() as u32;
        let mut ok = Process32FirstW(snapshot, &mut entry);
        let result = loop {
            if ok == 0 {
                let err = std::io::Error::last_os_error();
                break if err.raw_os_error() == Some(ERROR_NO_MORE_FILES as i32) {
                    Ok(false)
                } else {
                    Err(format!("无法确认 AE 运行状态：{err}"))
                };
            }
            let name = &entry.szExeFile;
            if name["AfterFX.exe".len()] == 0 && from_wide(name).eq_ignore_ascii_case("AfterFX.exe") {
                break Ok(true);
            }
            ok = Process32NextW(snapshot, &mut entry);
        };
        if CloseHandle(snapshot) == 0 { eprintln!("无法关闭进程快照：{}", std::io::Error::last_os_error()); }
        result
    }
}

#[cfg(not(windows))]
fn after_effects_running() -> Result<bool, String> { Ok(false) }

#[cfg(windows)]
pub fn query_volume_info(path: &Path) -> Option<(String, String, u64, u64)> {
    use std::ptr::null_mut;
    use windows_sys::Win32::Storage::FileSystem::{GetDiskFreeSpaceExW, GetVolumeInformationW};

    let root = wide(&volume_root_for(path)?);
    let (mut label, mut fs) = ([0; 261], [0; 64]);
    let (mut available, mut total) = (0, 0);
    unsafe {
        if GetDiskFreeSpaceExW(root.as_ptr(), &mut available, &mut total, null_mut()) == 0
            || GetVolumeInformationW(root.as_ptr(), label.as_mut_ptr(), label.len() as u32,
                null_mut(), null_mut(), null_mut(), fs.as_mut_ptr(), fs.len() as u32) == 0
        {
            eprintln!("无法读取卷信息 {}：{}", path.display(), std::io::Error::last_os_error());
            return None;
        }
    }
    Some((from_wide(&label), from_wide(&fs), total, available))
}

#[cfg(not(windows))]
pub fn query_volume_info(path: &Path) -> Option<(String, String, u64, u64)> {
    // 非 Windows 环境只能确认可用空间，不能假定目标盘为 NTFS。
    let dir = path.ancestors().find(|p| p.exists())?;
    let df = std::process::Command::new("df").arg("-Pk").arg(dir).output()
        .inspect_err(|e| eprintln!("无法查询 {} 的磁盘空间：{e}", dir.display())).ok()?;
    if !df.status.success() {
        eprintln!("磁盘空间查询失败：{}", String::from_utf8_lossy(&df.stderr));
        return None;
    }
    let output = String::from_utf8_lossy(&df.stdout);
    let fields: Vec<_> = output.lines().nth(1)?.split_whitespace().collect();
    let capacity = fields.iter().position(|s| s.ends_with('%'))?;
    let bytes = |offset| fields.get(capacity.checked_sub(offset)?)?.parse::<u64>().ok()?.checked_mul(1024);
    Some((String::new(), "未知".into(), bytes(3)?, bytes(1)?))
}

pub fn volume_root_for(path: &Path) -> Option<String> {
    let s = path.to_string_lossy();
    let trimmed = s.strip_prefix(r"\\?\").unwrap_or(&s);
    let bytes = trimmed.as_bytes();
    if bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' {
        let letter = (bytes[0] as char).to_ascii_uppercase();
        return Some(format!("{letter}:\\"));
    }
    None
}

#[cfg(windows)]
pub fn enumerate_drives() -> Vec<DriveInfo> {
    use windows_sys::Win32::Storage::FileSystem::{GetDriveTypeW, GetLogicalDrives};

    const DRIVE_REMOVABLE: u32 = 2;
    const DRIVE_FIXED: u32 = 3;
    let system = std::env::var("SystemDrive").unwrap_or_else(|_| "C:".into());
    let mask = unsafe { GetLogicalDrives() };
    if mask == 0 { eprintln!("无法枚举磁盘：{}", std::io::Error::last_os_error()); }
    (0..26).filter(|i| mask & (1 << i) != 0).filter_map(|i| {
        let letter = char::from(b'A' + i).to_string();
        let root = format!(r"{letter}:\");
        let kind = unsafe { GetDriveTypeW(wide(&root).as_ptr()) };
        if !matches!(kind, DRIVE_FIXED | DRIVE_REMOVABLE) { return None; }
        let (label, file_system, total_bytes, free_bytes) = query_volume_info(Path::new(&root))?;
        (total_bytes != 0).then(|| DriveInfo {
            is_system_drive: root[..2].eq_ignore_ascii_case(&system),
            is_removable: kind == DRIVE_REMOVABLE, is_fat32_blocked: is_fat(&file_system),
            letter, root, label, file_system, total_bytes, free_bytes,
        })
    }).collect()
}

#[cfg(windows)]
pub fn check_vc_redist(min_version: &str) -> (bool, Option<String>) {
    let path = r"SOFTWARE\Microsoft\VisualStudio\14.0\VC\Runtimes\x64";
    let Some(key) = Key::open(HKEY_LOCAL_MACHINE, path) else { return (false, None) };
    let version = key.string("Version");
    let valid = key.number("Installed", RRF_RT_REG_DWORD) == Some(1)
        && version.as_ref().is_some_and(|v| version_at_least(v, min_version));
    (valid, version)
}

#[cfg(windows)]
fn subkeys(path: &str) -> Vec<String> {
    Key::open(HKEY_LOCAL_MACHINE, path).map(|key| key.children()).unwrap_or_default()
}

pub fn ae_executable_at(path: &Path) -> Option<PathBuf> {
    if path.file_name().is_some_and(|n| n.eq_ignore_ascii_case("AfterFX.exe")) && path.is_file() {
        return Some(path.to_path_buf());
    }
    [path.join("AfterFX.exe"), path.join("Support Files").join("AfterFX.exe")]
        .into_iter().find(|p| p.is_file())
}

#[cfg(windows)]
fn detect_ae_installs(drives: &[DriveInfo]) -> Vec<AeInstallInfo> {
    let mut found = Vec::new();
    let mut seen = BTreeSet::new();
    let mut add = |version_label, exe: PathBuf| {
        if let Some(exe) = ae_executable_at(&exe) && seen.insert(crate::paths::path_key(&exe)) {
            found.push(AeInstallInfo { version_label, executable: exe.to_string_lossy().into_owned() });
        }
    };
    const AE: &str = r"SOFTWARE\Adobe\After Effects";
    for hive in [HKEY_LOCAL_MACHINE, HKEY_CURRENT_USER] {
        if let Some(versions) = Key::open(hive, AE) {
            for sub in versions.children() {
                if let Some(key) = Key::open(hive, &format!(r"{AE}\{sub}"))
                    && let Some(dir) = key.string("InstallPath")
                    && !dir.trim().is_empty()
                {
                    add(format!("After Effects {sub}"), PathBuf::from(dir.trim().trim_matches('"')));
                }
            }
        }
        if let Some(key) = Key::open(hive, r"SOFTWARE\Microsoft\Windows\CurrentVersion\App Paths\AfterFX.exe")
            && let Some(dir) = key.string("") && !dir.trim().is_empty()
        {
            add("After Effects".into(), PathBuf::from(dir.trim().trim_matches('"')));
        }
    }
    for drive in drives {
        for base in [r"Program Files\Adobe", "Adobe"] {
            for entry in entries(&Path::new(&drive.root).join(base)) {
                let name = entry.file_name().to_string_lossy().into_owned();
                if name.to_ascii_lowercase().contains("after effects") {
                    add(name, entry.path());
                }
            }
        }
    }
    found.sort_by(|a, b| b.version_label.cmp(&a.version_label));
    found
}

#[cfg(windows)]
fn detect_gpus() -> Vec<GpuInfo> {
    const DISPLAY: &str = r"SYSTEM\CurrentControlSet\Control\Class\{4d36e968-e325-11ce-bfc1-08002be10318}";
    let mut seen = BTreeSet::new();
    let mut gpus = Vec::new();
    for id in subkeys(DISPLAY) {
        if id.len() != 4 || !id.bytes().all(|b| b.is_ascii_digit()) { continue; }
        let Some(key) = Key::open(HKEY_LOCAL_MACHINE, &format!(r"{DISPLAY}\{id}")) else { continue };
        let Some(name) = key.string("DriverDesc").or_else(|| key.string("HardwareInformation.AdapterString"))
            else { continue };
        let name = name.trim().to_owned();
        let lower = name.to_ascii_lowercase();
        let has = |words: &[&str]| words.iter().any(|word| lower.contains(word));
        if name.is_empty() || has(&["microsoft basic", "parsec", "virtual"]) || !seen.insert(lower.clone()) {
            continue;
        }
        let vendor = if has(&["nvidia", "geforce", "quadro", "rtx ", "gtx "]) { "NVIDIA" }
            else if has(&["amd", "radeon"]) { "AMD" }
            else if has(&["intel"]) { "Intel" }
            else { "其他" };
        let vram_bytes = key.number("HardwareInformation.qwMemorySize", RRF_RT_REG_QWORD)
            .or_else(|| key.number("HardwareInformation.MemorySize", RRF_RT_REG_DWORD)).unwrap_or(0);
        gpus.push(GpuInfo { name, vendor: vendor.into(), vram_bytes, is_nvidia: vendor == "NVIDIA" });
    }
    gpus.sort_by_key(|g| std::cmp::Reverse((g.is_nvidia, g.vram_bytes)));
    gpus
}

#[cfg(not(windows))]
fn enumerate_drives() -> Vec<DriveInfo> { Vec::new() }
#[cfg(not(windows))]
fn detect_ae_installs(_: &[DriveInfo]) -> Vec<AeInstallInfo> { Vec::new() }
#[cfg(not(windows))]
fn detect_gpus() -> Vec<GpuInfo> { Vec::new() }
#[cfg(not(windows))]
pub fn check_vc_redist(_: &str) -> (bool, Option<String>) { (false, None) }
