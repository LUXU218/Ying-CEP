use std::fs;

use aelocalizer_core::inventory::AeInstall;
use aelocalizer_desktop::{Workbench, execute};
use serde_json::Value;
use tempfile::tempdir;

fn fake_install(folder: &std::path::Path) -> (AeInstall, std::path::PathBuf) {
    let install = folder.join("Adobe After Effects 2024");
    let plugins = install.join("Support Files/Plug-ins/Sapphire");
    fs::create_dir_all(&plugins).unwrap();
    fs::write(
        plugins.join("S_Shake.aex"),
        b"MIB8eman\0\0\0\0\x07\0\0\0\x07S_Shake",
    )
    .unwrap();
    (
        AeInstall {
            version: "2024".into(),
            root: install,
        },
        plugins,
    )
}

fn call(app: &mut Workbench, command: &str) -> Value {
    let response = execute(app, command);
    let report: Value = serde_json::from_str(&response).unwrap();
    assert_eq!(report["ok"], true, "{response}");
    report["data"].clone()
}

#[test]
fn engine_state_ignores_an_unowned_status_without_starting_engine() {
    let folder = tempdir().unwrap();
    let root = folder.path().join("config");
    let control = root.join("guard_runtime/control");
    fs::create_dir_all(&control).unwrap();
    fs::write(
        control.join("status.json"),
        serde_json::to_vec(&serde_json::json!({
            "protocol": "aeloc-managed-guard/1",
            "control_ready": true,
            "language_ready": true,
            "ready": true,
            "phase": "control",
            "mode": "on",
            "state": "running",
            "runtime_pid": 99,
            "runtime_ctime": 123,
            "host": {"pid": 42, "ctime": 7, "image": "AfterFX.exe"},
            "gen": 3,
            "ack_gen": 3,
            "applied_gen": 3,
            "request_id": "req-1",
            "pending": false,
            "error": "",
            "session_lost": false,
        }))
        .unwrap(),
    )
    .unwrap();
    let mut app = Workbench::with_installs(root.clone(), Vec::new(), false);

    let data = call(&mut app, r#"{"command":"engine-state"}"#);
    assert_eq!(data["backend"], "rust-guard-control");
    assert_eq!(data["session"]["running"], false);
    assert_eq!(data["session"]["confirmed"], false);
    assert!(!control.join("request.json").exists());
}

#[test]
fn engine_state_preflight_and_channel_intent() {
    let folder = tempdir().unwrap();
    let (install, _) = fake_install(folder.path());
    let root = folder.path().join("config");
    fs::create_dir_all(&root).unwrap();
    let mut app = Workbench::with_installs(root.clone(), vec![install.clone()], false);

    let unsaved = call(&mut app, r#"{"command":"preflight"}"#);
    assert_eq!(unsaved["items"][0]["label"], "尚未扫描");

    call(&mut app, r#"{"command":"scan","version":"2024"}"#);
    let selected = call(&mut app, r#"{"command":"engine-enable-selection"}"#);
    assert_eq!(selected["session"]["running"], false);
    assert!(
        selected["session"]["summary"]
            .as_str()
            .unwrap()
            .contains("缺少 Rust 引擎")
    );
    assert_eq!(selected["session"]["effectRequested"], true);
    assert_eq!(selected["session"]["languageRequested"], true);

    let preflight = call(&mut app, r#"{"command":"preflight"}"#);
    let items = preflight["items"].as_array().unwrap();
    assert_eq!(items.len(), 3);
    assert_eq!(items[0]["label"], "已勾选插件");
    assert_eq!(items[0]["ok"], true);
    assert_eq!(items[1]["label"], "词典条目");
    assert_eq!(items[1]["ok"], true);
    assert_eq!(items[2]["label"], "汉化引擎");
    assert_eq!(items[2]["warn"], true);

    let toggled = call(
        &mut app,
        r#"{"command":"set-channel-auto","kind":"effect","on":false}"#,
    );
    assert_eq!(toggled["session"]["effectRequested"], false);
    assert_eq!(toggled["session"]["languageRequested"], true);

    let mut reopened = Workbench::with_installs(root, vec![install], false);
    call(&mut reopened, r#"{"command":"scan","version":"2024"}"#);
    let reloaded = call(&mut reopened, r#"{"command":"engine-state"}"#);
    assert_eq!(reloaded["session"]["effectRequested"], false);
    assert_eq!(reloaded["session"]["languageRequested"], true);
}

#[test]
fn engine_commands_report_unsupported_features() {
    let folder = tempdir().unwrap();
    let (install, _) = fake_install(folder.path());
    let root = folder.path().join("config");
    fs::create_dir_all(&root).unwrap();
    let mut app = Workbench::with_installs(root, vec![install], false);
    call(&mut app, r#"{"command":"scan","version":"2024"}"#);

    let start = execute(&mut app, r#"{"command":"engine-start"}"#);
    let result: Value = serde_json::from_str(&start).unwrap();
    assert_eq!(result["ok"], false);
    assert!(
        result["error"]
            .as_str()
            .unwrap()
            .contains("缺少便携包的 Rust 引擎")
    );
    for command in [
        r#"{"command":"engine-stop"}"#,
        r#"{"command":"engine-dismiss-dialogs"}"#,
    ] {
        let data = call(&mut app, command);
        let message = data["message"].as_str().unwrap();
        assert!(!message.is_empty(), "{command}");
    }

    let compat = call(&mut app, r#"{"command":"compat-issues"}"#);
    assert!(compat["items"].as_array().unwrap().is_empty());

    let launch = execute(&mut app, r#"{"command":"engine-launch"}"#);
    let report: Value = serde_json::from_str(&launch).unwrap();
    assert_eq!(report["ok"], false, "{launch}");
    assert!(report["error"].as_str().unwrap().contains("AfterFX.exe"));
}

#[test]
fn workbench_retrusts_selected_install_and_restores_fixer_from_backup() {
    let folder = tempdir().unwrap();
    let (install, _) = fake_install(folder.path());
    let support = install.root.join("Support Files");
    let fixer = support.join("Plug-ins/00_UTF8_Fixer.aex");
    fs::write(support.join("AfterFX.exe"), b"exe").unwrap();
    fs::write(support.join("FLT.dll"), b"flt").unwrap();
    fs::write(&fixer, b"fixer").unwrap();
    let root = folder.path().join("config");
    let mut app = Workbench::with_installs(root.clone(), vec![install], false);

    call(&mut app, r#"{"command":"engine-retrust"}"#);
    let baseline: Value =
        serde_json::from_slice(&fs::read(root.join("module_baseline.json")).unwrap()).unwrap();
    assert_eq!(
        baseline["2024"]["FLT.dll"]["sha256"]
            .as_str()
            .unwrap()
            .len(),
        64
    );
    assert_eq!(
        call(&mut app, r#"{"command":"engine-state"}"#)["fixerInstalled"],
        true
    );
    call(&mut app, r#"{"command":"engine-fixer-remove"}"#);
    assert_eq!(
        call(&mut app, r#"{"command":"engine-state"}"#)["fixerInstalled"],
        false
    );
    call(&mut app, r#"{"command":"engine-fixer-install"}"#);
    assert_eq!(fs::read(fixer).unwrap(), b"fixer");
}

#[test]
fn rescue_requires_a_current_verified_ae_target() {
    let folder = tempdir().unwrap();
    let (install, _) = fake_install(folder.path());
    let mut app = Workbench::with_installs(folder.path().join("config"), vec![install], false);
    call(&mut app, r#"{"command":"scan","version":"2024"}"#);

    let dialogs = call(&mut app, r#"{"command":"engine-dismiss-dialogs"}"#);
    assert_eq!(dialogs["processed"], 0);
    let target = call(&mut app, r#"{"command":"engine-rescue-target"}"#);
    assert!(target["targetToken"].is_null());
    let response: Value = serde_json::from_str(&execute(
        &mut app,
        r#"{"command":"engine-stop-all","targetToken":"stale-confirmation"}"#,
    ))
    .unwrap();
    assert_eq!(response["ok"], false);
    assert!(response["error"].as_str().unwrap().contains("AE"));
}

#[test]
fn failed_selection_write_restores_group_and_channels() {
    let folder = tempdir().unwrap();
    let (install, _) = fake_install(folder.path());
    let root = folder.path().join("profile");
    let mut app = Workbench::with_installs(root.clone(), vec![install], false);
    let before = call(&mut app, r#"{"command":"scan","version":"2024"}"#);
    let id = before["groups"][0]["id"].as_str().unwrap();
    fs::create_dir_all(root.join("selection-2024.json")).unwrap();
    for command in [
        serde_json::json!({"command": "toggle-plugin", "id": id}),
        serde_json::json!({"command": "set-plugin-channels", "id": id, "effect": true, "language": false}),
    ] {
        let reply: Value = serde_json::from_str(&execute(&mut app, &command.to_string())).unwrap();
        assert_eq!(reply["ok"], false, "{reply}");
        assert_eq!(call(&mut app, r#"{"command":"state"}"#), before);
    }
}
