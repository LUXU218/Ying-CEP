//! Build-gated AE display caches, read-only FLT registry and host diagnostics.

mod display;
mod error;
mod live;
mod profile;
mod registry;
mod text;
mod win;

use std::path::Path;

pub use aelocalizer_platform::hosts::{AeHost, discover as discover_hosts};
pub use display::{DisplayHead, read_display, read_head, write_display};
pub use error::{Error, Result};
pub use live::{Layout, LiveSession, Slot, SlotKind};
pub use profile::{
    Profile, candidates, default_encoding_for, get_profile, is_supported, load_local,
    local_profiles_path, match_encoding, mismatch_text, supported_text, year_of,
};
pub use registry::{Registry, RegistryRecord, RegistrySnapshot};
pub use win::{
    MAX_USER_ADDRESS, Module, PinnedDigest, PluginStamp, Process, Region, ansi_code_page, digest_file, elevated,
    elevation_mismatch, file_version, own_pid,
};

/// Read-only readiness report for one running AE host.
#[derive(Clone, Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RuntimeDiagnostic {
    pub pid: u32,
    pub image: String,
    pub version: Option<String>,
    pub flt_present: bool,
    pub tdb_present: bool,
    pub flt_sha256: Option<String>,
    pub profile_version: Option<String>,
    pub profile_encoding: Option<String>,
    pub effects: Option<usize>,
    pub ready: bool,
    pub message: String,
}

fn find_module<'a>(modules: &'a [Module], name: &str) -> Option<&'a Module> {
    modules.iter().find(|module| module.name.eq_ignore_ascii_case(name))
}

fn verified_flt<'a>(process: &Process, modules: &'a [Module], root: Option<&Path>)
    -> Result<(&'a Module, Profile)>
{
    let version = file_version(process.image())
        .ok_or_else(|| Error::Message("无法读取 AE 文件版本".into()))?;
    let flt = find_module(modules, "flt.dll")
        .ok_or_else(|| Error::Message("AE 尚未加载效果模块，请等待启动完成".into()))?;
    let profile = get_profile(&version, Some(&digest_file(&flt.path)?), root)?;
    Ok((flt, profile))
}

pub fn diagnose(pid: u32, data_root: Option<&Path>) -> Result<RuntimeDiagnostic> {
    let process = Process::attach_ae(pid, false)?;
    let modules = process.modules()?;
    let flt = find_module(&modules, "flt.dll");
    let mut report = RuntimeDiagnostic {
        pid,
        image: process.image().to_string_lossy().into_owned(),
        version: file_version(process.image()),
        flt_present: flt.is_some(),
        tdb_present: find_module(&modules, "tdb.dll").is_some(),
        flt_sha256: None,
        profile_version: None,
        profile_encoding: None,
        effects: None,
        ready: false,
        message: String::new(),
    };
    let mut inspect = || -> Result<RegistrySnapshot> {
        let flt = flt.ok_or_else(|| Error::Message("AE 尚未加载效果模块 FLT.dll，请等待启动完成".into()))?;
        report.flt_sha256 = Some(digest_file(&flt.path)?);
        let version = report.version.as_deref().ok_or_else(|| Error::Message("无法读取 AE 文件版本".into()))?;
        let profile = get_profile(version, report.flt_sha256.as_deref(), data_root)?;
        report.profile_version = Some(profile.version.clone());
        report.profile_encoding = Some(profile.encoding.clone());
        Registry::from_layout(&process, flt.base, profile, Some(&modules))?.records()
    };
    report.message = match inspect() {
        Ok(snapshot) => {
            let count = snapshot.records.len();
            report.effects = Some(count);
            report.ready = true;
            format!("Rust 引擎底座就绪：FLT 目录可读，{count} 个效果，{} 个内部名不可读", snapshot.unnamed.len())
        }
        Err(error) => error.to_string(),
    };
    Ok(report)
}
