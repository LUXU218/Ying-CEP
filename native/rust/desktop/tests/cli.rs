use std::{
    fs,
    io::Write,
    process::{Command, Stdio},
};

use serde_json::Value;
use tempfile::tempdir;

fn exe() -> &'static str {
    env!("CARGO_BIN_EXE_AeLocalizerService")
}

#[test]
fn self_check_reports_version_and_data_root() {
    let folder = tempdir().unwrap();
    let output = Command::new(exe())
        .arg("--self-check")
        .env("AELOC_DATA_ROOT", folder.path())
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    let report: Value = serde_json::from_slice(&output.stdout).unwrap();
    assert_eq!(report["ok"], true);
    assert_eq!(
        report["version"],
        aelocalizer_platform::updater::APP_VERSION
    );
    assert_eq!(report["dataRoot"], folder.path().to_string_lossy().as_ref());
}

#[test]
fn command_mode_round_trips_dictionary_words() {
    let folder = tempdir().unwrap();
    let run = |line: &str| -> Value {
        let output = Command::new(exe())
            .arg("--command")
            .arg(line)
            .env("AELOC_DATA_ROOT", folder.path())
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stdout)
        );
        serde_json::from_slice(&output.stdout).unwrap()
    };
    let saved = run(r#"{"command":"save-word","key":"S_Glow","zh":"S_辉光"}"#);
    assert_eq!(saved["data"]["count"], 1);
    let found = run(r#"{"command":"dictionary","query":"辉光"}"#);
    assert_eq!(found["data"]["rows"].as_array().unwrap().len(), 1);
}

#[test]
fn command_mode_reports_errors_without_panicking() {
    let folder = tempdir().unwrap();
    let output = Command::new(exe())
        .arg("--command")
        .arg(r#"{"command":"scan","version":"../custom"}"#)
        .env("AELOC_DATA_ROOT", folder.path())
        .output()
        .unwrap();
    assert!(!output.status.success());
    let report: Value = serde_json::from_slice(&output.stdout).unwrap();
    assert_eq!(report["ok"], false);
    assert!(report["error"].as_str().unwrap().contains("After Effects"));
}

#[test]
fn serve_mode_handles_multiple_lines() {
    let folder = tempdir().unwrap();
    let mut child = Command::new(exe())
        .arg("--serve")
        .env("AELOC_DATA_ROOT", folder.path())
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    let mut stdin = child.stdin.take().unwrap();
    stdin
        .write_all(
            b"{\"command\":\"state\"}\n{\"command\":\"save-word\",\"key\":\"S_Glow\",\"zh\":\"S_\xe8\xbe\x89\xe5\x85\x89\"}\nexit\n",
        )
        .unwrap();
    drop(stdin);
    let output = child.wait_with_output().unwrap();
    assert!(output.status.success());
    let lines: Vec<Value> = String::from_utf8(output.stdout)
        .unwrap()
        .lines()
        .map(|line| serde_json::from_str(line).unwrap())
        .collect();
    assert_eq!(lines.len(), 2);
    assert_eq!(lines[0]["ok"], true);
    assert_eq!(lines[1]["data"]["count"], 1);
}

#[test]
fn serve_recovers_after_bad_utf8_and_finishes_on_eof() {
    let folder = tempdir().unwrap();
    let mut child = Command::new(exe())
        .arg("--serve")
        .env("AELOC_DATA_ROOT", folder.path())
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    child
        .stdin
        .take()
        .unwrap()
        .write_all(b"\xff\n{\"command\":\"state\"}")
        .unwrap();
    let output = child.wait_with_output().unwrap();
    assert!(output.status.success());
    let replies: Vec<Value> = String::from_utf8(output.stdout)
        .unwrap()
        .lines()
        .map(|line| serde_json::from_str(line).unwrap())
        .collect();
    assert_eq!(replies.len(), 2);
    assert_eq!(replies[0]["ok"], false);
    assert_eq!(replies[1]["ok"], true);
}

#[test]
fn a_workbench_service_imports_the_legacy_portable_profile() {
    let folder = tempdir().unwrap();
    let package = folder.path().join("package");
    fs::create_dir_all(package.join("resources")).unwrap();
    fs::write(package.join("resources/rust-portable"), b"").unwrap();
    let service = package.join("AeLocalizerService.exe");
    let workbench = package.join("AeLocalizer.exe");
    fs::copy(exe(), &service).unwrap();
    fs::copy(exe(), &workbench).unwrap();

    let local = folder.path().join("local");
    let legacy = local.join("AeLocalizer");
    fs::create_dir_all(&legacy).unwrap();
    let contents = br#"{"auto_scan":false}"#;
    fs::write(legacy.join("settings.json"), contents).unwrap();

    let mut mock_ui = Command::new(workbench)
        .arg("--serve")
        .env("AELOC_DATA_ROOT", folder.path().join("mock-ui"))
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .spawn()
        .unwrap();
    let pid = mock_ui.id().to_string();
    let output = Command::new(service)
        .args(["--serve", "--ui-pid", &pid])
        .env("LOCALAPPDATA", &local)
        .env_remove("AELOC_DATA_ROOT")
        .stdin(Stdio::null())
        .output()
        .unwrap();
    drop(mock_ui.stdin.take());
    assert!(mock_ui.wait().unwrap().success());
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    assert_eq!(fs::read(legacy.join("settings.json")).unwrap(), contents);
    assert_eq!(
        fs::read(local.join("AeLocalizer-Rust/settings.json")).unwrap(),
        contents,
    );
}
