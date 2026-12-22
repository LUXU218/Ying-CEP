use std::{
    env, fs,
    path::{Path, PathBuf},
    process::{Command, Stdio},
    thread,
    time::{Duration, Instant},
};

use aelocalizer_guard_runtime::{
    GuardRuntime, RuntimeError, RuntimePaths, RuntimePhase, deploy::DeployError, sys,
};
use tempfile::tempdir;

fn host_binary() -> Option<PathBuf> {
    let path = env::var_os("AELOC_GUARD_HOST_BIN")?;
    let path = PathBuf::from(path);
    path.is_file().then_some(path)
}

fn install(runtime: &GuardRuntime, binary: &Path) {
    let installed = runtime
        .store()
        .install_binary(binary, "test-1")
        .expect("install test host");
    assert!(!installed.already_installed);
    runtime
        .store()
        .activate("test-1")
        .expect("activate test host");
}

fn wait_for(mut predicate: impl FnMut() -> bool, timeout: Duration) {
    let deadline = Instant::now() + timeout;
    while !predicate() {
        assert!(Instant::now() < deadline, "condition timed out");
        thread::sleep(Duration::from_millis(30));
    }
}

fn kill(pid: u32) {
    let _ = Command::new("taskkill")
        .args(["/PID", &pid.to_string(), "/F"])
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status();
}

#[test]
fn actual_host_start_stop_restart_and_deployment_location() {
    let Some(binary) = host_binary() else {
        eprintln!("skip: set AELOC_GUARD_HOST_BIN to the built guard-host binary");
        return;
    };
    let folder = tempdir().unwrap();
    let data_root = folder.path().join("data");
    let paths = RuntimePaths::new(&data_root, None);
    paths.ensure().unwrap();
    let runtime = GuardRuntime::new(&data_root, None);
    install(&runtime, &binary);

    let start = runtime.start(Duration::from_secs(10)).unwrap();
    assert!(start.pid > 0);
    assert!(start.status.control_ready);
    assert!(!start.status.language_ready);
    assert_eq!(start.version, "test-1");
    assert!(
        runtime
            .store()
            .current()
            .unwrap()
            .unwrap()
            .binary_path()
            .starts_with(&data_root)
    );
    assert_eq!(runtime.snapshot().phase, RuntimePhase::Ready);

    let duplicate = runtime.start(Duration::from_secs(2)).unwrap_err();
    assert!(matches!(duplicate, RuntimeError::AlreadyRunning(_)));

    assert!(matches!(
        runtime.store().install_binary(&binary, "test-2"),
        Err(DeployError::Running)
    ));
    assert!(matches!(
        runtime.store().rollback(),
        Err(DeployError::Running)
    ));

    let stop = runtime.stop(Duration::from_secs(5)).unwrap();
    assert!(!stop.already_stopped);
    assert_eq!(runtime.snapshot().phase, RuntimePhase::Stopped);
    assert!(!paths.lock.exists());
    assert!(!paths.lock_id.exists());

    let restarted = runtime.start(Duration::from_secs(10)).unwrap();
    assert_ne!(restarted.pid, start.pid);
    runtime.stop(Duration::from_secs(5)).unwrap();
}

#[test]
fn crashed_host_is_reported_and_stale_state_is_cleaned() {
    let Some(binary) = host_binary() else {
        eprintln!("skip: set AELOC_GUARD_HOST_BIN to the built guard-host binary");
        return;
    };
    let folder = tempdir().unwrap();
    let data_root = folder.path().join("data");
    let runtime = GuardRuntime::new(&data_root, None);
    runtime.paths().ensure().unwrap();
    install(&runtime, &binary);
    let start = runtime.start(Duration::from_secs(10)).unwrap();
    kill(start.pid);
    wait_for(
        || {
            matches!(
                runtime.snapshot().phase,
                RuntimePhase::Crashed | RuntimePhase::Stopped
            )
        },
        Duration::from_secs(5),
    );
    let stopped = runtime.stop(Duration::from_secs(2)).unwrap();
    assert!(stopped.already_stopped);
    let snapshot = runtime.snapshot();
    assert_eq!(snapshot.phase, RuntimePhase::Stopped);
    assert!(!runtime.paths().lock.exists());
    assert!(!runtime.paths().status.exists());
}

#[test]
fn stop_timeout_does_not_spawn_a_second_process() {
    let folder = tempdir().unwrap();
    let data_root = folder.path().join("data");
    let runtime = GuardRuntime::new(&data_root, None);
    runtime.paths().ensure().unwrap();
    let mut fake = Command::new("cmd")
        .args(["/C", "ping", "-n", "10", "127.0.0.1"])
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .unwrap();
    let identity = sys::process_identity(fake.id()).unwrap().unwrap();
    fs::write(&runtime.paths().lock, identity.pid.to_string()).unwrap();
    fs::write(
        &runtime.paths().lock_id,
        serde_json::to_vec(&serde_json::json!({
            "protocol": "aeloc-managed-guard/1",
            "pid": identity.pid,
            "ctime": identity.ctime,
            "image": identity.image,
            "token": "fake-token",
        }))
        .unwrap(),
    )
    .unwrap();
    let error = runtime.stop(Duration::from_millis(200)).unwrap_err();
    assert!(matches!(error, RuntimeError::StopTimeout { .. }));
    assert!(sys::runtime_in_use(runtime.paths()));
    kill(fake.id());
    let _ = fake.wait();
}

#[test]
fn startup_timeout_blocks_a_second_host_until_the_process_is_gone() {
    let stub = env!("CARGO_BIN_EXE_host_stub");
    let folder = tempdir().unwrap();
    let data_root = folder.path().join("data");
    let runtime = GuardRuntime::new(&data_root, None);
    runtime.paths().ensure().unwrap();
    let installed = runtime
        .store()
        .install_binary(&PathBuf::from(stub), "stub-1")
        .unwrap();
    runtime
        .store()
        .activate(installed.deployment.version())
        .unwrap();
    let error = runtime.start(Duration::from_millis(300)).unwrap_err();
    let pid = match error {
        RuntimeError::StartTimeout { pid } => pid,
        other => panic!("expected start timeout, got {other:?}"),
    };
    assert!(sys::runtime_in_use(runtime.paths()));
    assert!(matches!(
        runtime.start(Duration::from_millis(100)),
        Err(RuntimeError::AlreadyRunning(_))
    ));
    kill(pid);
    wait_for(
        || !sys::start_lock_in_use(runtime.paths()),
        Duration::from_secs(3),
    );
    assert!(!runtime.paths().lock.exists());
}
