use aelocalizer_translation::Cache;
use std::fs;

#[test]
fn failed_flush_keeps_both_the_damaged_file_and_pending_translations() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("cache.json");
    let cache = Cache::open(&path);
    cache.put("new".into(), "新词".into());

    let broken = br#"{"old":"#;
    fs::write(&path, broken).unwrap();
    assert!(cache.flush().is_err());
    assert_eq!(fs::read(&path).unwrap(), broken);

    fs::write(&path, r#"{"old":"旧词"}"#).unwrap();
    cache.flush().unwrap();
    let saved = Cache::open(path);
    assert_eq!(saved.get("old").as_deref(), Some("旧词"));
    assert_eq!(saved.get("new").as_deref(), Some("新词"));
}
