use std::{
    fs,
    path::PathBuf,
    thread,
    time::{Duration, Instant},
};

use aelocalizer_core::inventory::AeInstall;
use aelocalizer_desktop::{Command, Workbench, execute};
use serde_json::json;
use tempfile::tempdir;

#[test]
fn scans_and_persists_existing_plugin_selection() {
    let folder = tempdir().unwrap();
    let install = folder.path().join("Adobe After Effects 2024");
    let plugins = install.join("Support Files/Plug-ins/Sapphire");
    fs::create_dir_all(&plugins).unwrap();
    fs::write(
        plugins.join("S_Shake.aex"),
        b"MIB8eman\0\0\0\0\x07\0\0\0\x07S_Shake",
    )
    .unwrap();
    let data = folder.path().join("config");
    let installs = vec![AeInstall {
        version: "2024".into(),
        root: install,
    }];
    let mut app = Workbench::with_installs(data.clone(), installs.clone(), false);
    let state = app
        .handle(Command::Scan {
            version: "2024".into(),
        })
        .unwrap();
    assert_eq!(state["groups"][0]["label"], "S_Shake");
    let selected = app
        .handle(Command::TogglePlugin {
            id: "s_shake".into(),
        })
        .unwrap();
    assert_eq!(selected["selectedCount"], 1);
    let saved = fs::read_to_string(data.join("selection-2024.json")).unwrap();
    assert!(saved.contains("\"aeloc-inventory/1\""));

    let mut reopened = Workbench::with_installs(data, installs, false);
    let state = reopened
        .handle(Command::Scan {
            version: "2024".into(),
        })
        .unwrap();
    assert_eq!(state["selectedCount"], 1);
    assert_eq!(state["groups"][0]["selected"], true);
}

#[test]
fn background_scan_keeps_selection_edits_and_discards_a_previous_version() {
    let folder = tempdir().unwrap();
    let install = folder.path().join("Adobe After Effects 2024");
    let plugins = install.join("Support Files/Plug-ins/Sapphire");
    fs::create_dir_all(&plugins).unwrap();
    fs::write(
        plugins.join("S_Shake.aex"),
        b"MIB8eman\0\0\0\0\x07\0\0\0\x07S_Shake",
    )
    .unwrap();
    let mut app = Workbench::with_installs(
        folder.path().join("config"),
        vec![
            AeInstall {
                version: "2024".into(),
                root: install,
            },
            AeInstall {
                version: "2025".into(),
                root: folder.path().join("ae2025"),
            },
        ],
        false,
    );
    let command = |app: &mut Workbench, request: &str| {
        let reply: serde_json::Value = serde_json::from_str(&execute(app, request)).unwrap();
        assert_eq!(reply["ok"], true, "{reply}");
        reply["data"].clone()
    };
    let legacy = command(&mut app, r#"{"command":"scan","version":"2024"}"#);
    assert!(legacy["nameStats"].is_string());
    let start = r#"{"command":"start-plugin-scan","version":"2024"}"#;
    command(&mut app, start);
    command(&mut app, start);
    let selected = command(
        &mut app,
        r#"{"command":"plugin-selection","action":"toggle","id":"s_shake"}"#,
    );
    assert_eq!(selected["selectedCount"], 1);
    assert_eq!(selected["groups"][0]["selected"], true);
    assert!(selected.get("nameStats").is_none());
    let poll = r#"{"command":"poll-plugin-scan"}"#;
    let deadline = Instant::now() + Duration::from_secs(3);
    let scanned = loop {
        let result = command(&mut app, poll);
        if result["pending"] != true {
            break result;
        }
        assert!(
            Instant::now() < deadline,
            "background scan did not complete"
        );
        thread::sleep(Duration::from_millis(5));
    };
    assert_eq!(scanned["aeVersion"], "2024");
    assert_eq!(scanned["groups"][0]["selected"], true);
    command(&mut app, start);
    command(
        &mut app,
        r#"{"command":"set-plugin-version","version":"2025"}"#,
    );
    assert_eq!(command(&mut app, poll), json!({"pending": false}));
    let groups = command(&mut app, r#"{"command":"plugin-groups"}"#);
    assert_eq!(groups["aeVersion"], "2025");
    assert_eq!(groups["groups"], json!([]));
}

#[test]
fn workbench_poll_sends_capture_history_only_when_requested() {
    let folder = tempdir().unwrap();
    let mut app = Workbench::with_installs(folder.path().into(), Vec::new(), false);
    let idle = app
        .handle(Command::WorkbenchPoll { history: false })
        .unwrap();
    assert!(idle["capture"].get("history").is_none());
    assert_eq!(idle["capture"]["enabled"], false);
    assert!(idle["engine"]["session"].is_object());
    let opened = app
        .handle(Command::WorkbenchPoll { history: true })
        .unwrap();
    assert_eq!(opened["capture"]["history"], json!([]));
    assert_eq!(
        app.handle(Command::CaptureHistory).unwrap()["history"],
        json!([])
    );
}

#[test]
fn rejects_unknown_install_versions_without_loading_a_path() {
    let folder = tempdir().unwrap();
    let root = folder.path().join("config");
    let mut app = Workbench::with_installs(
        root,
        vec![AeInstall {
            version: "2024".into(),
            root: PathBuf::from("unused"),
        }],
        false,
    );
    assert!(
        app.handle(Command::Scan {
            version: "../custom".into()
        })
        .is_err()
    );
    assert_eq!(
        app.handle(Command::State).unwrap()["selectedCount"],
        json!(0)
    );
}

#[test]
fn set_version_switches_current_version_and_persists_it() {
    let folder = tempdir().unwrap();
    let data = folder.path().join("config");
    let installs = vec![
        AeInstall {
            version: "2024".into(),
            root: folder.path().join("ae2024"),
        },
        AeInstall {
            version: "2025".into(),
            root: folder.path().join("ae2025"),
        },
    ];
    let mut app = Workbench::with_installs(data.clone(), installs, false);
    let state = app
        .handle(Command::SetVersion {
            version: "2025".into(),
        })
        .unwrap();
    assert_eq!(state["aeVersion"], "2025");
    assert!(
        app.handle(Command::SetVersion {
            version: "../custom".into()
        })
        .is_err()
    );
    let settings = fs::read_to_string(data.join("settings.json")).unwrap();
    assert!(settings.contains("ae_version"));
    assert!(settings.contains("2025"));
}

#[test]
fn saves_searches_and_undoes_dictionary_words() {
    let folder = tempdir().unwrap();
    let root = folder.path().join("config");
    fs::create_dir_all(&root).unwrap();
    let mut app = Workbench::with_installs(root, Vec::new(), false);
    let view = app
        .handle(Command::SaveWord {
            key: "S_Glow".into(),
            zh: "S_辉光".into(),
        })
        .unwrap();
    assert_eq!(view["count"], 1);
    assert_eq!(view["rows"][0]["zh"], "S_辉光");
    let found = app
        .handle(Command::Dictionary {
            query: "辉光".into(),
        })
        .unwrap();
    assert_eq!(found["rows"].as_array().unwrap().len(), 1);
    let missed = app
        .handle(Command::Dictionary {
            query: "投影".into(),
        })
        .unwrap();
    assert!(missed["rows"].as_array().unwrap().is_empty());

    let cleared = app.handle(Command::ClearDictionary).unwrap();
    assert_eq!(cleared["count"], 0);
    assert_eq!(cleared["canUndoClear"], true);
    let restored = app.handle(Command::UndoClearDictionary).unwrap();
    assert_eq!(restored["count"], 1);

    let removed = app
        .handle(Command::SaveWord {
            key: "S_Glow".into(),
            zh: String::new(),
        })
        .unwrap();
    assert_eq!(removed["count"], 0);
}

#[test]
fn saves_translation_settings_and_masks_the_stored_key() {
    let folder = tempdir().unwrap();
    let root = folder.path().join("config");
    fs::create_dir_all(&root).unwrap();
    let mut app = Workbench::with_installs(root.clone(), Vec::new(), false);
    let config: aelocalizer_translation::AiConfig = serde_json::from_value(json!({
        "provider": "deepseek",
        "base_url": "https://api.deepseek.com/v1",
        "model": "deepseek-chat",
        "budget_usd": 1.5,
        "batch_size": 10,
    }))
    .unwrap();
    let saved = app
        .handle(Command::SaveTranslationSettings {
            config,
            key: Some("sk-test-12345678".into()),
        })
        .unwrap();
    assert_eq!(saved["hasKey"], true);
    assert_eq!(saved["keySaved"], true);
    assert_eq!(saved["provider"], "deepseek");
    assert_eq!(saved["batch"], 10);
    assert!(saved["keyMasked"].as_str().unwrap().ends_with("5678"));
    assert!(!saved["keyMasked"].as_str().unwrap().contains("sk-test"));
    let settings = fs::read_to_string(root.join("settings.json")).unwrap();
    assert!(settings.contains("deepseek-chat"));
    assert!(!settings.contains("sk-test-12345678"));
    assert!(root.join("ai_key.dat").is_file());

    let mut reopened = Workbench::with_installs(root.clone(), Vec::new(), false);
    let loaded = reopened.handle(Command::TranslationSettings).unwrap();
    assert_eq!(loaded["hasKey"], true);
    assert_eq!(loaded["model"], "deepseek-chat");

    let cleared = reopened
        .handle(Command::SaveTranslationSettings {
            config: serde_json::from_value(json!({ "provider": "deepseek" })).unwrap(),
            key: Some(String::new()),
        })
        .unwrap();
    assert_eq!(cleared["hasKey"], false);
    assert_eq!(cleared["keySaved"], false);
    assert!(!root.join("ai_key.dat").exists());
}

#[test]
fn accepts_float_settings_through_json_command_protocol() {
    let folder = tempdir().unwrap();
    let root = folder.path().join("config");
    fs::create_dir_all(&root).unwrap();
    let mut app = Workbench::with_installs(root, Vec::new(), false);
    let response = aelocalizer_desktop::execute(
        &mut app,
        r#"{"command":"save-translation-settings","config":{"provider":"deepseek","base_url":"https://api.deepseek.com/v1","model":"deepseek-chat","budget_usd":0.75,"batch_size":20},"key":"sk-test-first-key-0001"}"#,
    );
    let report: serde_json::Value = serde_json::from_str(&response).unwrap();
    assert_eq!(report["ok"], true, "{response}");
    assert_eq!(report["data"]["budget"], 0.75);
    assert_eq!(report["data"]["batch"], 20);
    assert_eq!(report["data"]["hasKey"], true);
}
