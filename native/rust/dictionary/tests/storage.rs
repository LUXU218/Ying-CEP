use aelocalizer_dictionary::{DictStore, Error, LayerEntries, LegacyKeys, load_legacy_layer};
use std::fs;

#[test]
fn stale_draft_rolls_back_only_changed_entries_and_keeps_locks() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("store.json");
    let mut first = DictStore::load(&path).unwrap();
    first.upsert_user("A", "甲", Some(true));
    first.upsert_user("B", "乙", Some(false));
    first.save(&path).unwrap();
    let mut stale = DictStore::load(&path).unwrap();
    let before = stale.snapshot().unwrap();
    let revision = stale.revision();
    assert!(stale.lookup("A").unwrap().locked);
    first.upsert_user("C", "丙", None);
    first.save(&path).unwrap();

    let draft = LayerEntries::from([
        ("A".into(), "改甲".into()), ("B".into(), "改乙".into()), ("D".into(), "丁".into()),
    ]);
    assert!(matches!(stale.save_user_entries(&path, draft), Err(Error::ConcurrentUpdate)));
    assert_eq!(stale.snapshot().unwrap(), before);
    assert_eq!(stale.revision(), revision);
    assert_eq!(stale.lookup("A").unwrap().zh, "甲");
    assert_eq!(DictStore::load(&path).unwrap().lookup("C").unwrap().zh, "丙");
}

#[test]
fn undo_clear_keeps_new_edits_even_if_lock_state_changed() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("store.json");
    let mut store = DictStore::load(&path).unwrap();
    store.upsert_user("A", "旧译", Some(true));
    store.upsert_user("B", "保留", Some(false));
    store.clear(&path, None).unwrap();
    store.upsert_user("A", "新译", Some(false));
    store.undo_clear(&path, &dir.path().join("legacy.json"), None).unwrap();

    let store = DictStore::load(&path).unwrap();
    let a = store.lookup("A").unwrap();
    assert_eq!(a.zh, "新译");
    assert!(!a.locked);
    assert_eq!(store.lookup("B").unwrap().zh, "保留");
}

#[test]
fn legacy_layer_must_be_a_plain_name() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().join("layers");
    fs::create_dir(&root).unwrap();
    fs::write(dir.path().join("outside.json"), b"{}").unwrap();
    for name in ["../outside", r"..\outside", "NUL", "C:outside"] {
        assert!(load_legacy_layer(&root, name, &LegacyKeys::default()).is_err());
    }
}
