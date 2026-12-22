use std::path::Path;
use std::ptr::{null, null_mut};
use windows_sys::Win32::Foundation::{ERROR_FILE_NOT_FOUND, ERROR_MORE_DATA, ERROR_NO_MORE_ITEMS};
use windows_sys::Win32::System::Registry::*;

const UNINSTALL: &str = r"Software\Microsoft\Windows\CurrentVersion\Uninstall\AeLocalizerCEP";

pub fn wide(text: &str) -> Vec<u16> { text.encode_utf16().chain([0]).collect() }

pub fn from_wide(buf: &[u16]) -> String {
    String::from_utf16_lossy(buf.split(|&c| c == 0).next().unwrap_or_default())
}

pub struct Key(HKEY);

impl Drop for Key {
    fn drop(&mut self) {
        let rc = unsafe { RegCloseKey(self.0) };
        if rc != 0 { eprintln!("关闭注册表项失败（错误码 {rc}）"); }
    }
}

impl Key {
    pub fn open(hive: HKEY, path: &str) -> Option<Self> {
        let mut key = null_mut();
        let rc = unsafe { RegOpenKeyExW(hive, wide(path).as_ptr(), 0, KEY_READ | KEY_WOW64_64KEY, &mut key) };
        match rc {
            0 => Some(Self(key)),
            ERROR_FILE_NOT_FOUND => None,
            _ => { eprintln!("无法读取注册表项 {path}（错误码 {rc}）"); None }
        }
    }

    pub fn children(&self) -> Vec<String> {
        let mut names = Vec::new();
        let mut buf = [0; 256];
        for index in 0.. {
            let rc = unsafe { RegEnumKeyW(self.0, index, buf.as_mut_ptr(), buf.len() as u32) };
            if rc == ERROR_NO_MORE_ITEMS { break; }
            if rc != 0 {
                eprintln!("无法枚举注册表子项（错误码 {rc}）");
                break;
            }
            names.push(from_wide(&buf));
        }
        names
    }

    fn read(&self, name: &str, flags: u32) -> Option<(u32, Vec<u16>)> {
        let mut data = vec![0u16; if flags & RRF_RT_REG_SZ == 0 { 4 } else { 256 }];
        let mut kind = 0;
        let mut bytes = size_of_val(data.as_slice()) as u32;
        let name_w = wide(name);
        let query = |buf: &mut [u16], size: &mut u32, ty: &mut u32| unsafe {
            RegGetValueW(self.0, null(), name_w.as_ptr(), flags, ty, buf.as_mut_ptr().cast(), size)
        };
        let mut code = query(&mut data, &mut bytes, &mut kind);
        if code == ERROR_MORE_DATA {
            data.resize((bytes as usize).div_ceil(2), 0);
            code = query(&mut data, &mut bytes, &mut kind);
        }
        if code == ERROR_FILE_NOT_FOUND { return None; }
        if code != 0 || bytes % 2 != 0 {
            eprintln!("无法读取注册表值 {name}（错误码 {code}，长度 {bytes}）");
            return None;
        }
        data.truncate(bytes as usize / 2);
        Some((kind, data))
    }

    pub fn string(&self, name: &str) -> Option<String> {
        self.read(name, RRF_RT_REG_SZ).map(|(_, data)| from_wide(&data))
    }

    pub fn number(&self, name: &str, flags: u32) -> Option<u64> {
        let (ty, data) = self.read(name, flags)?;
        if !matches!((ty, data.len()), (REG_DWORD, 2) | (REG_QWORD, 4)) {
            eprintln!("注册表数值 {name} 长度异常");
            return None;
        }
        Some(data.into_iter().rev().fold(0, |n, w| (n << 16) | u64::from(w)))
    }
}

// 签名扩展不改动其他 CEP 插件共用的调试选项。环境报告保留各版本的原始值。
pub fn player_debug_modes() -> std::collections::BTreeMap<String, String> {
    let mut modes = std::collections::BTreeMap::new();
    let Some(adobe) = Key::open(HKEY_CURRENT_USER, r"Software\Adobe") else { return modes };
    for name in adobe.children() {
        if !name.to_ascii_uppercase().starts_with("CSXS.") { continue; }
        let Some(key) = Key::open(HKEY_CURRENT_USER, &format!(r"Software\Adobe\{name}")) else { continue };
        if let Some((kind, data)) = key.read("PlayerDebugMode", RRF_RT_REG_SZ | RRF_RT_REG_DWORD) {
            let value = match data.as_slice() {
                [lo, hi] if kind == REG_DWORD => (u32::from(*lo) | u32::from(*hi) << 16).to_string(),
                _ => from_wide(&data),
            };
            modes.insert(name, value);
        }
    }
    modes
}

pub fn register(version: &str, root: &Path, manager: &Path) -> Result<(), String> {
    let mut key = null_mut();
    let rc = unsafe {
        RegCreateKeyExW(HKEY_CURRENT_USER, wide(UNINSTALL).as_ptr(), 0, null(), REG_OPTION_NON_VOLATILE,
            KEY_WRITE, null(), &mut key, null_mut())
    };
    if rc != 0 { return Err(format!("写入卸载注册表失败（错误码 {rc}）")); }
    let key = Key(key);
    let set = |name: &str, kind, data: &[u16]| {
        let rc = unsafe {
            RegSetValueExW(key.0, wide(name).as_ptr(), 0, kind, data.as_ptr().cast(), size_of_val(data) as u32)
        };
        if rc == 0 { Ok(()) } else { Err(format!("写入卸载项 {name} 失败（错误码 {rc}）")) }
    };
    let exe = manager.to_string_lossy();
    for (name, value) in [
        ("DisplayName", "AeLocalizer · 映 (After Effects 插件)"),
        ("DisplayVersion", version), ("Publisher", "AeLocalizer"),
        ("InstallLocation", &root.to_string_lossy()), ("DisplayIcon", &exe),
        ("UninstallString", &format!("\"{exe}\" --uninstall")),
        ("ModifyPath", &format!("\"{exe}\" --manage")),
    ] {
        set(name, REG_SZ, &wide(value))?;
    }
    for name in ["NoRepair", "NoModify"] {
        set(name, REG_DWORD, &[0, 0])?;
    }
    Ok(())
}

pub fn unregister() -> Result<(), String> {
    match unsafe { RegDeleteTreeW(HKEY_CURRENT_USER, wide(UNINSTALL).as_ptr()) } {
        0 | ERROR_FILE_NOT_FOUND => Ok(()),
        rc => Err(format!("无法删除 Windows 卸载项（错误码 {rc}）")),
    }
}
