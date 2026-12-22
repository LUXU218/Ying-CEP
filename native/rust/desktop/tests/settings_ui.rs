use std::fs;

use aelocalizer_desktop::{Workbench, execute};
use serde_json::Value;
use tempfile::tempdir;

fn open(root: &std::path::Path) -> Workbench {
    Workbench::with_installs(root.to_owned(), Vec::new(), false)
}

fn call(app: &mut Workbench, command: &str) -> Value {
    let response = execute(app, command);
    let report: Value = serde_json::from_str(&response).unwrap();
    assert_eq!(report["ok"], true, "{response}");
    report["data"].clone()
}

#[test]
fn appearance_values_validate_and_persist() {
    let folder = tempdir().unwrap();
    let root = folder.path().join("config");
    fs::create_dir_all(&root).unwrap();
    let mut app = open(&root);
    let initial = call(&mut app, r#"{"command":"settings-ui"}"#);
    assert_eq!(initial["appearance"]["theme"], "light");
    assert_eq!(initial["appearance"]["accent"], "blue");
    assert_eq!(initial["appearance"]["density"], "normal");
    assert_eq!(initial["appearance"]["fontScale"], "normal");
    assert_eq!(initial["appearance"]["autoScan"], true);
    assert_eq!(initial["appearance"]["plate"], 0.85);

    call(&mut app, r#"{"command":"set-accent","accent":"violet"}"#);
    call(&mut app, r#"{"command":"set-density","density":"compact"}"#);
    call(&mut app, r#"{"command":"set-font-scale","scale":"large"}"#);
    call(
        &mut app,
        r#"{"command":"set-ui-font","name":"Cascadia Mono"}"#,
    );
    call(
        &mut app,
        r##"{"command":"set-text-color","color":"#AABBCC"}"##,
    );
    call(
        &mut app,
        r#"{"command":"set-reduce-motion","enabled":true}"#,
    );
    call(&mut app, r#"{"command":"set-auto-scan","enabled":false}"#);

    let invalid = call(&mut app, r#"{"command":"set-accent","accent":"pink"}"#);
    assert_eq!(invalid["appearance"]["accent"], "violet");
    let invalid_color = call(&mut app, r#"{"command":"set-text-color","color":"red"}"#);
    assert_eq!(invalid_color["appearance"]["textColor"], "#aabbcc");

    let mut reloaded = open(&root);
    let saved = call(&mut reloaded, r#"{"command":"settings-ui"}"#);
    assert_eq!(saved["appearance"]["accent"], "violet");
    assert_eq!(saved["appearance"]["density"], "compact");
    assert_eq!(saved["appearance"]["fontScale"], "large");
    assert_eq!(saved["appearance"]["uiFont"], "Cascadia Mono");
    assert_eq!(saved["appearance"]["textColor"], "#aabbcc");
    assert_eq!(saved["appearance"]["reduceMotion"], true);
    assert_eq!(saved["appearance"]["autoScan"], false);

    let reset = call(&mut app, r#"{"command":"reset-appearance"}"#);
    assert_eq!(reset["appearance"]["accent"], "blue");
    assert_eq!(reset["appearance"]["density"], "normal");
    assert_eq!(reset["appearance"]["fontScale"], "normal");
    assert_eq!(reset["appearance"]["reduceMotion"], false);
    assert_eq!(reset["appearance"]["plate"], 0.85);
}

#[test]
fn update_repository_normalizes_and_rejects_invalid_input() {
    let folder = tempdir().unwrap();
    let root = folder.path().join("config");
    fs::create_dir_all(&root).unwrap();
    let mut app = open(&root);
    let initial = call(&mut app, r#"{"command":"settings-ui"}"#);
    assert_eq!(initial["update"]["repository"], "LUXU218/AeLocalizer");

    let saved = call(
        &mut app,
        r#"{"command":"set-update-repository","repository":"https://github.com/example/fork"}"#,
    );
    assert_eq!(saved["valid"], true);
    assert_eq!(saved["update"]["repository"], "example/fork");
    let settings = fs::read_to_string(root.join("settings.json")).unwrap();
    assert!(settings.contains("example/fork"));

    let rejected = call(
        &mut app,
        r#"{"command":"set-update-repository","repository":"not a repo"}"#,
    );
    assert_eq!(rejected["valid"], false);
    assert_eq!(rejected["update"]["repository"], "example/fork");
}

#[test]
fn data_usage_cache_clearing_and_diagnostic_text() {
    let folder = tempdir().unwrap();
    let root = folder.path().join("config");
    fs::create_dir_all(root.join("cache")).unwrap();
    fs::write(root.join("cache/blob.bin"), [0_u8; 2048]).unwrap();
    let mut app = open(&root);
    let usage = call(&mut app, r#"{"command":"data-usage"}"#);
    let text = usage["text"].as_str().unwrap();
    assert!(text.contains("2.0 KB"), "{text}");
    assert!(text.contains("1 个文件"), "{text}");

    fs::write(root.join("ai-cache.json"), r#"{"seed":"译文"}"#).unwrap();
    let before = call(&mut app, r#"{"command":"settings-ui"}"#);
    assert_eq!(before["cacheEntries"], 1);
    let cleared = call(&mut app, r#"{"command":"clear-ai-cache"}"#);
    assert_eq!(cleared["cacheEntries"], 0);
    assert!(!root.join("ai-cache.json").exists());

    let diagnostic = call(&mut app, r#"{"command":"diagnostic"}"#);
    let text = diagnostic["text"].as_str().unwrap();
    assert!(text.contains("AeLocalizer 1.0.42"), "{text}");
    assert!(text.contains("数据目录"), "{text}");
    assert!(text.contains("选定 AE: 未选"), "{text}");
}

#[test]
fn startup_toggle_without_helper_stays_disabled() {
    let folder = tempdir().unwrap();
    let root = folder.path().join("config");
    fs::create_dir_all(&root).unwrap();
    let mut app = open(&root);
    let state = call(&mut app, r#"{"command":"settings-ui"}"#);
    assert_eq!(state["startupWithAe"], false);

    let response = execute(&mut app, r#"{"command":"set-startup","enabled":true}"#);
    let report: Value = serde_json::from_str(&response).unwrap();
    assert_eq!(report["ok"], false, "{response}");
    let after = call(&mut app, r#"{"command":"settings-ui"}"#);
    assert_eq!(after["startupWithAe"], false);
}
