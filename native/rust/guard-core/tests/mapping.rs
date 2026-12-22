use std::fs;

use aelocalizer_guard_core::mapping::{MappingLoader, SCOPE_KEY};
use serde_json::{Value, json};
use tempfile::TempDir;

const KEY: &str = "effect\u{1f}parameter\u{1f}Off";

fn loader() -> (TempDir, MappingLoader) {
    let dir = TempDir::new().unwrap();
    let loader = MappingLoader::new(dir.path());
    (dir, loader)
}

fn write(dir: &TempDir, name: &str, bytes: &[u8]) {
    fs::write(dir.path().join(name), bytes).unwrap();
}

fn scoped(value: &str) -> Vec<u8> {
    let mut object = serde_json::Map::new();
    object.insert(KEY.to_owned(), json!(value));
    serde_json::to_vec(&Value::Object(object)).unwrap()
}

#[test]
fn unchanged_documents_are_parsed_once() {
    let (dir, mut loader) = loader();
    write(&dir, "extra_overrides.json", "{\"Off\":\"关\"}".as_bytes());
    write(&dir, "scoped_popup.json", &scoped("关闭"));
    let first = loader.refresh();
    assert!(first.ready);
    assert!(first.changed);
    assert_eq!(loader.parse_count(), 2);
    assert_eq!(loader.mapping()["Off"], json!("关"));
    assert_eq!(loader.mapping()[KEY], json!("关闭"));

    for _ in 0..8 {
        let refresh = loader.refresh();
        assert!(refresh.ready);
        assert!(!refresh.changed);
    }
    assert_eq!(loader.parse_count(), 2);
}

#[test]
fn replacement_and_same_size_in_place_edit_are_observed() {
    let (dir, mut loader) = loader();
    write(&dir, "extra_overrides.json", "{\"Off\":\"甲\"}".as_bytes());
    write(&dir, "scoped_popup.json", &scoped("乙"));
    assert!(loader.refresh().ready);

    write(&dir, "extra_overrides.json", "{\"Off\":\"丙\"}".as_bytes());
    assert!(loader.refresh().ready);
    assert_eq!(loader.mapping()["Off"], json!("丙"));
    assert_eq!(loader.mapping()[KEY], json!("乙"));

    write(&dir, "scoped_popup.json", &scoped("丁"));
    assert!(loader.refresh().ready);
    assert_eq!(loader.mapping()[KEY], json!("丁"));
}

#[test]
fn unavailable_or_invalid_base_retains_last_good_map() {
    let (dir, mut loader) = loader();
    write(&dir, "extra_overrides.json", "{\"Off\":\"关\"}".as_bytes());
    assert!(loader.refresh().ready);
    fs::remove_file(dir.path().join("extra_overrides.json")).unwrap();
    for invalid in [
        None,
        Some(&b"{"[..]),
        Some(&b"[]"[..]),
        Some(&b"\xef\xbb\xbf{}"[..]),
    ] {
        if let Some(bytes) = invalid {
            write(&dir, "extra_overrides.json", bytes);
        }
        let refresh = loader.refresh();
        assert!(!refresh.ready);
        assert!(!loader.map_error().is_empty());
        assert_eq!(loader.mapping()["Off"], json!("关"));
    }
    write(&dir, "extra_overrides.json", "{}".as_bytes());
    let refresh = loader.refresh();
    assert!(refresh.ready);
    assert!(refresh.changed);
    assert!(loader.map_error().is_empty());
    assert!(loader.mapping().is_empty());
}

#[test]
fn scoped_file_is_optional_and_reloaded_after_failure() {
    let (dir, mut loader) = loader();
    write(&dir, "extra_overrides.json", "{\"Off\":\"关\"}".as_bytes());
    assert!(loader.refresh().ready);
    assert!(!loader.mapping().contains_key(KEY));

    write(&dir, "scoped_popup.json", &scoped("专属"));
    assert!(loader.refresh().ready);
    assert_eq!(loader.mapping()[KEY], json!("专属"));

    write(&dir, "scoped_popup.json", b"{");
    let refresh = loader.refresh();
    assert!(refresh.ready);
    assert!(loader.map_error().is_empty());
    assert_eq!(loader.mapping()["Off"], json!("关"));
    assert!(!loader.mapping().contains_key(KEY));

    write(&dir, "scoped_popup.json", &scoped("专属"));
    assert!(loader.refresh().ready);
    assert_eq!(loader.mapping()[KEY], json!("专属"));
    fs::remove_file(dir.path().join("scoped_popup.json")).unwrap();
    assert!(loader.refresh().ready);
    assert!(!loader.mapping().contains_key(KEY));
}

#[test]
fn identical_bytes_are_retried_after_scoped_parse_failure() {
    let (dir, mut loader) = loader();
    write(&dir, "extra_overrides.json", "{\"Off\":\"关\"}".as_bytes());
    write(&dir, "scoped_popup.json", b"{");
    assert!(loader.refresh().ready);
    let first = loader.parse_count();
    assert!(loader.refresh().ready);
    assert_eq!(loader.parse_count(), first + 2);
    assert_eq!(loader.mapping()["Off"], json!("关"));
}

#[test]
fn semantic_equivalence_does_not_republish() {
    let (dir, mut loader) = loader();
    write(&dir, "extra_overrides.json", "{\"Off\":\"关\"}".as_bytes());
    assert!(loader.refresh().changed);
    write(
        &dir,
        "extra_overrides.json",
        "{ \"Off\" : \"关\" }".as_bytes(),
    );
    let refresh = loader.refresh();
    assert!(refresh.ready);
    assert!(!refresh.changed);
    assert_eq!(loader.mapping()["Off"], json!("关"));
}

#[test]
fn warm_cache_still_checks_read_access() {
    let (dir, mut loader) = loader();
    write(&dir, "extra_overrides.json", "{\"Off\":\"关\"}".as_bytes());
    assert!(loader.refresh().ready);
    fs::remove_file(dir.path().join("extra_overrides.json")).unwrap();
    let refresh = loader.refresh();
    assert!(!refresh.ready);
    assert_eq!(loader.mapping()["Off"], json!("关"));
    write(&dir, "extra_overrides.json", "{}".as_bytes());
    assert!(loader.refresh().ready);
    assert!(loader.map_error().is_empty());
}

#[test]
fn plugin_scope_and_translation_value_rules_are_preserved() {
    let (dir, mut loader) = loader();
    let mut object = serde_json::Map::new();
    object.insert(SCOPE_KEY.to_owned(), json!(["Plugin"]));
    object.insert("Off".to_owned(), json!("关"));
    object.insert("bad\u{1f}".to_owned(), json!("x"));
    object.insert("param\u{1f}X\u{1f}Y".to_owned(), json!("好"));
    object.insert("effect\u{1f}P\u{1f}On".to_owned(), json!("含|竖线"));
    write(
        &dir,
        "extra_overrides.json",
        &serde_json::to_vec(&Value::Object(object)).unwrap(),
    );
    assert!(loader.refresh().ready);
    assert_eq!(
        loader.mapping()[SCOPE_KEY],
        json!(["Plugin"]),
        "scope arrays stay in the wire map"
    );
    assert_eq!(loader.mapping()["param\u{1f}X\u{1f}Y"], json!("好"));
    assert!(!loader.mapping().contains_key("bad\u{1f}"));
    assert!(!loader.mapping().contains_key("effect\u{1f}P\u{1f}On"));

    let mut object = serde_json::Map::new();
    object.insert(SCOPE_KEY.to_owned(), json!([""]));
    write(
        &dir,
        "extra_overrides.json",
        &serde_json::to_vec(&Value::Object(object)).unwrap(),
    );
    let refresh = loader.refresh();
    assert!(!refresh.ready);
    assert!(loader.map_error().contains("invalid-plugin-scope"));
    assert_eq!(loader.mapping()["param\u{1f}X\u{1f}Y"], json!("好"));
}
