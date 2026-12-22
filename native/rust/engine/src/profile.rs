//! Build-specific layout profiles, gated by the exact FLT.dll hash.

use std::{
    collections::BTreeMap,
    fs,
    path::{Path, PathBuf},
    sync::OnceLock,
};

use serde::{Deserialize, Deserializer};
use serde_json::Value;

use crate::{Error, Result};

pub const SCHEMA_VERSION: u64 = 1;
pub const KIND: &str = "aeloc-adapter-profiles";

#[derive(Clone, Debug, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct Profile {
    pub version: String,
    pub flt_sha: String,
    pub manager: u64,
    pub registry_vector: u64,
    pub fc_vtable: u64,
    pub name_get: u64,
    pub match_get: u64,
    pub category_get: u64,
    #[serde(default)] pub host_version: String,
    #[serde(default)] pub tdb_sha: String,
    #[serde(default)] pub root_vtable: u64,
    #[serde(default)] pub parent_get: u64,
    #[serde(default)] pub stream_match_get: u64,
    #[serde(default)] pub count_get: u64,
    #[serde(default, deserialize_with = "deserialize_hex")]
    pub count_bytes: Vec<u8>,
    #[serde(default)] pub display_get: u64,
    #[serde(default)] pub match_pool: u64,
    #[serde(default)] pub display_cache: u64,
    #[serde(default)] pub group_vector: u64,
    #[serde(default)] pub named_vector: bool,
    #[serde(default = "default_named_map")]
    pub named_map: u64,
    #[serde(default)] pub codec_sha: String,
    #[serde(default)] pub native_dynamic: bool,
    #[serde(default = "default_encoding")]
    pub encoding: String,
    #[serde(default)] pub match_encoding: String,
    #[serde(default)] pub named_tree: bool,
    #[serde(default)] pub enabled: bool,
    #[serde(default)] pub parameter_draw_sha: String,
    #[serde(default)] pub popup_layout_verified: bool,
    #[serde(default)] pub popup_media_sha: String,
}

impl Default for Profile {
    fn default() -> Self {
        Self {
            version: String::new(), flt_sha: String::new(), manager: 0, registry_vector: 0, fc_vtable: 0,
            name_get: 0, match_get: 0, category_get: 0,
            host_version: String::new(), tdb_sha: String::new(), root_vtable: 0,
            parent_get: 0, stream_match_get: 0, count_get: 0, count_bytes: Vec::new(),
            display_get: 0, match_pool: 0, display_cache: 0, group_vector: 0,
            named_vector: false, named_map: default_named_map(), codec_sha: String::new(),
            native_dynamic: false, encoding: default_encoding(),
            match_encoding: String::new(), named_tree: false, enabled: false,
            parameter_draw_sha: String::new(),
            popup_layout_verified: false, popup_media_sha: String::new(),
        }
    }
}

fn default_encoding() -> String { "utf8".to_owned() }

fn default_named_map() -> u64 { 0x228 }

fn deserialize_hex<'de, D>(deserializer: D) -> std::result::Result<Vec<u8>, D::Error>
where
    D: Deserializer<'de>,
{
    let text = String::deserialize(deserializer)?;
    hex::decode(text).map_err(serde::de::Error::custom)
}

fn bytes(text: &str) -> Vec<u8> { hex::decode(text).expect("invalid built-in profile bytes") }

pub fn builtins() -> &'static [Profile] {
    static BUILTINS: OnceLock<Vec<Profile>> = OnceLock::new();
    BUILTINS.get_or_init(|| {
        vec![
            Profile {
                version: "26.5.0.89".into(),
                flt_sha: "9a1afe7700229cd0bc39dd37a146b1d3871fc84a8e6f991a7ef56390f21378d3".into(),
                manager: 0x12D998, registry_vector: 0x20, fc_vtable: 0xBF0B0,
                name_get: 0x66750, match_get: 0x67790, category_get: 0x65AB0,
                tdb_sha: "ef851c3ccbc43da4e0d4899a52baa05a7a71a3cef3a4fdb09abbb0263960ccb5".into(),
                root_vtable: 0xBF110,
                parent_get: 0x38D30, stream_match_get: 0x389F0,
                count_get: 0x2AB70, count_bytes: bytes("8b8128020000c3"),
                display_get: 0x36FB0, match_pool: 0x8DCD0,
                display_cache: 0xF0, group_vector: 0x220, named_map: 0x220,
                codec_sha: "1a465b53deac7a3d14187ed175ba85498dbf5b5463259dec1f202a3393050fd0".into(),
                native_dynamic: true, named_tree: true, enabled: true,
                ..Profile::default()
            },
            Profile {
                version: "26.0.0.67".into(),
                flt_sha: "68b229950e95dedf630f5d09653715268e8beba4830590433abe7cb58e78a357".into(),
                manager: 0x14DEE0, registry_vector: 0x20, fc_vtable: 0xC8E20,
                name_get: 0x68850, match_get: 0x69920, category_get: 0x67BB0,
                tdb_sha: "8e1ea3d5e08d91dd25e899d43e0ad69a525b161716bb4c29250e3711b2591c80".into(),
                root_vtable: 0xC8E80,
                parent_get: 0x3AB80, stream_match_get: 0x3A840,
                count_get: 0x2C390, count_bytes: bytes("8b8130020000c3"),
                display_get: 0x38D30, match_pool: 0xA8B60,
                display_cache: 0xF0, group_vector: 0x220, named_map: 0x220, enabled: true,
                ..Profile::default()
            },
            Profile {
                version: "25.3.0.71".into(),
                flt_sha: "a4896d34e20f1fb08ba9afd0fc6e428081bd51dba6abb39e87aa6342c973a183".into(),
                manager: 0x153938, registry_vector: 0x20, fc_vtable: 0xCE290,
                name_get: 0x6B090, match_get: 0x6C160, category_get: 0x6A3F0,
                tdb_sha: "6d8f80729ef02538415bb6578399cee667101b6c218ea73d85d74357558b660e".into(),
                root_vtable: 0xCE2F0,
                parent_get: 0x39CF0, stream_match_get: 0x399B0,
                count_get: 0x2B3B0, count_bytes: bytes("8b8130020000c3"),
                display_get: 0x37E60, match_pool: 0xA6A00,
                display_cache: 0xF0, group_vector: 0x220, named_map: 0x220,
                encoding: "mbcs".into(), enabled: true,
                ..Profile::default()
            },
            Profile {
                version: "18.2.1.8".into(),
                flt_sha: "abf6673b380450cc98549876c3738135bc025345b619cc4cba9d17bf98d05bc9".into(),
                manager: 0xDDCC8, registry_vector: 0x10, fc_vtable: 0x8E9E8,
                name_get: 0x34E90, match_get: 0x522E0, category_get: 0x51D00,
                tdb_sha: "2214da04c37c197f8cefb3cc825eaab6f45efa3c1bdd300e2157842e4b38113d".into(),
                root_vtable: 0x8F0F0,
                parent_get: 0x30DA0, stream_match_get: 0x275C0,
                count_get: 0x253A0, count_bytes: bytes("488b8198010000482b8190010000"),
                display_get: 0x2F590, match_pool: 0x718A0,
                display_cache: 0xE8, group_vector: 0x190, named_vector: true, named_map: 0x198,
                encoding: "mbcs".into(), enabled: true,
                ..Profile::default()
            },
            Profile {
                version: "18.2.0.37".into(),
                flt_sha: "dc92cf02585508fb579916643adc607d0f963ecffd1aad04ba629ee96198ffda".into(),
                manager: 0xDDCC8, registry_vector: 0x10, fc_vtable: 0x8E9D8,
                name_get: 0x34DF0, match_get: 0x52240, category_get: 0x51C60,
                host_version: "18.2x37".into(),
                tdb_sha: "efe0987287909c409e860eaa67042c0f91bda4e8627406cf35329707dde14bb3".into(),
                parent_get: 0x30A10, stream_match_get: 0x271C0,
                count_get: 0x24EC0, count_bytes: bytes("488b8198010000482b8190010000"),
                display_get: 0x2F200, group_vector: 0x190, named_vector: true, named_map: 0x198,
                encoding: "mbcs".into(), enabled: true,
                ..Profile::default()
            },
            Profile {
                version: "22.6.0.64".into(),
                flt_sha: "4ef3515ced17639c582e2d304967c8df129508f9b1b9f78f337beef2033d904a".into(),
                manager: 0xEB778, registry_vector: 0x10, fc_vtable: 0x97898,
                name_get: 0x380B0, match_get: 0x57190, category_get: 0x56A10,
                tdb_sha: "70eed84d8ddae45d550fd54358628d4f2bdff837a653d3fe6456d25abc076bf8".into(),
                parent_get: 0x334E0, stream_match_get: 0xA690,
                count_get: 0x26D20, count_bytes: bytes("8b8190020000c3"),
                display_get: 0x31A20, group_vector: 0x280, named_map: 0x288,
                encoding: "mbcs".into(), enabled: true,
                ..Profile::default()
            },
            Profile {
                version: "23.0.0.59".into(),
                flt_sha: "2a2370db244d70b223ced4bdb3e07ff43d2fdb57c02dc80aefa89baf08dd80eb".into(),
                manager: 0xEB778, registry_vector: 0x10, fc_vtable: 0x97898,
                name_get: 0x380B0, match_get: 0x57190, category_get: 0x56A10,
                tdb_sha: "dcd906778ebf8177a87b140a03e714b9dfe39efc72506cf3a9f4b6352e25f670".into(),
                parent_get: 0x33BA0, stream_match_get: 0xA690,
                count_get: 0x270A0, count_bytes: bytes("8b8190020000c3"),
                display_get: 0x320E0, group_vector: 0x280, named_map: 0x288,
                encoding: "mbcs".into(), enabled: true,
                ..Profile::default()
            },
        ]
    })
}

pub fn local_profiles_path(data_root: &Path) -> PathBuf {
    data_root.join("adapter_profiles.json")
}

pub fn load_local(data_root: &Path) -> Result<BTreeMap<String, Profile>> {
    let path = local_profiles_path(data_root);
    let raw = match fs::read(&path) {
        Ok(raw) => raw,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(BTreeMap::new()),
        Err(error) => return Err(Error::Io(error)),
    };
    let mut value: Value = serde_json::from_slice(&raw)
        .map_err(|error| Error::Profile(format!("本机适配记录格式不正确：{error}")))?;
    if value["schemaVersion"].as_u64() != Some(SCHEMA_VERSION) || value["kind"] != KIND {
        return Err(Error::Profile("本机适配记录格式不正确".into()));
    }
    let Value::Object(entries) = value["profiles"].take() else {
        return Err(Error::Profile("本机适配记录缺少 profiles".into()));
    };
    let mut profiles = BTreeMap::new();
    for (key, item) in entries {
        let mut profile = Profile::deserialize(item)
            .map_err(|error| Error::Profile(format!("适配条目 {key} 格式不正确：{error}")))?;
        let evidence = &value["languageEvidence"][&key];
        if evidence["fltSha"] == profile.flt_sha && let Some(draw) = evidence["drawSha"].as_str() {
            profile.parameter_draw_sha = draw.into();
            profile.popup_layout_verified = evidence["popupVerified"] == true;
            if let Some(media) = evidence["popupMediaSha"].as_str() {
                profile.popup_media_sha = media.into();
            }
        }
        profiles.insert(key, profile);
    }
    Ok(profiles)
}

pub fn candidates(version: &str, data_root: Option<&Path>) -> Vec<Profile> {
    let builtin = builtins().iter().find(|profile| profile.version == version).cloned();
    let local = data_root.and_then(local_candidates).and_then(|mut profiles| profiles.remove(version));
    builtin.into_iter().chain(local).collect()
}

fn local_candidates(root: &Path) -> Option<BTreeMap<String, Profile>> {
    load_local(root).map_err(|error| eprintln!("读取本机适配记录失败：{error}")).ok()
}

fn completeness(profile: &Profile) -> [bool; 7] {
    [
        profile.enabled, !profile.parameter_draw_sha.is_empty(), profile.root_vtable != 0,
        profile.match_pool != 0, profile.display_cache != 0, profile.display_get != 0,
        profile.registry_vector != 0,
    ]
}

pub fn get_profile(version: &str, flt_sha: Option<&str>, data_root: Option<&Path>) -> Result<Profile> {
    let found = candidates(version, data_root);
    let unsupported = || Error::Profile(format!("此 AE 构建尚未适配实时写入：{version}"));
    let Some(sha) = flt_sha else { return found.into_iter().next().ok_or_else(unsupported); };
    if found.is_empty() { return Err(unsupported()); }
    // max_by_key keeps the last match, preferring local evidence for equal profiles.
    found.into_iter().filter(|p| p.flt_sha == sha)
        .max_by_key(completeness).ok_or_else(|| Error::Profile(mismatch_text(version)))
}

pub fn is_supported(version: &str, flt_sha: Option<&str>, data_root: Option<&Path>) -> bool {
    let matches = |p: &Profile| p.enabled && flt_sha.is_none_or(|sha| p.flt_sha == sha);
    builtins().iter().any(|p| p.version == version && matches(p))
        || data_root.and_then(local_candidates).is_some_and(|local| local.get(version).is_some_and(matches))
}

pub fn supported_text(data_root: Option<&Path>) -> String {
    let mut parts: Vec<String> = builtins().iter().filter(|profile| profile.enabled)
        .map(|profile| profile.version.clone()).collect();
    if let Some(local) = data_root.and_then(local_candidates) {
        for (version, profile) in local {
            if profile.enabled && !builtins().iter().any(|p| p.version == version && p.flt_sha == profile.flt_sha) {
                parts.push(format!("{version}(本机验证)"));
            }
        }
    }
    parts.join("、")
}

pub fn mismatch_text(version: &str) -> String {
    format!(
        "当前 AE 的效果模块（FLT.dll）与已验证的 {version} 不同，未执行写入。常见原因是 AE 文件被补丁、精简版或重新打包修改过（可右键 Support Files\\FLT.dll → 属性 → 数字签名，查看是否为有效的 Adobe Inc. 签名）。请先运行「自动识别与适配」，自检通过后即可在这台电脑上使用"
    )
}

pub fn match_encoding(profile: &Profile) -> &str {
    if profile.match_encoding.is_empty() { &profile.encoding } else { &profile.match_encoding }
}

pub fn year_of(version: &str) -> &'static str {
    match version.split('.').next() {
        Some("17") => "2020",
        Some("18") => "2021",
        Some("22") => "2022",
        Some("23") => "2023",
        Some("24") => "2024",
        Some("25") => "2025",
        Some("26") => "2026",
        Some("27") => "2027",
        _ => "",
    }
}

pub fn default_encoding_for(version: &str) -> &'static str {
    match version.split('.').next().and_then(|s| s.parse::<u32>().ok()) {
        Some(26..) => "utf8",
        _ => "mbcs",
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn builds_are_selected_by_the_exact_flt_hash() {
        let profile = get_profile(
            "26.5.0.89",
            Some("9a1afe7700229cd0bc39dd37a146b1d3871fc84a8e6f991a7ef56390f21378d3"),
            None,
        )
        .unwrap();
        assert_eq!(profile.encoding, "utf8");
        assert_eq!(profile.display_cache, 0xF0);
        let error = get_profile("26.5.0.89", Some("00"), None).unwrap_err();
        assert!(error.to_string().contains("FLT.dll"));
    }

    #[test]
    fn local_profiles_load_and_apply_language_evidence() {
        let folder = tempfile::tempdir().unwrap();
        let payload = serde_json::json!({
            "schemaVersion": 1,
            "kind": "aeloc-adapter-profiles",
            "profiles": {
                "99.0.0.1": {
                    "version": "99.0.0.1",
                    "flt_sha": "abc",
                    "manager": 16,
                    "registry_vector": 32,
                    "fc_vtable": 48,
                    "name_get": 64,
                    "match_get": 80,
                    "category_get": 96,
                    "count_bytes": "8b8128020000c3",
                    "enabled": true
                }
            },
            "languageEvidence": {
                "99.0.0.1": {
                    "fltSha": "abc",
                    "drawSha": "draw-sha",
                    "popupVerified": true,
                    "popupMediaSha": "media-sha"
                }
            }
        });
        std::fs::write(
            local_profiles_path(folder.path()),
            serde_json::to_vec(&payload).unwrap(),
        )
        .unwrap();
        let profile = get_profile("99.0.0.1", Some("abc"), Some(folder.path())).unwrap();
        assert_eq!(profile.encoding, "utf8");
        assert_eq!(profile.named_map, 0x228);
        assert_eq!(profile.parameter_draw_sha, "draw-sha");
        assert!(profile.popup_layout_verified);
        assert_eq!(profile.popup_media_sha, "media-sha");
    }

    #[test]
    fn local_profiles_reject_unknown_fields() {
        let folder = tempfile::tempdir().unwrap();
        let payload = serde_json::json!({
            "schemaVersion": 1,
            "kind": "aeloc-adapter-profiles",
            "profiles": {
                "99.0.0.2": {
                    "version": "99.0.0.2",
                    "flt_sha": "abc",
                    "manager": 16,
                    "registry_vector": 32,
                    "fc_vtable": 48,
                    "name_get": 64,
                    "match_get": 80,
                    "category_get": 96,
                    "surprise": true
                }
            }
        });
        std::fs::write(
            local_profiles_path(folder.path()),
            serde_json::to_vec(&payload).unwrap(),
        )
        .unwrap();
        assert!(load_local(folder.path()).is_err());
    }

    #[test]
    fn version_helpers_match_the_legacy_mapping() {
        assert_eq!(year_of("26.5.0.89"), "2026");
        assert_eq!(year_of("27.0.0.78"), "2027");
        assert_eq!(year_of("17.1.4.37"), "2020");
        assert_eq!(year_of("18.2.0.37"), "2021");
        assert_eq!(year_of("21.0"), "");
        assert_eq!(default_encoding_for("26.0.0.67"), "utf8");
        assert_eq!(default_encoding_for("25.3.0.71"), "mbcs");
    }
}
