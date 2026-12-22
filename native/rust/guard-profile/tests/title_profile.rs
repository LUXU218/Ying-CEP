use std::{env, fs};

#[test]
fn effect_title_owner_profile_matches_python_when_fixtures_are_set() {
    let (Ok(afterfxlib), Ok(tdb)) = (env::var("AELOC_AE_AFTERFXLIB"), env::var("AELOC_AE_TDB"))
    else {
        println!("skip: AELOC_AE_AFTERFXLIB/AELOC_AE_TDB not set");
        return;
    };
    let expected_path = match env::var("AELOC_E37E_PY_TITLE_JSON") {
        Ok(path) if !path.is_empty() => path,
        _ => {
            println!("skip: AELOC_E37E_PY_TITLE_JSON not set");
            return;
        }
    };
    let expected: serde_json::Value =
        serde_json::from_slice(&fs::read(&expected_path).expect("read Python profile"))
            .expect("parse Python profile");
    let actual = aelocalizer_guard_profile::effect_title_owner_profile(
        std::path::Path::new(&afterfxlib),
        Some(std::path::Path::new(&tdb)),
    )
    .expect("derive Rust effect title profile");
    assert_eq!(actual, expected);
    assert_eq!(actual["caption"]["topic_offset"], 0x70);
    assert_eq!(actual["caption"]["string_offset"], 0x38);
}
