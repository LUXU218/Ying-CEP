#![cfg(windows)]

use std::{
    fs,
    path::PathBuf,
    sync::atomic::{AtomicUsize, Ordering},
};

use aelocalizer_popup_scan::{Profile, adopted_profile_path, load_adopted_profile};
use serde_json::{Value, json};

const FLT: &str = "1111111111111111111111111111111111111111111111111111111111111111";
const TDB: &str = "2222222222222222222222222222222222222222222222222222222222222222";
const DRAW: &str = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const CODEC: &str = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const FLT_25_5: &str = "02c93a0bd5937f0c77c162e2c7163eb2da910305e92d57812587731b08a29da2";
static NEXT: AtomicUsize = AtomicUsize::new(0);

struct TestDir(PathBuf);

impl TestDir {
    fn new() -> Self {
        let path = std::env::temp_dir().join(format!(
            "aeloc-rust-adapter-{}-{}",
            std::process::id(),
            NEXT.fetch_add(1, Ordering::Relaxed),
        ));
        fs::create_dir(&path).unwrap();
        Self(path)
    }

    fn write(&self, value: &Value) {
        let path = adopted_profile_path(&self.0, FLT, TDB, DRAW).unwrap();
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, serde_json::to_vec(value).unwrap()).unwrap();
    }
}

impl Drop for TestDir {
    fn drop(&mut self) {
        let rust = self.0.join("guard_runtime/rust");
        let adapters = rust.join("adapters");
        let _ = fs::remove_file(adapters.join(format!("{FLT}-{TDB}-{DRAW}.json")));
        let _ = fs::remove_file(self.0.join("adapter_profiles.json"));
        for path in [adapters, rust, self.0.join("guard_runtime"), self.0.clone()] {
            let _ = fs::remove_dir(path);
        }
    }
}

#[test]
fn loads_a_verified_build_on_first_run_by_exact_hash() {
    let root = TestDir::new();
    let profile = Profile::load(&root.0, &FLT_25_5.to_uppercase()).unwrap();
    assert_eq!(profile.version, "25.5.0.4");
    assert_eq!(
        profile.tdb_sha,
        "0f1fb2aa9152afc50ce4839afb05612f057c028a4e55d05bc6d57c423ea433fe"
    );
    assert!(Profile::load(&root.0, FLT).is_err());
    assert!(!root.0.join("adapter_profiles.json").exists());
}

#[test]
fn preserves_local_profiles_and_explicitly_disabled_layouts() {
    let root = TestDir::new();
    let path = root.0.join("adapter_profiles.json");
    let mut config = json!({
        "schemaVersion": 1,
        "kind": "aeloc-adapter-profiles",
        "profiles": {"local": {"version": "25.5.0.4", "flt_sha": FLT_25_5, "manager": 123, "enabled": true}},
    });
    fs::write(&path, serde_json::to_vec(&config).unwrap()).unwrap();
    assert_eq!(Profile::load(&root.0, FLT_25_5).unwrap().manager, 123);
    config["profiles"]["local"]["enabled"] = json!(false);
    fs::write(&path, serde_json::to_vec(&config).unwrap()).unwrap();
    assert!(
        Profile::load(&root.0, FLT_25_5)
            .unwrap_err()
            .to_string()
            .contains("已停用")
    );
}

fn fixture() -> Value {
    json!({
        "schemaVersion": 1,
        "kind": "aeloc-rust-adapter",
        "catalogCount": 253,
        "profile": {
            "version": "24.1.0.78",
            "flt_sha": FLT,
            "tdb_sha": TDB,
            "parameter_draw_sha": DRAW,
            "enabled": true,
            "manager": 16,
            "fc_vtable": 80,
            "name_get": 32,
            "match_get": 48,
            "category_get": 64,
            "registry_vector": 96,
            "encoding": "utf8",
            "match_encoding": "mbcs",
            "root_vtable": 256,
            "popup_layout_verified": true,
            "popup_media_sha": CODEC
        }
    })
}

#[test]
fn exact_hash_keys_have_a_case_normalized_path_and_missing_is_absent() {
    let root = TestDir::new();
    let path = adopted_profile_path(&root.0, FLT, TDB, &DRAW.to_uppercase()).unwrap();
    assert_eq!(
        path,
        root.0
            .join("guard_runtime/rust/adapters")
            .join(format!("{FLT}-{TDB}-{DRAW}.json"))
    );
    assert!(
        load_adopted_profile(&root.0, FLT, TDB, DRAW)
            .unwrap()
            .is_none()
    );
    for bad in ["../adapters", "invalid", &"g".repeat(64), &"0".repeat(65)] {
        assert!(adopted_profile_path(&root.0, bad, TDB, DRAW).is_err());
        assert!(adopted_profile_path(&root.0, FLT, bad, DRAW).is_err());
        assert!(adopted_profile_path(&root.0, FLT, TDB, bad).is_err());
    }
}

#[test]
fn loads_separate_proven_registry_and_optional_popup_identity() {
    let root = TestDir::new();
    root.write(&fixture());
    let result = load_adopted_profile(&root.0, FLT, TDB, &DRAW.to_uppercase())
        .unwrap()
        .unwrap();
    assert_eq!(result.layout.registry_vector, 96);
    assert_eq!(result.layout.encoding, "utf8");
    assert_eq!(result.layout.match_encoding, "mbcs");
    assert_eq!(result.draw_sha, DRAW);
    assert_eq!(result.root_vtable, 256);
    assert!(result.popup_layout_verified);
    assert_eq!(result.popup_media_sha, CODEC);
    assert_eq!(result.catalog_count, 253);
    assert!(
        load_adopted_profile(&root.0, FLT, TDB, CODEC)
            .unwrap()
            .is_none()
    );
}

#[test]
fn rejects_unapproved_or_incomplete_layout_and_fingerprints() {
    let root = TestDir::new();
    for (field, invalid) in [
        ("version", json!("24.1.0")),
        ("flt_sha", json!(CODEC)),
        ("tdb_sha", json!(CODEC)),
        ("parameter_draw_sha", json!(CODEC)),
        ("enabled", json!(false)),
        ("manager", json!(0)),
        ("fc_vtable", json!(0)),
        ("name_get", json!(0)),
        ("match_get", json!(0)),
        ("category_get", json!(0)),
        ("registry_vector", json!(7)),
        ("registry_vector", json!(136)),
        ("encoding", json!("gb18030")),
        ("match_encoding", json!("utf8")),
    ] {
        let mut candidate = fixture();
        candidate["profile"][field] = invalid;
        root.write(&candidate);
        assert!(
            load_adopted_profile(&root.0, FLT, TDB, DRAW).is_err(),
            "accepted {field}"
        );
    }
    let mut candidate = fixture();
    candidate["profile"]
        .as_object_mut()
        .unwrap()
        .remove("encoding");
    root.write(&candidate);
    assert!(load_adopted_profile(&root.0, FLT, TDB, DRAW).is_err());
}

#[test]
fn validates_profile_schema_count_and_optional_popup_claim() {
    let root = TestDir::new();
    for (field, invalid) in [
        ("schemaVersion", json!(2)),
        ("kind", json!("wrong")),
        ("catalogCount", json!(1)),
        ("catalogCount", json!(32769)),
    ] {
        let mut candidate = fixture();
        candidate[field] = invalid;
        root.write(&candidate);
        assert!(
            load_adopted_profile(&root.0, FLT, TDB, DRAW).is_err(),
            "accepted {field}"
        );
    }
    let mut candidate = fixture();
    candidate["profile"]["root_vtable"] = json!(0);
    root.write(&candidate);
    assert!(load_adopted_profile(&root.0, FLT, TDB, DRAW).is_err());
    candidate["profile"]["popup_layout_verified"] = json!(false);
    root.write(&candidate);
    assert!(load_adopted_profile(&root.0, FLT, TDB, DRAW).is_err());
    candidate["profile"]["popup_media_sha"] = json!("");
    root.write(&candidate);
    let result = load_adopted_profile(&root.0, FLT, TDB, DRAW)
        .unwrap()
        .unwrap();
    assert!(!result.popup_layout_verified);
    assert_eq!(result.root_vtable, 0);
}
