use std::{
    env, fs,
    path::PathBuf,
    process::{Child, Command, Stdio},
    thread,
    time::{Duration, Instant},
};

use aelocalizer_guard_runtime::{GuardRuntime, RuntimePaths, RuntimePhase, sys};
use serde_json::json;
use tempfile::{TempDir, tempdir};

const AGENT: &str = r#"
rpc.exports = {
  ready: function () { return true; },
  mode: function (on, wire) { globalThis.__mode = on; return true; },
  setmap: function (map) { send({ k: 'map', size: Object.keys(map || {}).length }); return true; },
  stats: function () { return { pending: false, active: 0, seen_rev: 0 }; },
  observe: function () { return { seen: {}, applied: {}, miss: {}, enum_seen: {} }; }
};
send({ k: 'ready', fixture: 'p24e-package' });
"#;

struct Target {
    child: Child,
    _folder: TempDir,
}

impl Target {
    fn new(seconds: u32) -> Self {
        // The production probe requires an image named afterfx.exe. A renamed
        // ping process gives the formal package a real, disposable Frida target
        // without claiming it is After Effects.
        let folder = tempdir().unwrap();
        let image = folder.path().join("afterfx.exe");
        let system_ping =
            PathBuf::from(env::var("SystemRoot").unwrap_or_else(|_| "C:\\Windows".to_owned()))
                .join("System32/ping.exe");
        fs::copy(system_ping, &image).unwrap();
        let child = Command::new(&image)
            .args(["-n", &seconds.to_string(), "127.0.0.1"])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .expect("start afterfx-named test target");
        thread::sleep(Duration::from_millis(300));
        Self {
            child,
            _folder: folder,
        }
    }

    fn identity(&self) -> sys::HostIdentity {
        sys::process_identity(self.child.id())
            .unwrap()
            .expect("identity")
    }
}

impl Drop for Target {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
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
fn formal_package_runs_a_real_frida_language_session() {
    let Some((package, version)) = package() else {
        eprintln!("skip: set AELOC_GUARD_PACKAGE_DIR to a build_guard_host.ps1 output");
        return;
    };
    let folder = tempdir().unwrap();
    let data_root = folder.path().join("data");
    let engine_dict = data_root.join("engine_dict");
    fs::create_dir_all(&engine_dict).unwrap();
    fs::write(
        engine_dict.join("extra_overrides.json"),
        br#"{"Example":"\u793a\u4f8b"}"#,
    )
    .unwrap();
    let paths = RuntimePaths::new(&data_root, Some(engine_dict));
    paths.ensure().unwrap();
    let agent_dir = paths.rust_dir.join("language");
    fs::create_dir_all(&agent_dir).unwrap();
    fs::write(agent_dir.join("agent.js"), AGENT).unwrap();

    let runtime = GuardRuntime::new(&data_root, None);
    runtime
        .store()
        .install_from_dir(&package, &version)
        .expect("install formal package");
    runtime.store().activate(&version).unwrap();

    let target = Target::new(60);
    let identity = target.identity();
    let started = runtime.start(Duration::from_secs(10)).unwrap();
    assert!(started.status.control_ready);
    assert_eq!(runtime.snapshot().phase, RuntimePhase::Ready);

    write_request(&runtime, 1, &identity, "on");
    let status = wait_for_status(&paths, Duration::from_secs(20), |status| {
        status.language_ready
    });
    assert_eq!(status.mode, "on");
    assert_eq!(status.phase, "language-applied");

    write_request(&runtime, 2, &identity, "off");
    let status = wait_for_status(&paths, Duration::from_secs(10), |status| {
        status.mode == "off" && status.raw["applied_gen"] == 2
    });
    assert_eq!(status.phase, "language-applied");

    let stopped = runtime.stop(Duration::from_secs(10)).unwrap();
    assert!(!stopped.already_stopped);
    assert_eq!(runtime.snapshot().phase, RuntimePhase::Stopped);
    assert!(!paths.lock.exists());
}

fn write_request(runtime: &GuardRuntime, generation: u64, host: &sys::HostIdentity, mode: &str) {
    let request = json!({
        "protocol": "aeloc-managed-guard/1",
        "gen": generation,
        "request_id": format!("p24e-package-{mode}"),
        "host": host,
        "mode": mode,
    });
    fs::write(
        &runtime.paths().request,
        serde_json::to_vec(&request).unwrap(),
    )
    .unwrap();
}
