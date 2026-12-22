use std::{env, fs, path::PathBuf, time::Duration};

use aelocalizer_guard_runtime::{GuardRuntime, RuntimePaths, RuntimePhase, deploy};
use tempfile::tempdir;

fn package_dir() -> Option<PathBuf> {
    let path = env::var_os("AELOC_GUARD_PACKAGE_DIR")?;
    let path = PathBuf::from(path);
    path.join("version.json").is_file().then_some(path)
}

#[test]
fn packaged_runtime_installs_and_runs_without_the_source_directory() {
    let Some(package) = package_dir() else {
        eprintln!("skip: set AELOC_GUARD_PACKAGE_DIR to a build_guard_host.ps1 output");
        return;
    };
    let info: serde_json::Value =
        serde_json::from_slice(&fs::read(package.join("version.json")).unwrap()).unwrap();
    let version = info["version"].as_str().unwrap();
    let declared = info["sha256"].as_str().unwrap();
    assert_eq!(
        deploy::sha256_file(&package.join(deploy::HOST_BINARY)).unwrap(),
        declared,
        "package version.json SHA-256 must match the shipped binary"
    );

    let folder = tempdir().unwrap();
    let distribution = folder.path().join("distribution");
    fs::create_dir_all(&distribution).unwrap();
    for entry in fs::read_dir(&package).unwrap() {
        let entry = entry.unwrap();
        fs::copy(entry.path(), distribution.join(entry.file_name())).unwrap();
    }

    let data_root = folder.path().join("data");
    let paths = RuntimePaths::new(&data_root, None);
    paths.ensure().unwrap();
    let runtime = GuardRuntime::new(&data_root, None);
    let installed = runtime
        .store()
        .install_from_dir(&distribution, version)
        .unwrap();
    assert!(!installed.already_installed);
    runtime.store().activate(version).unwrap();

    let deployment = runtime.store().current().unwrap().unwrap();
    assert!(deployment.binary_path().starts_with(&data_root));
    assert!(deployment.manifest().files.contains_key("version.json"));
    assert!(deployment.manifest().files.contains_key("LICENSE"));

    // The deployed runtime must not reach back into the package it came from.
    fs::remove_dir_all(&distribution).unwrap();
    let start = runtime.start(Duration::from_secs(10)).unwrap();
    assert!(start.status.control_ready);
    assert_eq!(start.version, version);
    assert_eq!(runtime.snapshot().phase, RuntimePhase::Ready);
    let stop = runtime.stop(Duration::from_secs(5)).unwrap();
    assert!(!stop.already_stopped);
    assert_eq!(runtime.snapshot().phase, RuntimePhase::Stopped);
    assert!(!paths.lock.exists());
    assert!(!paths.lock_id.exists());
}
