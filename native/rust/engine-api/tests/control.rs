use std::fs;

use aelocalizer_engine_api::{
    EngineBackend, EngineMode, EngineStatus, GuardBackend, HostIdentity, PROTOCOL, RustGuardBackend,
};
use serde_json::{Value, json};

#[test]
fn snapshot_and_file_decode_identically_with_extensions() {
    let root = tempfile::tempdir().unwrap();
    let guard = GuardBackend::new(root.path());
    fs::create_dir_all(guard.control_dir()).unwrap();
    let value = json!({
        "protocol": PROTOCOL, "gen": 7, "title_ready": true, "updated": 12.25,
        "runtime_pid": 0, "runtime_ctime": 0, "host": null, "error": "",
        "diag": {"nested": 1.5}, "unknown": [false, null],
    });
    fs::write(guard.status_path(), value.to_string()).unwrap();
    let from_file = guard.status().unwrap().unwrap();
    assert_eq!(from_file, EngineStatus::from_guard_value(value).unwrap());
    assert_eq!(from_file.generation, 7);
    assert_eq!(from_file.extra["diag"]["nested"], 1.5);
    assert!(from_file.error.is_none());
    assert!(from_file.runtime_pid.is_none());
}

#[test]
fn channel_requests_keep_host_and_switch_off_only_when_both_channels_are_off() {
    let root = tempfile::tempdir().unwrap();
    let backend = RustGuardBackend::new(root.path());
    let host = HostIdentity { pid: 42, ctime: 638000000000000001, image: "AfterFX.exe".into() };
    for (language, title) in [(true, false), (false, true), (true, true), (false, false)] {
        let request = backend.request_channels(17, &host, language, title).unwrap();
        assert_eq!(request.mode, if language || title { EngineMode::On } else { EngineMode::Off });
        let bytes = fs::read(GuardBackend::new(root.path()).request_path()).unwrap();
        let mut expected = serde_json::to_value(&request).unwrap();
        expected["channels"] = json!({ "language": language, "title": title });
        assert_eq!(serde_json::from_slice::<Value>(&bytes).unwrap(), expected);
    }
}
