use std::fs;

use aelocalizer_guard_core::capture::{CAPTURE_FILES, clear_capture, write_capture};
use serde_json::{Value, json};
use tempfile::TempDir;

fn read(dir: &TempDir, name: &str) -> Value {
    serde_json::from_str(&fs::read_to_string(dir.path().join(name)).unwrap()).unwrap()
}

#[test]
fn writes_all_five_capture_files() {
    let dir = TempDir::new().unwrap();
    let observation = json!({
        "rev": 7,
        "seen": {"Amount": 1, " Phase RGB": 1, "Mult": 1},
        "applied": {"Amount": 1},
        "miss": {" Phase RGB": "capacity"},
        "enum_seen": {"Mult": 1},
        "diagnostics": [{"en": "Amount"}],
        "scopes": [{"source": "definition"}],
        "host": {"pid": 7},
        "popup_definitions": [{"options": ["Off", "On"]}],
    });
    write_capture(dir.path(), &observation).unwrap();
    assert_eq!(
        read(&dir, "all_param_names.json"),
        json!([" Phase RGB", "Amount", "Mult"])
    );
    assert_eq!(read(&dir, "renamed_names.json"), json!(["Amount"]));
    assert_eq!(
        read(&dir, "rename_miss.json"),
        json!([{"en": " Phase RGB", "why": "capacity"}])
    );
    assert_eq!(read(&dir, "enum_missing.json"), json!(["Mult"]));
    let diagnostics = read(&dir, "label_diagnostics.json");
    assert_eq!(diagnostics["rows"], json!([{"en": "Amount"}]));
    assert_eq!(
        diagnostics["miss"],
        json!([{"en": " Phase RGB", "why": "capacity"}])
    );
    assert_eq!(diagnostics["scopes"], json!([{"source": "definition"}]));
    assert_eq!(diagnostics["host"], json!({"pid": 7}));
    assert_eq!(
        diagnostics["popup_definitions"],
        json!([{"options": ["Off", "On"]}])
    );
}

#[test]
fn empty_observation_writes_valid_empty_arrays() {
    let dir = TempDir::new().unwrap();
    write_capture(dir.path(), &json!({})).unwrap();
    for name in CAPTURE_FILES {
        let value = read(&dir, name);
        if name == "label_diagnostics.json" {
            assert_eq!(value["rows"], json!([]));
            assert_eq!(value["miss"], json!([]));
            assert_eq!(value["scopes"], json!([]));
            assert_eq!(value["host"], Value::Null);
            assert_eq!(value["popup_definitions"], json!([]));
        } else {
            assert_eq!(value, json!([]), "{name}");
        }
    }
}

#[test]
fn miss_rows_are_capped_and_ordered() {
    let dir = TempDir::new().unwrap();
    let mut miss = serde_json::Map::new();
    for index in 0..2500 {
        miss.insert(format!("w{index:04}"), json!("capacity"));
    }
    write_capture(dir.path(), &json!({"miss": miss})).unwrap();
    let rows = read(&dir, "rename_miss.json");
    assert_eq!(rows.as_array().unwrap().len(), 2000);
    assert_eq!(rows[0]["en"], json!("w0000"));
    assert_eq!(rows[1999]["en"], json!("w1999"));
}

#[test]
fn bad_payload_is_rejected_without_partial_publish() {
    let dir = TempDir::new().unwrap();
    let result = write_capture(dir.path(), &json!({"seen": 5}));
    assert!(result.is_err());
    assert!(
        CAPTURE_FILES
            .iter()
            .all(|name| !dir.path().join(name).exists())
    );
}

#[test]
fn startup_cleanup_removes_only_capture_files() {
    let dir = TempDir::new().unwrap();
    for name in CAPTURE_FILES {
        fs::write(dir.path().join(name), "stale").unwrap();
    }
    let unrelated = dir.path().join("unrelated.txt");
    fs::write(&unrelated, "keep").unwrap();
    clear_capture(dir.path());
    for name in CAPTURE_FILES {
        assert!(!dir.path().join(name).exists(), "{name}");
    }
    assert_eq!(fs::read_to_string(unrelated).unwrap(), "keep");
}

#[test]
fn atomic_publish_replaces_existing_snapshot() {
    let dir = TempDir::new().unwrap();
    write_capture(dir.path(), &json!({"seen": {"Old": 1}})).unwrap();
    write_capture(dir.path(), &json!({"seen": {"New": 1}})).unwrap();
    assert_eq!(read(&dir, "all_param_names.json"), json!(["New"]));
}
