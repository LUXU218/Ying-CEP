//! Dispatch to the existing ExtendScript bridge in an identified AE editor.

use std::{
    ffi::OsString,
    fs,
    io::{self, ErrorKind, Write},
    os::windows::{ffi::OsStringExt, process::CommandExt},
    path::{Path, PathBuf},
    process::{Command, Stdio},
    thread,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

use serde_json::{Value, json};
use windows_sys::Win32::{
    Foundation::{FreeLibrary, HMODULE, HWND},
    Storage::FileSystem::GetShortPathNameW,
    System::{LibraryLoader::{GetProcAddress, LoadLibraryW}, Threading::CREATE_NO_WINDOW},
    UI::WindowsAndMessaging::HHOOK,
};

use crate::hosts::{self, AeHost};

const TEMPLATE: &str = include_str!("../../../../jsx/parameter_bridge.jsx");

pub fn request(
    root: &Path,
    host: &AeHost,
    action: &str,
    fields: Value,
    foreground_only: bool,
    cancelled: impl Fn() -> bool,
) -> io::Result<Value> {
    let timeout = Duration::from_secs(16);
    let versions = host.version.as_deref().and_then(jsx_versions)
        .ok_or_else(|| io::Error::other("无法确认 AE 构建号"))?;
    let helper = std::env::current_exe()?.with_file_name("resources").join("ae_host_identity.dll");
    if !helper.is_file() {
        return Err(io::Error::other("宿主身份模块缺失，请完整解压便携包"));
    }
    let base = root.join("ae-bridge");
    fs::create_dir_all(&base)?;
    let folder = tempfile::Builder::new().prefix("bridge-").tempdir_in(&base)?;
    let id = folder.path().file_name().unwrap().to_string_lossy();
    let permit = folder.path().join("permit");
    let output = folder.path().join("result.json");
    let expected = json!({
        "pid": host.pid,
        "creationTime": format!("{:016x}", host.creation_time),
        "image": bridge_path(&host.image),
    });
    let mut request = json!({
        "targetHost": expected, "identityHelper": bridge_path(&helper),
        "requestId": id, "action": action, "operations": [],
        "hostVersion": versions[0], "hostVersionAliases": versions[1..],
        "output": bridge_path(&output), "permit": bridge_path(&permit),
        "expires": (SystemTime::now() + timeout - Duration::from_secs(1))
            .duration_since(UNIX_EPOCH).unwrap_or_default().as_millis(),
    });
    if let Value::Object(fields) = fields {
        request.as_object_mut().unwrap().extend(fields);
    }
    // AfterFX's command-line loader can reject spaces and read source in the system code page.
    let relay_dir = relay_directory(folder.path())
        .ok_or_else(|| io::Error::other("找不到可供 AE 执行脚本的无空格目录"))?;
    let mut script = tempfile::Builder::new().prefix("aeloc-").suffix(".jsx").tempfile_in(relay_dir)?;
    script.write_all(ascii_source(&TEMPLATE.replace("@@REQUEST@@", &request.to_string())).as_bytes())?;
    let script = script.into_temp_path();
    let window = hosts::verified_editor_window(host, foreground_only)
        .ok_or_else(|| io::Error::other("AE 已切换窗口或重启，请返回原编辑窗口"))?;
    if cancelled() {
        return Err(io::Error::new(ErrorKind::Interrupted, "AE 操作已取消"));
    }
    let _window_guard = WindowGuard::start(&helper, window as HWND, host.pid, timeout)?;
    fs::write(permit, "pending")?;
    let mut launcher = Command::new(&host.image).arg("-r").arg(&script).creation_flags(CREATE_NO_WINDOW)
        .stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null()).spawn()?;
    let start = Instant::now();
    let outcome = loop {
        if cancelled() {
            break Err(io::Error::new(ErrorKind::Interrupted, "AE 操作已取消"));
        }
        if let Ok(body) = fs::read(&output)
            && let Ok(reply) =
                serde_json::from_slice::<Value>(body.strip_prefix(b"\xef\xbb\xbf").unwrap_or(&body)) {
            let actual = &reply["hostIdentity"];
            if reply["requestId"].as_str() != Some(&id)
                || reply["action"] != action
                || actual["pid"] != expected["pid"]
                || actual["creationTime"] != expected["creationTime"]
                || actual["image"].as_str().map(normalized_image)
                    != expected["image"].as_str().map(normalized_image) {
                break Err(io::Error::other("AE 响应的请求或进程身份不匹配"));
            }
            break match reply["error"].as_str() {
                Some(error) => Err(io::Error::other(error.to_owned())),
                None => Ok(reply),
            };
        }
        if start.elapsed() >= timeout {
            let stage = fs::read_to_string(folder.path().join("started")).unwrap_or_default();
            let detail = if stage.is_empty() {
                "AE 未执行脚本。请检查 AE 对话框和「允许脚本写入文件和访问网络」设置。".into()
            } else {
                format!("AE 脚本超时（步骤 {}）", stage.trim())
            };
            break Err(io::Error::new(ErrorKind::TimedOut, detail));
        }
        thread::sleep(Duration::from_millis(80));
    };
    if launcher.try_wait().ok().flatten().is_none() {
        let _ = launcher.kill();
        let _ = launcher.wait();
    }
    outcome
}

pub fn bridge_path(path: &Path) -> String {
    path.to_string_lossy().replace('\\', "/")
}

fn normalized_image(path: &str) -> String {
    path.replace('\\', "/").to_lowercase()
}

fn jsx_versions(version: &str) -> Option<Vec<String>> {
    let fields: Vec<_> = version.split('.').collect();
    let [major, minor, patch, build] = fields.as_slice() else {
        return None;
    };
    if fields.iter().any(|part| part.parse::<u16>().is_err()) {
        return None;
    }
    let mut versions = Vec::new();
    if *patch == "0" {
        versions.push(format!("{major}.{minor}x{build}"));
    }
    versions.extend([format!("{major}.{minor}.{patch}x{build}"), version.into()]);
    Some(versions)
}

fn ascii_source(text: &str) -> String {
    let mut output = String::with_capacity(text.len());
    for ch in text.chars() {
        if ch.is_ascii() {
            output.push(ch);
        } else {
            for unit in ch.encode_utf16(&mut [0; 2]) {
                use std::fmt::Write;
                write!(output, "\\u{unit:04x}").unwrap();
            }
        }
    }
    output
}

fn relay_directory(primary: &Path) -> Option<PathBuf> {
    for dir in [primary.to_path_buf(), std::env::temp_dir()] {
        if !dir.to_string_lossy().contains([' ', '\t']) {
            return Some(dir);
        }
        let wide = crate::files::wide(&dir);
        let mut short = vec![0; 32_768];
        let len = unsafe { GetShortPathNameW(wide.as_ptr(), short.as_mut_ptr(), short.len() as u32) };
        if len != 0 && (len as usize) < short.len() {
            let path = OsString::from_wide(&short[..len as usize]);
            if !path.to_string_lossy().contains([' ', '\t']) {
                return Some(path.into());
            }
        }
    }
    None
}

type Begin = unsafe extern "system" fn(HWND, u32, u32) -> HHOOK;
type End = unsafe extern "system" fn(HWND, u32, HHOOK);

struct WindowGuard {
    library: HMODULE,
    end: End,
    window: HWND,
    pid: u32,
    hook: HHOOK,
}

impl WindowGuard {
    fn start(path: &Path, window: HWND, pid: u32, timeout: Duration) -> io::Result<Self> {
        let wide = crate::files::wide(path);
        let library = unsafe { LoadLibraryW(wide.as_ptr()) };
        if library.is_null() {
            return Err(io::Error::last_os_error());
        }
        let result = unsafe {
            let begin = GetProcAddress(library, c"begin_window_guard".as_ptr().cast());
            let end = GetProcAddress(library, c"end_window_guard".as_ptr().cast());
            match (begin, end) {
                (Some(begin), Some(end)) => {
                    let begin: Begin = std::mem::transmute(begin);
                    let end: End = std::mem::transmute(end);
                    let hook = begin(window, pid, timeout.as_millis() as u32 + 5000);
                    if hook.is_null() {
                        Err(io::Error::last_os_error())
                    } else {
                        Ok(Self { library, end, window, pid, hook })
                    }
                }
                _ => Err(io::Error::other("宿主身份模块缺少 AE 窗口保护入口")),
            }
        };
        if result.is_err() {
            unsafe { FreeLibrary(library) };
        }
        result
    }
}

impl Drop for WindowGuard {
    fn drop(&mut self) {
        unsafe {
            (self.end)(self.window, self.pid, self.hook);
            FreeLibrary(self.library);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn preserves_patch_and_escapes_utf16_for_older_script_loaders() {
        assert_eq!(jsx_versions("18.2.0.37").unwrap()[0], "18.2x37");
        assert_eq!(jsx_versions("24.6.2.2").unwrap()[0], "24.6.2x2");
        assert_eq!(ascii_source("A表😺"), r"A\u8868\ud83d\ude3a");
    }
}
