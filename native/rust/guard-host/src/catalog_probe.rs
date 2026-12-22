//! The existing read-only JSX catalog provides an independent host observation.

use std::{
    ffi::{OsStr, OsString},
    fs, io,
    os::windows::{
        ffi::{OsStrExt, OsStringExt},
        io::{AsRawHandle, FromRawHandle, OwnedHandle},
        process::CommandExt,
    },
    path::{Path, PathBuf},
    process::{Child, Command, Stdio},
    sync::atomic::{AtomicBool, Ordering},
    thread,
    time::{Duration, Instant},
};

use aelocalizer_effect_owner::CatalogEntry;
use aelocalizer_frida_language::LanguageTarget;
use aelocalizer_guard_core::identity::process_identity;
use serde_json::Value;
use windows_sys::Win32::{
    Foundation::{ERROR_NO_MORE_FILES, GetLastError, INVALID_HANDLE_VALUE},
    Storage::FileSystem::{
        GetFileVersionInfoSizeW, GetFileVersionInfoW, GetShortPathNameW, VS_FIXEDFILEINFO,
        VerQueryValueW,
    },
    System::{
        Diagnostics::ToolHelp::{
            CreateToolhelp32Snapshot, PROCESSENTRY32W, Process32FirstW, Process32NextW,
            TH32CS_SNAPPROCESS,
        },
        RemoteDesktop::ProcessIdToSessionId,
        Threading::CREATE_NO_WINDOW,
    },
};

use crate::catalog_picker::{run_script, selected_editor};

const CATALOG_JS: &str = include_str!("../../../../jsx/catalog_probe.jsx");
const CATALOG_LIMIT: u64 = 8 * 1024 * 1024;
const RELAY_TIMEOUT: Duration = Duration::from_secs(12);
const PROBE_TIMEOUT: Duration = Duration::from_secs(60);

pub(crate) fn file_version(path: &Path) -> Result<String, String> {
    let path = wide(path.as_os_str());
    let size = unsafe { GetFileVersionInfoSizeW(path.as_ptr(), std::ptr::null_mut()) };
    if size == 0 || size > 1 << 20 {
        return Err("adapter-ae-version-unavailable".into());
    }
    let mut buffer = vec![0u32; (size as usize).div_ceil(4)];
    if unsafe { GetFileVersionInfoW(path.as_ptr(), 0, size, buffer.as_mut_ptr().cast()) } == 0 {
        return Err("adapter-ae-version-read-failed".into());
    }
    let mut info = std::ptr::null_mut();
    let mut length = 0;
    if unsafe {
        VerQueryValueW(
            buffer.as_ptr().cast(),
            ['\\' as u16, 0].as_ptr(),
            &mut info,
            &mut length,
        )
    } == 0
        || info.is_null()
        || (length as usize) < std::mem::size_of::<VS_FIXEDFILEINFO>()
    {
        return Err("adapter-ae-version-resource-missing".into());
    }
    let info = unsafe { info.cast::<VS_FIXEDFILEINFO>().read_unaligned() };
    if info.dwSignature != 0xfeef04bd {
        return Err("adapter-ae-version-resource-invalid".into());
    }
    Ok(format!(
        "{}.{}.{}.{}",
        info.dwFileVersionMS >> 16,
        info.dwFileVersionMS & 0xffff,
        info.dwFileVersionLS >> 16,
        info.dwFileVersionLS & 0xffff,
    ))
}

pub(crate) fn verify_target(target: &LanguageTarget) -> Result<(), String> {
    let current = process_identity(target.pid)
        .map_err(|_| "adapter-ae-target-exited")?
        .ok_or("adapter-ae-target-unverified")?;
    if current.ctime != target.ctime || !current.image.ends_with(r"\afterfx.exe")
        || !current.image.eq_ignore_ascii_case(&target.image)
    {
        return Err("adapter-ae-target-changed".into());
    }
    Ok(())
}

fn cli_is_unambiguous(target_pid: u32) -> bool {
    let mut session = 0;
    if unsafe { ProcessIdToSessionId(target_pid, &mut session) } == 0 {
        return false;
    }
    let raw = unsafe { CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0) };
    if raw == INVALID_HANDLE_VALUE {
        return false;
    }
    let snapshot = unsafe { OwnedHandle::from_raw_handle(raw) };
    let mut entry = PROCESSENTRY32W {
        dwSize: std::mem::size_of::<PROCESSENTRY32W>() as u32,
        ..Default::default()
    };
    if unsafe { Process32FirstW(snapshot.as_raw_handle(), &mut entry) } == 0 {
        return false;
    }
    let mut found = false;
    loop {
        let length = entry
            .szExeFile
            .iter()
            .position(|&c| c == 0)
            .unwrap_or(entry.szExeFile.len());
        if String::from_utf16_lossy(&entry.szExeFile[..length]).eq_ignore_ascii_case("AfterFX.exe")
        {
            if entry.th32ProcessID == target_pid {
                found = true;
            } else {
                let mut other_session = 0;
                if unsafe { ProcessIdToSessionId(entry.th32ProcessID, &mut other_session) } == 0
                    || other_session == session
                {
                    return false;
                }
            }
        }
        if unsafe { Process32NextW(snapshot.as_raw_handle(), &mut entry) } == 0 {
            return found && unsafe { GetLastError() } == ERROR_NO_MORE_FILES;
        }
    }
}

pub(crate) struct CatalogObservation {
    pub rows: Vec<CatalogEntry>,
    pub transport: &'static str,
}

pub(crate) fn probe_catalog(
    data_root: &Path,
    target: &LanguageTarget,
    version: &str,
    cancelled: &AtomicBool,
) -> Result<CatalogObservation, String> {
    let editor = selected_editor(target)?;
    let folder = staging_folder(data_root)?;
    if cancelled.load(Ordering::Acquire) {
        return Err("adapter-catalog-cancelled".into());
    }
    if let Some(cli_script) = cli_path(folder.path())
        && cli_is_unambiguous(target.pid)
    {
        let output = folder.path().join("catalog.json");
        stage_script(&folder.path().join("catalog.jsx"), &output)?;
        verify_target(target)?;
        let relay = Relay(
            Command::new(&target.image)
                .arg("-r")
                .arg(cli_script)
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .creation_flags(CREATE_NO_WINDOW)
                .spawn()
                .map_err(|error| format!("adapter-catalog-relay:{error}"))?,
        );
        let reply = wait_for_catalog(&output, target, version, cancelled, RELAY_TIMEOUT);
        drop(relay);
        if let Some(rows) = reply? {
            if !cli_is_unambiguous(target.pid) {
                return Err("adapter-catalog-relay-target-became-ambiguous".into());
            }
            if selected_editor(target)? != editor {
                return Err("adapter-catalog-editor-changed".into());
            }
            return Ok(CatalogObservation {
                rows,
                transport: "command-line",
            });
        }
    }

    if selected_editor(target)? != editor {
        return Err("adapter-catalog-editor-changed".into());
    }
    // A late command-line response must never be used as the selected window's response.
    let script = folder.path().join("window-catalog.jsx");
    let output = folder.path().join("window-catalog.json");
    stage_script(&script, &output)?;
    run_script(target, editor, &script, cancelled)?;
    let rows = wait_for_catalog(&output, target, version, cancelled, PROBE_TIMEOUT)?
        .ok_or("adapter-catalog-timeout: AE did not return its effect catalog")?;
    if selected_editor(target)? != editor {
        return Err("adapter-catalog-editor-changed".into());
    }
    Ok(CatalogObservation {
        rows,
        transport: "selected-window",
    })
}

fn stage_script(script: &Path, output: &Path) -> Result<(), String> {
    let output_path = serde_json::to_string(&output.to_string_lossy().replace('\\', "/"))
        .map_err(|error| format!("adapter-catalog-output-path:{error}"))?;
    let source = CATALOG_JS.replace("@@OUTPUT@@", &output_path);
    let mut ascii = String::new();
    for code in source.encode_utf16() {
        if code < 0x80 {
            ascii.push(char::from_u32(u32::from(code)).expect("ASCII code unit"));
        } else {
            use std::fmt::Write;
            write!(ascii, "\\u{code:04x}").expect("write to String");
        }
    }
    fs::write(script, ascii).map_err(|error| format!("adapter-catalog-stage:{error}"))
}

fn wait_for_catalog(
    output: &Path,
    target: &LanguageTarget,
    version: &str,
    cancelled: &AtomicBool,
    timeout: Duration,
) -> Result<Option<Vec<CatalogEntry>>, String> {
    let deadline = Instant::now() + timeout;
    loop {
        if cancelled.load(Ordering::Acquire) {
            return Err("adapter-catalog-cancelled".into());
        }
        verify_target(target)?;
        match fs::metadata(output) {
            Ok(meta) if meta.len() > CATALOG_LIMIT => {
                return Err("adapter-catalog-response-too-large".into());
            }
            Ok(_) => {
                let content =
                    fs::read(output).map_err(|error| format!("adapter-catalog-read:{error}"))?;
                let content = content
                    .strip_prefix(&[0xef, 0xbb, 0xbf])
                    .unwrap_or(&content);
                if serde_json::from_slice::<Value>(content).is_ok() {
                    return decode_catalog(content, version).map(Some);
                }
            }
            Err(error) if error.kind() == io::ErrorKind::NotFound => {}
            Err(error) => return Err(format!("adapter-catalog-read:{error}")),
        }
        if Instant::now() >= deadline {
            return Ok(None);
        }
        thread::sleep(Duration::from_millis(200));
    }
}

struct Relay(Child);

impl Drop for Relay {
    fn drop(&mut self) {
        if matches!(self.0.try_wait(), Ok(None)) && self.0.kill().is_ok() {
            // The handle belongs to the short-lived -r launcher we created.
            let _ = self.0.wait();
        }
    }
}

pub(crate) fn wide(value: &OsStr) -> Vec<u16> {
    value.encode_wide().chain(std::iter::once(0)).collect()
}

fn staging_folder(data_root: &Path) -> Result<tempfile::TempDir, String> {
    let local = data_root.join("guard_runtime").join("tmp");
    for base in [local, std::env::temp_dir()] {
        if fs::create_dir_all(&base).is_err() {
            continue;
        }
        if let Ok(folder) = tempfile::Builder::new()
            .prefix("aeloc-catalog-")
            .tempdir_in(base)
        {
            return Ok(folder);
        }
    }
    Err("adapter-catalog-staging-unavailable".into())
}

fn cli_path(folder: &Path) -> Option<PathBuf> {
    if !folder.to_string_lossy().contains(' ') {
        return Some(folder.join("catalog.jsx"));
    }
    // AfterFX -r silently ignores script paths containing spaces.
    let mut short = vec![0u16; 32768];
    let encoded = wide(folder.as_os_str());
    let length =
        unsafe { GetShortPathNameW(encoded.as_ptr(), short.as_mut_ptr(), short.len() as u32) }
            as usize;
    if length == 0 || length >= short.len() {
        return None;
    }
    let path = PathBuf::from(OsString::from_wide(&short[..length]));
    (!path.to_string_lossy().contains(' ')).then(|| path.join("catalog.jsx"))
}

fn decode_catalog(raw: &[u8], version: &str) -> Result<Vec<CatalogEntry>, String> {
    if raw.len() as u64 > CATALOG_LIMIT {
        return Err("adapter-catalog-response-too-large".into());
    }
    let raw = raw.strip_prefix(&[0xef, 0xbb, 0xbf]).unwrap_or(raw);
    let value: Value =
        serde_json::from_slice(raw).map_err(|error| format!("adapter-catalog-json:{error}"))?;
    if value["schemaVersion"] != 1 || !value.get("error").is_some_and(Value::is_null) {
        return Err("adapter-catalog-invalid-host-response".into());
    }
    let observed = value["aeVersion"].as_str().unwrap_or_default();
    let fields: Vec<_> = version.split('.').collect();
    let [major, minor, patch, build] = fields.as_slice() else {
        return Err("adapter-catalog-invalid-expected-version".into());
    };
    if observed != version
        && observed != format!("{major}.{minor}.{patch}x{build}")
        && !(*patch == "0" && observed == format!("{major}.{minor}x{build}"))
    {
        return Err("adapter-catalog-host-version-mismatch".into());
    }
    let rows = value["catalog"]
        .as_array()
        .ok_or("adapter-catalog-no-rows")?;
    if !(2..32768).contains(&rows.len()) || value["effectCount"].as_u64() != Some(rows.len() as u64)
    {
        return Err("adapter-catalog-count-mismatch".into());
    }
    rows.iter()
        .map(|row| {
            let field = |key: &str| {
                row[key]
                    .as_str()
                    .filter(|text| text.len() <= 4096 && !text.contains('\0'))
                    .map(str::to_owned)
                    .ok_or_else(|| format!("adapter-catalog-invalid-{key}"))
            };
            Ok(CatalogEntry {
                display_name: field("displayName")?,
                match_name: field("matchName")?,
                category: field("category")?,
            })
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn reply(version: &str, count: usize) -> Vec<u8> {
        let document = json!({
            "schemaVersion": 1,
            "aeVersion": version,
            "effectCount": count,
            "error": null,
            "catalog": [
                {"displayName":"Blur", "matchName":"ADBE Blur", "category":"Blur"},
                {"displayName":"", "matchName":"", "category":""},
            ],
        });
        let mut raw = vec![0xef, 0xbb, 0xbf];
        raw.extend(serde_json::to_vec(&document).unwrap());
        raw
    }

    #[test]
    fn accepts_the_exact_build_and_preserves_unnamed_rows() {
        let rows = decode_catalog(&reply("24.6.2x2", 2), "24.6.2.2").unwrap();
        assert_eq!(rows.len(), 2);
        assert_eq!(rows[0].match_name, "ADBE Blur");
        assert!(rows[1].match_name.is_empty());
    }

    #[test]
    fn rejects_another_patch_or_incomplete_response() {
        assert!(decode_catalog(&reply("24.6x2", 2), "24.6.2.2").is_err());
        assert!(decode_catalog(&reply("24.6.2x2", 1), "24.6.2.2").is_err());
        assert!(decode_catalog(&reply("24.6x2", 2), "24.6.0.2").is_ok());
    }
}
