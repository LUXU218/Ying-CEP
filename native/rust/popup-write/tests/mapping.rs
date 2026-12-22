use std::{
    fs,
    path::{Path, PathBuf},
    sync::atomic::{AtomicU64, Ordering},
};

use aelocalizer_popup_write::{Mapping, ensure_capacity, sha256_hex};

static NEXT_FIXTURE: AtomicU64 = AtomicU64::new(0);

fn fixture_dir() -> PathBuf {
    let id = NEXT_FIXTURE.fetch_add(1, Ordering::Relaxed);
    let dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("target")
        .join("test-data")
        .join(format!("mapping-{}-{id}", std::process::id()));
    let _ = fs::remove_dir_all(&dir);
    fs::create_dir_all(&dir).unwrap();
    dir
}

fn write_dict(dir: &Path) -> PathBuf {
    let path = dir.join("extra_overrides.json");
    let dict = serde_json::json!({
        "\u{1f}plugin_scope": ["CC Light Burst 2.5"],
        "Fade": "淡化",
        "Center": "中心",
        "CC Light Burst 2.5\u{1f}CC Light Burst 2.5-0004\u{1f}Fade": "渐隐",
        "CC Light Burst 2.5\u{1f}CC Light Burst 2.5-0004\u{1f}Straight": "直线",
        "CC Light Burst 2.5\u{1f}CC Light Burst 2.5-0004\u{1f}Center": "中心|错误",
        "param\u{1f}BCC_TEST\u{1f}BCC_TEST-0001\u{1f}Bad": "坏|值"
    });
    fs::write(&path, serde_json::to_vec_pretty(&dict).unwrap()).unwrap();
    path
}

#[test]
fn scoped_then_global_matches_python_popup_session() {
    let dir = fixture_dir();
    let path = write_dict(&dir);
    let mapping = Mapping::load(&dir).unwrap();
    assert_eq!(mapping.base_sha256, sha256_hex(&fs::read(&path).unwrap()));
    assert_eq!(mapping.scoped_sha256, None);

    let translation = mapping
        .translate(
            b"Straight|Fade|Center",
            "CC Light Burst 2.5",
            "CC Light Burst 2.5-0004",
        )
        .unwrap();
    assert_eq!(translation.text, "直线|渐隐|中心");
    assert_eq!(translation.parts, vec!["直线", "渐隐", "中心"]);
    assert_eq!(
        hex::encode(&translation.bytes).to_uppercase(),
        "D6B1CFDF7CBDA5D2FE7CD6D0D0C4"
    );
    assert!(ensure_capacity(&translation.bytes, 21).is_ok());
    assert!(ensure_capacity(&translation.bytes, 14).is_err());

    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn scoped_lookup_falls_back_atomically() {
    let dir = fixture_dir();
    write_dict(&dir);
    let mapping = Mapping::load(&dir).unwrap();
    let translation = mapping
        .translate(b"Straight|Fade|Center", "Other Effect", "Other Effect-0001")
        .unwrap();
    assert_eq!(translation.text, "Straight|淡化|中心");
    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn utf8_popup_uses_its_verified_encoding_and_counts_encoded_bytes() {
    let dir = fixture_dir();
    write_dict(&dir);
    let mapping = Mapping::load(&dir).unwrap();
    let translation = mapping
        .translate_with_encoding(
            "Straight|Fade|Café".as_bytes(),
            "CC Light Burst 2.5",
            "CC Light Burst 2.5-0004",
            "utf8",
        )
        .unwrap();
    assert_eq!(translation.bytes, "直线|渐隐|Café".as_bytes());
    assert!(ensure_capacity(&translation.bytes, translation.bytes.len() as u64).is_err());
    assert!(ensure_capacity(&translation.bytes, translation.bytes.len() as u64 + 1).is_ok());
    assert!(
        mapping
            .translate_with_encoding(&[0xff], "fx", "menu", "utf8")
            .is_err()
    );
    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn invalid_scoped_values_are_not_mapped() {
    let dir = fixture_dir();
    write_dict(&dir);
    let mapping = Mapping::load(&dir).unwrap();
    let translation = mapping
        .translate(b"Center", "CC Light Burst 2.5", "CC Light Burst 2.5-0004")
        .unwrap();
    assert_eq!(translation.text, "中心");
    let translation = mapping
        .translate(b"Bad", "BCC_TEST", "BCC_TEST-0001")
        .unwrap();
    assert_eq!(translation.text, "Bad");
    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn existing_chinese_parts_are_preserved() {
    let dir = fixture_dir();
    write_dict(&dir);
    let mapping = Mapping::load(&dir).unwrap();
    let translation = mapping
        .translate(
            b"\xD6\xB1\xCF\xDF|Fade",
            "CC Light Burst 2.5",
            "CC Light Burst 2.5-0004",
        )
        .unwrap();
    assert_eq!(translation.text, "直线|渐隐");
    let _ = fs::remove_dir_all(&dir);
}
