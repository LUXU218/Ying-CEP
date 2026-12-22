use std::{
    env, fs,
    path::PathBuf,
    thread,
    time::{Duration, Instant},
};

use aelocalizer_guard_runtime::{GuardRuntime, RuntimePaths, RuntimePhase, sys};
use serde_json::json;
use tempfile::tempdir;

fn live_ae_pid() -> Option<u32> {
    env::var("AELOC_AE_PID")
        .ok()
        .and_then(|value| value.parse::<u32>().ok())
}

fn package() -> Option<(PathBuf, String)> {
    let path = PathBuf::from(env::var_os("AELOC_GUARD_PACKAGE_DIR")?);
    let info: serde_json::Value =
        serde_json::from_slice(&fs::read(path.join("version.json")).ok()?).ok()?;
    Some((path, info["version"].as_str()?.to_owned()))
}

fn wait_for_status(
    paths: &RuntimePaths,
    timeout: Duration,
    predicate: impl Fn(&sys::StatusSnapshot) -> bool,
) -> sys::StatusSnapshot {
    let deadline = Instant::now() + timeout;
    loop {
        if let Some(status) = sys::read_status(paths) {
            if predicate(&status) {
                return status;
            }
            assert!(Instant::now() < deadline, "status timed out: {status:?}");
        } else {
            assert!(Instant::now() < deadline, "status missing");
        }
        thread::sleep(Duration::from_millis(50));
    }
}

#[test]
fn packaged_guard_attaches_read_only_to_live_ae() {
    let Some(pid) = live_ae_pid() else {
        eprintln!("skip: set AELOC_AE_PID to the running AfterFX.exe process");
        return;
    };
    let Some((package, version)) = package() else {
        eprintln!("skip: set AELOC_GUARD_PACKAGE_DIR to a build_guard_host.ps1 output");
        return;
    };
    let identity = sys::process_identity(pid)
        .expect("query AE identity")
        .expect("AE process must be alive");
    assert!(
        identity.image.to_ascii_lowercase().ends_with("afterfx.exe"),
        "target is not AfterFX.exe: {}",
        identity.image
    );

    let folder = tempdir().unwrap();
    let data_root = folder.path().join("data");
    let engine_dict = data_root.join("engine_dict");
    fs::create_dir_all(&engine_dict).unwrap();
    let paths = RuntimePaths::new(&data_root, Some(engine_dict));
    paths.ensure().unwrap();

    let runtime = GuardRuntime::new(&data_root, None);
    runtime
        .store()
        .install_from_dir(&package, &version)
        .expect("install formal package");
    runtime.store().activate(&version).unwrap();
    let started = runtime.start(Duration::from_secs(10)).unwrap();
    assert!(started.status.control_ready);
    assert_eq!(runtime.snapshot().phase, RuntimePhase::Ready);

    write_request(&runtime, 1, &identity, "off");
    let status = wait_for_status(&paths, Duration::from_secs(40), |status| {
        status.language_ready && status.mode == "off" && status.raw["applied_gen"] == 1
    });
    println!("{}", serde_json::to_string_pretty(&status.raw).unwrap());
    assert_eq!(status.phase, "language-applied");

    let stopped = runtime.stop(Duration::from_secs(10)).unwrap();
    assert!(!stopped.already_stopped);
    assert_eq!(runtime.snapshot().phase, RuntimePhase::Stopped);
    assert!(!paths.lock.exists());
    assert!(
        sys::process_identity(pid)
            .expect("query AE after stop")
            .is_some(),
        "AE exited during the packaged read-only session"
    );
    println!(
        "packaged guard released; target pid={pid} image={}",
        identity.image
    );
}

fn write_request(runtime: &GuardRuntime, generation: u64, host: &sys::HostIdentity, mode: &str) {
    let request = json!({
        "protocol": "aeloc-managed-guard/1",
        "gen": generation,
        "request_id": format!("p24e21-live-{mode}"),
        "host": host,
        "mode": mode,
    });
    fs::write(
        &runtime.paths().request,
        serde_json::to_vec(&request).unwrap(),
    )
    .unwrap();
}
