//! Profile loaders for exact-build and runtime-verified Rust layouts.

use std::{
    fs::File,
    io::{ErrorKind, Read},
    path::{Path, PathBuf},
};

use serde::{Deserialize, Deserializer};
use std::{collections::BTreeMap, sync::LazyLock};

use crate::{Result, ScanError};

const MAX_ADOPTED_FILE: u64 = 64 * 1024;
const MAX_CATALOG_COUNT: usize = 32_768;
static VERIFIED_PROFILES: LazyLock<Vec<Profile>> = LazyLock::new(|| {
    serde_json::from_str(include_str!("verified_profiles.json")).expect("bundled AE profiles")
});

#[derive(Clone, Debug, PartialEq, Eq, Deserialize)]
pub struct Profile {
    pub version: String,
    pub flt_sha: String,
    #[serde(default)]
    pub tdb_sha: String,
    #[serde(default)]
    pub group_vector: u64,
    #[serde(default)]
    pub named_vector: bool,
    #[serde(default = "default_named_map")]
    pub named_map: u64,
    #[serde(default)]
    pub named_tree: bool,
    #[serde(default)]
    pub display_cache: u64,
    #[serde(default)]
    pub fc_vtable: u64,
    #[serde(default)]
    pub manager: u64,
    #[serde(default)]
    pub registry_vector: u64,
    #[serde(default)]
    pub name_get: u64,
    #[serde(default)]
    pub match_get: u64,
    #[serde(default)]
    pub category_get: u64,
    #[serde(default)]
    pub match_encoding: String,
    #[serde(default)]
    pub match_pool: u64,
    #[serde(default)]
    pub parent_get: u64,
    #[serde(default)]
    pub stream_match_get: u64,
    #[serde(default)]
    pub count_get: u64,
    #[serde(default, deserialize_with = "deserialize_hex")]
    pub count_bytes: Vec<u8>,
    #[serde(default = "default_encoding")]
    pub encoding: String,
    #[serde(default)]
    pub enabled: bool,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct AdoptedProfile {
    pub layout: Profile,
    pub draw_sha: String,
    pub root_vtable: u64,
    pub popup_layout_verified: bool,
    pub popup_media_sha: String,
    pub catalog_count: usize,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct AdoptedDocument {
    schema_version: u32,
    kind: String,
    catalog_count: usize,
    profile: AdoptedLayout,
}

#[derive(Deserialize)]
struct AdoptedLayout {
    #[serde(flatten)]
    layout: Profile,
    encoding: String,
    match_encoding: String,
    parameter_draw_sha: String,
    root_vtable: u64,
    popup_layout_verified: bool,
    popup_media_sha: String,
}

pub fn adopted_profile_path(
    data_root: &Path,
    flt_sha: &str,
    tdb_sha: &str,
    draw_sha: &str,
) -> Result<PathBuf> {
    if [flt_sha, tdb_sha, draw_sha]
        .into_iter()
        .any(|sha| !valid_sha(sha))
    {
        return Err(ScanError::Message(
            "Rust 适配文件需要三个完整的 SHA-256".into(),
        ));
    }
    let name = format!("{flt_sha}-{tdb_sha}-{draw_sha}.json").to_ascii_lowercase();
    Ok(data_root.join("guard_runtime/rust/adapters").join(name))
}

pub fn load_adopted_profile(
    data_root: &Path,
    flt_sha: &str,
    tdb_sha: &str,
    draw_sha: &str,
) -> Result<Option<AdoptedProfile>> {
    let path = adopted_profile_path(data_root, flt_sha, tdb_sha, draw_sha)?;
    let file = match File::open(&path) {
        Ok(file) => file,
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(error.into()),
    };
    let invalid =
        |reason| ScanError::Message(format!("无效的 Rust 适配文件 {}: {reason}", path.display()));
    let mut raw = Vec::new();
    file.take(MAX_ADOPTED_FILE + 1).read_to_end(&mut raw)?;
    if raw.len() as u64 > MAX_ADOPTED_FILE {
        return Err(invalid("文件超过大小上限"));
    }
    let document: AdoptedDocument =
        serde_json::from_slice(&raw).map_err(|_| invalid("结构不符"))?;
    if document.schema_version != 1 || document.kind != "aeloc-rust-adapter" {
        return Err(invalid("schema 或 kind 不匹配"));
    }
    if !(2..=MAX_CATALOG_COUNT).contains(&document.catalog_count) {
        return Err(invalid("效果目录数量越界"));
    }
    let AdoptedLayout {
        mut layout,
        encoding,
        match_encoding,
        parameter_draw_sha,
        root_vtable,
        popup_layout_verified,
        popup_media_sha,
    } = document.profile;
    if !layout.flt_sha.eq_ignore_ascii_case(flt_sha)
        || !layout.tdb_sha.eq_ignore_ascii_case(tdb_sha)
        || !parameter_draw_sha.eq_ignore_ascii_case(draw_sha)
    {
        return Err(invalid("模块 SHA-256 不匹配"));
    }
    if !layout.enabled || !valid_version(&layout.version) {
        return Err(invalid("适配未启用或 AE 版本无效"));
    }
    if [
        layout.manager,
        layout.fc_vtable,
        layout.name_get,
        layout.match_get,
        layout.category_get,
    ]
    .into_iter()
    .any(|rva| rva == 0 || rva > u64::from(u32::MAX))
        || !(8..=128).contains(&layout.registry_vector)
        || layout.registry_vector % 8 != 0
        || !matches!(
            (encoding.as_str(), match_encoding.as_str()),
            ("mbcs", "") | ("utf8", "" | "mbcs")
        )
    {
        return Err(invalid("效果目录证据不完整"));
    }
    if root_vtable > u64::from(u32::MAX)
        || (popup_layout_verified && root_vtable == 0)
        || (!popup_media_sha.is_empty() && (!popup_layout_verified || !valid_sha(&popup_media_sha)))
    {
        return Err(invalid("下拉参数证据不完整"));
    }
    layout.flt_sha.make_ascii_lowercase();
    layout.tdb_sha.make_ascii_lowercase();
    layout.encoding = encoding;
    layout.match_encoding = match_encoding;
    Ok(Some(AdoptedProfile {
        layout,
        draw_sha: parameter_draw_sha.to_ascii_lowercase(),
        root_vtable,
        popup_layout_verified,
        popup_media_sha: popup_media_sha.to_ascii_lowercase(),
        catalog_count: document.catalog_count,
    }))
}

fn valid_sha(sha: &str) -> bool {
    sha.len() == 64 && sha.bytes().all(|byte| byte.is_ascii_hexdigit())
}

fn valid_version(version: &str) -> bool {
    let mut parts = version.split('.');
    (0..4).all(|_| {
        parts.next().is_some_and(|part| {
            part.bytes().all(|byte| byte.is_ascii_digit()) && part.parse::<u32>().is_ok()
        })
    }) && parts.next().is_none()
}

fn default_named_map() -> u64 {
    0x228
}

fn default_encoding() -> String {
    "utf8".to_owned()
}

fn deserialize_hex<'de, D>(deserializer: D) -> std::result::Result<Vec<u8>, D::Error>
where
    D: Deserializer<'de>,
{
    let text = String::deserialize(deserializer)?;
    hex::decode(text).map_err(serde::de::Error::custom)
}

impl Profile {
    pub fn load(data_root: &Path, flt_sha: &str) -> Result<Self> {
        let path = data_root.join("adapter_profiles.json");
        match std::fs::read(&path) {
            Ok(raw) => {
                if let Some(profile) = Self::load_local(&raw, flt_sha)? {
                    return Ok(profile);
                }
            }
            Err(error) if error.kind() == ErrorKind::NotFound => {}
            Err(error) => {
                return Err(ScanError::Message(format!(
                    "读取 {} 失败：{error}",
                    path.display()
                )));
            }
        }
        VERIFIED_PROFILES.iter()
            .find(|profile| profile.enabled && profile.flt_sha.eq_ignore_ascii_case(flt_sha))
            .cloned()
            .ok_or_else(|| ScanError::Message(format!("没有匹配 FLT SHA-256 {flt_sha} 的适配记录")))
    }

    fn load_local(raw: &[u8], flt_sha: &str) -> Result<Option<Self>> {
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct LocalProfiles {
            schema_version: u32,
            kind: String,
            profiles: BTreeMap<String, Profile>,
        }
        let value: LocalProfiles = serde_json::from_slice(raw)
            .map_err(|e| ScanError::Message(format!("解析 adapter_profiles.json 失败：{e}")))?;
        if value.schema_version != 1 || value.kind != "aeloc-adapter-profiles" {
            return Err(ScanError::Message("adapter_profiles.json 格式不匹配".into()));
        }
        let mut matched = None;
        let mut has_local_override = false;
        for profile in value.profiles.into_values() {
            if profile.flt_sha.eq_ignore_ascii_case(flt_sha) {
                has_local_override = true;
                if profile.enabled && matched.replace(profile).is_some() {
                    return Err(ScanError::Message(format!(
                        "FLT SHA-256 {flt_sha} 对应多个 profile，拒绝选择"
                    )));
                }
            }
        }
        if has_local_override && matched.is_none() {
            return Err(ScanError::Message(format!(
                "FLT SHA-256 {flt_sha} 的本机 profile 已停用"
            )));
        }
        Ok(matched)
    }
}
