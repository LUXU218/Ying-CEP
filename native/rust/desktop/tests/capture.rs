use std::{fs, path::PathBuf};

use aelocalizer_desktop::{Workbench, execute};
use aelocalizer_dictionary::{AutoKind, AutoRow, DictStore};
use serde_json::{Value, json};
use tempfile::tempdir;

fn workbench(root: PathBuf) -> Workbench {
    Workbench::with_installs(root, Vec::new(), false)
}

fn run(app: &mut Workbench, command: Value) -> Value {
    serde_json::from_str(&execute(app, &command.to_string())).unwrap()
}

#[test]
fn missing_capture_reports_unavailable_without_engine() {
    let folder = tempdir().unwrap();
    let mut app = workbench(folder.path().join("config"));
    let reply = run(&mut app, json!({ "command": "capture-missing" }));
    assert_eq!(reply["ok"], json!(true));
    let data = &reply["data"];
    assert_eq!(data["available"], json!(false));
    assert_eq!(data["seen"], json!(0));
    assert_eq!(data["items"].as_array().unwrap().len(), 0);
    assert!(
        data["channels"][0]
            .as_str()
            .unwrap()
            .contains("尚未包含汉化引擎")
    );

    let catalog = run(&mut app, json!({ "command": "capture-catalog" }));
    assert_eq!(catalog["data"]["available"], json!(false));
    assert_eq!(catalog["data"]["items"].as_array().unwrap().len(), 0);
    assert!(
        catalog["data"]["message"]
            .as_str()
            .unwrap()
            .contains("全量枚举")
    );

    let corpus = run(&mut app, json!({ "command": "corpus-full-diff" }));
    assert_eq!(corpus["data"]["available"], json!(false));
    assert!(
        corpus["data"]["message"]
            .as_str()
            .unwrap()
            .contains("语料全量")
    );
}

#[test]
fn commits_manual_pairs_into_locked_user_layer() {
    let folder = tempdir().unwrap();
    let root = folder.path().join("config");
    let mut app = workbench(root.clone());
    let reply = run(
        &mut app,
        json!({
            "command": "commit-captured-words",
            "pairs": [
                { "en": "Glow Threshold", "zh": "辉光阈值" },
                { "en": "  ", "zh": "忽略" },
                { "en": "Union", "zh": "  " }
            ]
        }),
    );
    assert_eq!(reply["ok"], json!(true));
    assert_eq!(reply["data"]["saved"], json!(1));
    assert!(
        reply["data"]["message"]
            .as_str()
            .unwrap()
            .contains("已记入 1 条")
    );
    let saved: Value =
        serde_json::from_str(&fs::read_to_string(root.join("store.json")).unwrap()).unwrap();
    assert_eq!(saved["user_locked"]["Glow Threshold"], json!("辉光阈值"));
    assert!(saved["user"].get("Union").is_none());
}

#[test]
fn effect_options_include_verified_keys_and_persist_overrides() {
    let folder = tempdir().unwrap();
    let root = folder.path().join("config");
    let mut app = workbench(root.clone());

    let empty = run(
        &mut app,
        json!({ "command": "effect-options", "includeVerified": false }),
    );
    assert_eq!(empty["ok"], json!(true));
    assert_eq!(empty["data"]["options"].as_array().unwrap().len(), 0);
    assert!(
        empty["data"]["message"]
            .as_str()
            .unwrap()
            .contains("尚未包含汉化引擎")
    );

    let verified = run(
        &mut app,
        json!({ "command": "effect-options", "includeVerified": true }),
    );
    let options = verified["data"]["options"].as_array().unwrap();
    assert_eq!(options.len(), 2);
    assert_eq!(
        options[0]["label"],
        json!("S_Glow / S_Glow-0530 / Union · 已核验预置")
    );

    let saved = run(
        &mut app,
        json!({
            "command": "save-effect-option",
            "effect": "S_Glow",
            "parameter": "S_Glow-0530",
            "en": "Union",
            "zh": "并集"
        }),
    );
    assert_eq!(saved["ok"], json!(true));
    assert!(
        saved["data"]["message"]
            .as_str()
            .unwrap()
            .contains("尚未确认引擎读取")
    );
    let stored: Value =
        serde_json::from_str(&fs::read_to_string(root.join("store.json")).unwrap()).unwrap();
    assert_eq!(
        stored["scoped_popup_overrides"]["S_Glow\u{1f}S_Glow-0530\u{1f}Union"],
        json!("并集")
    );

    let listed = run(
        &mut app,
        json!({ "command": "effect-options", "includeVerified": false }),
    );
    let options = listed["data"]["options"].as_array().unwrap();
    assert_eq!(options.len(), 1);
    assert_eq!(options[0]["zh"], json!("并集"));
    assert!(options[0]["label"].as_str().unwrap().ends_with("· 已保存"));

    let rejected = run(
        &mut app,
        json!({
            "command": "save-effect-option",
            "effect": "S_Glow",
            "parameter": "S_Glow-0530",
            "en": "Difference",
            "zh": "差异"
        }),
    );
    assert_eq!(rejected["ok"], json!(false));
    assert!(
        rejected["error"]
            .as_str()
            .unwrap()
            .contains("未能确认此选项所属参数")
    );

    let invalid = run(
        &mut app,
        json!({
            "command": "save-effect-option",
            "effect": "S_Glow",
            "parameter": "S_Glow-0530",
            "en": "Union",
            "zh": "并|集"
        }),
    );
    assert_eq!(invalid["ok"], json!(false));

    let removed = run(
        &mut app,
        json!({
            "command": "save-effect-option",
            "effect": "S_Glow",
            "parameter": "S_Glow-0530",
            "en": "Union",
            "zh": ""
        }),
    );
    assert_eq!(removed["ok"], json!(true));
    let cleared = run(
        &mut app,
        json!({ "command": "effect-options", "includeVerified": false }),
    );
    assert_eq!(cleared["data"]["options"].as_array().unwrap().len(), 0);
}

#[test]
fn edits_and_undoes_saved_auto_translation_history() {
    let folder = tempdir().unwrap();
    let root = folder.path().join("config");
    fs::create_dir_all(&root).unwrap();
    let path = root.join("store.json");
    let mut store = DictStore::load(&path).unwrap();
    let batch = store
        .save_auto_batch(
            &path,
            [AutoRow::new(
                AutoKind::Enum,
                "S_Glow",
                "S_Glow-0530",
                "Union",
                "并集",
            )],
            "探针批次",
        )
        .unwrap()
        .unwrap();
    let mut app = workbench(root.clone());

    let history = run(&mut app, json!({ "command": "capture-history" }));
    let batches = history["data"]["history"].as_array().unwrap();
    assert_eq!(batches.len(), 1);
    assert_eq!(batches[0]["origin"], json!("探针批次"));
    assert_eq!(batches[0]["rows"][0]["en"], json!("Union"));
    assert_eq!(batches[0]["rows"][0]["locked"], json!(false));

    let locked = run(
        &mut app,
        json!({
            "command": "lock-auto-translation",
            "batchId": batch.id,
            "kind": "enum",
            "effect": "S_Glow",
            "parameter": "S_Glow-0530",
            "en": "Union",
            "zh": "联合"
        }),
    );
    assert_eq!(locked["ok"], json!(true));
    assert_eq!(locked["data"]["ok"], json!(true));

    let history = run(&mut app, json!({ "command": "capture-history" }));
    let row = &history["data"]["history"][0]["rows"][0];
    assert_eq!(row["zh"], json!("联合"));
    assert_eq!(row["locked"], json!(true));

    let undone = run(
        &mut app,
        json!({ "command": "undo-auto-translation", "batchId": batch.id }),
    );
    assert_eq!(undone["ok"], json!(true));
    assert_eq!(undone["data"]["removed"], json!(0));
    assert!(
        undone["data"]["message"]
            .as_str()
            .unwrap()
            .contains("锁定译名已保留")
    );

    let history = run(&mut app, json!({ "command": "capture-history" }));
    assert_eq!(history["data"]["history"].as_array().unwrap().len(), 0);
    let stored: Value = serde_json::from_str(&fs::read_to_string(&path).unwrap()).unwrap();
    assert_eq!(stored["auto_batches"].as_array().unwrap().len(), 0);
    assert_eq!(
        stored["locked_auto_terms"]["S_Glow\u{1f}S_Glow-0530\u{1f}Union"],
        json!("联合")
    );
}
