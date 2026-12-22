use std::fs;

use aelocalizer_desktop::{Workbench, execute};
use aelocalizer_guard_runtime::{RuntimePaths, RuntimeStore};
use serde_json::Value;
use tempfile::tempdir;

fn call(app: &mut Workbench, command: &str) -> Value {
    let response = execute(app, command);
    let report: Value = serde_json::from_str(&response).unwrap();
    assert_eq!(report["ok"], true, "{response}");
    report["data"].clone()
}

#[test]
fn the_portable_workbench_ignores_a_separately_deployed_guard() {
    let folder = tempdir().unwrap();
    let root = folder.path().join("config");
    fs::create_dir_all(&root).unwrap();
    let paths = RuntimePaths::new(&root, Some(root.join("engine_dict")));
    paths.ensure().unwrap();
    let source = folder.path().join("source");
    fs::create_dir_all(&source).unwrap();
    fs::write(source.join("aelocalizer-guard-host.exe"), b"test-only").unwrap();
    let store = RuntimeStore::new(paths);
    let installed = store.install_from_dir(&source, "test-1").unwrap();
    store.activate(installed.deployment.version()).unwrap();

    let mut app = Workbench::with_installs(root.clone(), Vec::new(), false);
    let state = call(&mut app, r#"{"command":"engine-state"}"#);
    assert_eq!(state["backend"], "rust-guard-control");
    assert_eq!(state["available"], false);
    assert_eq!(state["runtimePhase"], "stopped");
    assert_eq!(state["session"]["confirmed"], false);
    assert_eq!(state["session"]["languageRequested"], false);
}
