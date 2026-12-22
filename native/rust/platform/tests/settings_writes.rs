use aelocalizer_platform::settings;
use serde_json::json;
use std::fs;

#[test]
fn corrupt_settings_are_not_overwritten_by_a_single_field_update() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join(settings::FILE_NAME);
    let partial = br#"{"keep":"value","incomplete":"#;
    fs::write(&path, partial).unwrap();
    assert!(!settings::put(dir.path(), "extra", json!(true)));
    assert_eq!(fs::read(&path).unwrap(), partial);
}
