use std::{env, fs, path::PathBuf};

use aelocalizer_guard_profile::{
    ProfileError,
    adapt::{analyze_adapter, analyze_adapter_detailed, verify_popup_layout},
    agent::derive_adopted_production,
    pe::{PeImage, sha256_file},
    require_verified,
};
use serde_json::{Value, json};

fn support_dir() -> PathBuf {
    env::var_os("AELOC_AE_SUPPORT_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(|| {
            PathBuf::from(r"C:\Program Files\Adobe\Adobe After Effects 2024\Support Files")
        })
}

#[test]
fn adopted_ae_18_0_1_1_scopes_legacy_native_popup_builders() {
    let Some(path) = env::var_os("AELOC_AE_18_0_1_1_SUPPORT_DIR") else {
        eprintln!("skip: exact AE 18.0.1.1 modules unavailable");
        return;
    };
    let support = PathBuf::from(path);
    let draw = support.join("AfterFXLib.dll");
    let flt = support.join("FLT.dll");
    let tdb = support.join("TDB.dll");
    let dvaui = support.join("dvaui.dll");
    let version = "18.0.1.1";
    let candidate = analyze_adapter(version, &draw, &flt, &tdb, None).expect("static candidate");
    let draw_sha = candidate["parameter_draw_sha"].as_str().unwrap();
    assert_eq!(
        draw_sha,
        "1788106e70e38f4f0d4180d98327afc7474eb414cd5876b480ccee320b59997d"
    );
    let profiles = derive_adopted_production(
        &draw,
        &dvaui,
        version,
        draw_sha,
        candidate["popup_layout_verified"].as_bool().unwrap(),
    )
    .expect("adopted profiles");
    assert_eq!(
        profiles.layer_popup["stream_scopes"]["builders"],
        json!([
            {"rva": 0x1307220, "argument": 1, "bytes": "48895c24084889742410574883ec3048",
             "call_rva": 0x1307267, "call_bytes": "e984feffff"},
            {"rva": 0x1314df0, "argument": 1, "bytes": "48895c24084889742410574883ec3048",
             "call_rva": 0x1314e37, "call_bytes": "e964fdffff"},
        ]),
    );
}

#[test]
fn ae_24_1_static_candidate_matches_python_without_enabling_the_build() {
    let support = support_dir();
    let draw = support.join("AfterFXLib.dll");
    let flt = support.join("FLT.dll");
    let tdb = support.join("TDB.dll");
    if !(draw.is_file() && flt.is_file() && tdb.is_file()) {
        eprintln!("skip: AE 24.1 DLLs unavailable");
        return;
    }
    if aelocalizer_guard_profile::pe::sha256_file(&draw).unwrap()
        != "c3b7da8d8854338133e754cb06072b4377714a4856eded37e01ef5d3517f46b8"
    {
        eprintln!("skip: installed AE build differs from the Python fixture");
        return;
    }
    let expected = json!({
        "version": "24.1.0.78",
        "flt_sha": "ad9c3d0595407e646224d2f17b8ba705b73c356720f5aa7a8ada6e1a14a743f9",
        "manager": 1276368,
        "registry_vector": 0,
        "fc_vtable": 851080,
        "name_get": 545632,
        "match_get": 549568,
        "category_get": 542384,
        "host_version": "24.1x78",
        "tdb_sha": "dd7adca4dae578eefdc74aadcb6355b4913b40a9f69bf1314db4d16ef4b40e3e",
        "root_vtable": 851176,
        "parent_get": 273008,
        "stream_match_get": 272176,
        "count_get": 214064,
        "count_bytes": "8b81d0020000c3",
        "display_get": 265504,
        "match_pool": 0,
        "display_cache": 0,
        "group_vector": 704,
        "named_vector": false,
        "named_map": 712,
        "codec_sha": "",
        "native_dynamic": false,
        "encoding": "mbcs",
        "match_encoding": "",
        "named_tree": false,
        "enabled": false,
        "parameter_draw_sha": "c3b7da8d8854338133e754cb06072b4377714a4856eded37e01ef5d3517f46b8",
        "popup_layout_verified": true,
        "popup_media_sha": "",
    });
    let actual = analyze_adapter("24.1.0.78", &draw, &flt, &tdb, None).expect("static candidate");
    assert_eq!(actual, expected);

    let destination = tempfile::tempdir().unwrap();
    let bad_tdb = destination.path().join("TDB.dll");
    let mut image = PeImage::open(&tdb).unwrap();
    let count_getter = image.raw_offset(214064).unwrap();
    image.raw[count_getter] = 0xcc;
    fs::write(&bad_tdb, image.raw).unwrap();
    let partial = analyze_adapter("24.1.0.78", &draw, &flt, &bad_tdb, None).unwrap();
    assert_eq!(partial["manager"], actual["manager"]);
    assert_eq!(partial["count_get"], 0);
    assert_eq!(partial["count_bytes"], "");
    assert_eq!(partial["root_vtable"], actual["root_vtable"]);
    assert_eq!(partial["popup_layout_verified"], false);
    assert_eq!(partial["enabled"], false);
    verify_popup_layout(&tdb, actual["tdb_sha"].as_str().unwrap(), None)
        .expect("classic popup layout with exact module fingerprint");
    assert!(verify_popup_layout(&bad_tdb, actual["tdb_sha"].as_str().unwrap(), None).is_err());
}

#[test]
fn unsupported_or_malformed_required_modules_do_not_create_a_candidate() {
    let dir = tempfile::tempdir().unwrap();
    let module = dir.path().join("broken.dll");
    fs::write(&module, b"invalid PE").unwrap();
    for version in ["24.6.2.2", "26.5.0.89", "not-a-version"] {
        let result: Result<Value, _> = analyze_adapter(version, &module, &module, &module, None);
        assert!(result.is_err());
    }
}

#[test]
fn adopted_draw_requires_an_exact_fingerprint_and_disables_unverified_popup() {
    let support = support_dir();
    let draw = support.join("AfterFXLib.dll");
    let dvaui = support.join("dvaui.dll");
    if !(draw.is_file() && dvaui.is_file()) {
        eprintln!("skip: AE draw fixture unavailable");
        return;
    }
    let expected = sha256_file(&draw).unwrap();
    let version = "24.1.0.78";
    for bad in ["", "1234", &"0".repeat(64)] {
        assert!(derive_adopted_production(&draw, &dvaui, version, bad, false).is_err());
    }
    let profiles = derive_adopted_production(&draw, &dvaui, version, &expected, false).unwrap();
    assert_eq!(profiles.draw["sha256"], expected);
    assert_eq!(profiles.draw["local_version"], version);
    assert_eq!(profiles.draw["verified_build"], true);
    assert!(profiles.popup.is_null());
    assert!(profiles.popup_menu.is_null());
    assert!(profiles.classic_popup.is_null());
    assert!(profiles.layer_popup.is_null());
}

#[test]
fn only_a_missing_allowlist_entry_reports_an_unverified_fingerprint() {
    let dir = tempfile::tempdir().unwrap();
    let module = dir.path().join("AfterFXLib.dll");
    fs::write(&module, b"unknown module fixture").unwrap();
    let expected = sha256_file(&module).unwrap();
    let error = require_verified(&module, None, "afterfxlib", false).unwrap_err();
    assert!(matches!(&error, ProfileError::Unverified { module, sha256 }
        if module == "AfterFXLib.dll" && sha256 == &expected));
    assert!(error.to_string().contains(&format!(
        "unverified AE build (AfterFXLib.dll sha256={}); refusing to hook",
        &expected[..16]
    )));
    assert!(matches!(
        require_verified(&module, Some(&"0".repeat(64)), "afterfxlib", false),
        Err(ProfileError::Mismatch(_))
    ));
}

#[test]
fn installed_static_candidates_match_supplied_python_evidence() {
    let Some(path) = env::var_os("AELOC_ADAPTER_STATIC_REFERENCE") else {
        eprintln!("skip: AELOC_ADAPTER_STATIC_REFERENCE not set");
        return;
    };
    let rows: Vec<Value> = serde_json::from_slice(&fs::read(path).unwrap()).unwrap();
    assert!(!rows.is_empty());
    for row in rows {
        assert_eq!(row["state"], "candidate");
        let version = row["version"].as_str().unwrap();
        let executable = PathBuf::from(row["path"].as_str().unwrap());
        let support = executable.parent().unwrap();
        let tdb = support.join("TDB.dll");
        let media = support.join("MediaFoundation.dll");
        let expected = &row["candidate"];
        let actual = analyze_adapter(
            version,
            &support.join("AfterFXLib.dll"),
            &support.join("FLT.dll"),
            &tdb,
            Some(&media),
        )
        .unwrap_or_else(|error| panic!("{version}: {error}"));
        assert_eq!(&actual, expected, "{version}");
        if expected["popup_layout_verified"] == true {
            let sha = expected["popup_media_sha"].as_str().unwrap();
            verify_popup_layout(
                &tdb,
                expected["tdb_sha"].as_str().unwrap(),
                (!sha.is_empty()).then_some((media.as_path(), sha)),
            )
            .expect("recheck independent popup evidence");
            if !sha.is_empty() {
                assert!(
                    verify_popup_layout(
                        &tdb,
                        expected["tdb_sha"].as_str().unwrap(),
                        Some((media.as_path(), &"0".repeat(64))),
                    )
                    .is_err(),
                    "{version}: the optional MediaFoundation hash must match",
                );
            }
        }
        println!("{version}: Rust static fields match Python");
    }
}

#[test]
fn ae_2020_17_7_static_candidate_and_adopted_profiles() {
    let support = env::var_os("AELOC_AE_2020_SUPPORT_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(|| {
            PathBuf::from(r"C:\Program Files\Adobe\Adobe After Effects 2020\Support Files")
        });
    let draw = support.join("AfterFXLib.dll");
    let flt = support.join("FLT.dll");
    let tdb = support.join("TDB.dll");
    let dvaui = support.join("dvaui.dll");
    let media = support.join("MediaFoundation.dll");
    if !(draw.is_file() && flt.is_file() && tdb.is_file() && dvaui.is_file()) {
        eprintln!("skip: AE 2020 DLLs unavailable");
        return;
    }
    let expected_sha = "2949e34bde8658d20fb4801024f4e1fea5d4069f92835279f5791f9344722b30";
    if sha256_file(&draw).unwrap() != expected_sha {
        eprintln!("skip: installed AE 2020 build is not 17.7.0.45");
        return;
    }
    let version = "17.7.0.45";
    let (candidate, draw_error) = analyze_adapter_detailed(
        version,
        &draw,
        &flt,
        &tdb,
        media.is_file().then_some(media.as_path()),
    )
    .expect("17.7.0.45 static candidate");
    assert_eq!(draw_error, None);
    assert_eq!(candidate["parameter_draw_sha"], expected_sha);
    assert_eq!(candidate["popup_layout_verified"], true);
    assert_eq!(candidate["popup_media_sha"], "");

    let profiles = derive_adopted_production(
        &draw,
        &dvaui,
        version,
        expected_sha,
        candidate["popup_layout_verified"].as_bool().unwrap(),
    )
    .expect("17.7.0.45 adopted profiles");
    assert_eq!(profiles.draw["call_rva"], 0x16e3e75);
    assert_eq!(profiles.draw["draw_family"], "single");
    assert_eq!(profiles.draw["checkbox_sites"].as_array().map(Vec::len), Some(1));
    assert!(!profiles.classic_text.is_null());
    assert!(!profiles.classic_popup.is_null());
    assert!(!profiles.layer_popup.is_null());
    assert!(!profiles.popup.is_null());
    assert!(profiles.popup_error.is_empty());

    // 破坏 AfterFXLib.dll 时应透传具体错误原因而不是静默吞错。
    let dir = tempfile::tempdir().unwrap();
    let broken_draw = dir.path().join("AfterFXLib.dll");
    fs::write(&broken_draw, b"not a PE image").unwrap();
    let (broken_candidate, broken_error) =
        analyze_adapter_detailed(version, &broken_draw, &flt, &tdb, None)
            .expect("broken draw still returns registry candidate");
    assert_eq!(broken_candidate["parameter_draw_sha"], "");
    assert!(
        broken_error
            .as_deref()
            .is_some_and(|msg| !msg.is_empty()),
        "expected preserved draw error, got: {broken_error:?}"
    );
}
