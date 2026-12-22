use std::{
    fs,
    process::{Child, Command, Stdio},
    sync::Arc,
    thread,
    time::{Duration, Instant},
};

use aelocalizer_guard_core::{
    HostIdentity, HostProbe, HostStatus,
    identity::{process_identity, same_identity},
};
use aelocalizer_guard_host::{
    FridaGuardLanguage, GuardHost, HostConfig, LanguagePort, io::read_json,
};
use serde_json::{Value, json};
use tempfile::tempdir;

struct RealProbe;

impl HostProbe for RealProbe {
    fn validate(&self, value: &Value) -> Option<HostIdentity> {
        let object = value.as_object()?;
        let pid = u32::try_from(object.get("pid")?.as_u64()?).ok()?;
        let actual = process_identity(pid).ok()??;
        if object.get("ctime").and_then(Value::as_u64) != Some(actual.ctime) {
            return None;
        }
        let image = object.get("image")?.as_str()?;
        if !image.eq_ignore_ascii_case(&actual.image) {
            return None;
        }
        Some(actual)
    }

    fn status(&self, host: &HostIdentity) -> HostStatus {
        match process_identity(host.pid) {
            Err(_) => HostStatus::Dead,
            Ok(None) => HostStatus::Unknown,
            Ok(Some(actual)) if same_identity(&actual, host) => HostStatus::Alive,
            Ok(Some(_)) => HostStatus::Dead,
        }
    }
}

struct Target(Child);

impl Target {
    fn new(seconds: u32) -> Self {
        let child = Command::new("ping")
            .args(["-n", &seconds.to_string(), "127.0.0.1"])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .expect("start ping target");
        thread::sleep(Duration::from_millis(300));
        Self(child)
    }

    fn identity(&self) -> HostIdentity {
        process_identity(self.0.id())
            .unwrap()
            .expect("target identity")
    }

    fn kill(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

impl Drop for Target {
    fn drop(&mut self) {
        self.kill();
    }
}

fn write_guard_inputs(root: &std::path::Path, agent: Option<&std::path::Path>) -> HostConfig {
    let engine_dict = root.join("engine_dict");
    fs::create_dir_all(&engine_dict).unwrap();
    fs::write(
        engine_dict.join("extra_overrides.json"),
        br#"{"Example":"\u793a\u4f8b"}"#,
    )
    .unwrap();
    let mut config = HostConfig::new(root, Some(engine_dict));
    config.language_agent = agent.map(|path| path.to_path_buf());
    config
}

fn request(
    paths: &aelocalizer_guard_host::ControlPaths,
    host: &HostIdentity,
    generation: u64,
    mode: &str,
) {
    aelocalizer_guard_host::io::write_json(
        &paths.request,
        &json!({
            "protocol": "aeloc-managed-guard/1",
            "gen": generation,
            "request_id": format!("p24e-{mode}"),
            "host": host,
            "mode": mode,
        }),
    )
    .unwrap();
}

fn wait_status(
    paths: &aelocalizer_guard_host::ControlPaths,
    timeout: Duration,
    predicate: impl Fn(&Value) -> bool,
) -> Value {
    let deadline = Instant::now() + timeout;
    loop {
        if let Some(status) = read_json(&paths.status).unwrap() {
            if predicate(&status) {
                return status;
            }
            if Instant::now() >= deadline {
                panic!("status condition timed out; last={status}");
            }
        } else if Instant::now() >= deadline {
            panic!("status file missing");
        }
        assert!(Instant::now() < deadline, "status condition timed out");
        thread::sleep(Duration::from_millis(50));
    }
}

#[test]
fn popup_rpc_reads_the_same_record_in_batch_and_on_restore() {
    use aelocalizer_popup_session::{POPUP_AGENT_EXTENSION, rpc_slot};

    let folder = tempdir().unwrap();
    let agent = folder.path().join("popup-fixture.js");
    // Keep both allocations alive for the lifetime of this disposable script.
    let fixture = r#"
        const owner = Memory.alloc(128);
        const text = Memory.alloc(8);
        owner.writePointer(owner);
        owner.add(8).writeByteArray(new Uint8Array(16).buffer);
        owner.add(32).writePointer(owner);
        owner.add(0x70).writePointer(text);
        text.writeUtf8String('One|Two');
        rpc.exports.fixtureRecord = () => [
            String(owner), '0'.repeat(32), String(owner), String(text), '0x70', String(owner), 8
        ];
        rpc.exports.fixtureArgs = (...values) => values;
    "#;
    fs::write(
        &agent,
        [
            include_str!("fixtures/language-agent.js"),
            POPUP_AGENT_EXTENSION,
            fixture,
        ]
        .join("\n"),
    )
    .unwrap();
    let config = write_guard_inputs(folder.path(), Some(&agent));
    let target = Target::new(60);
    let slot = rpc_slot();
    let mut language = FridaGuardLanguage::production_with_slot(&config, slot.clone());
    let on = language.apply("on", &target.identity(), 1, &Default::default());
    assert!(on.ready, "{}", on.error);
    let rpc = slot.lock().unwrap().clone().unwrap();
    let call = |method, args: &[Value]| rpc.call(method, args, Duration::from_secs(5)).unwrap();
    let record = call("fixtureRecord", &[]);
    let args = record.as_array().unwrap();
    let batch = call("aelocPopupReadMany", &[json!([record])]);
    assert_eq!(
        batch["results"][0]["bytes"],
        hex::encode(b"One|Two\0"),
        "{batch}"
    );
    let mut write = args.clone();
    write.extend([json!(hex::encode(b"One|Two")), json!(hex::encode(b"A|B"))]);
    let written = call("aelocPopupWrite", &write);
    assert_eq!(written["ok"], true, "{written}");
    let single = call("aelocPopupRead", args);
    assert_eq!(
        single["bytes"],
        hex::encode(b"A|B\0Two\0"),
        "{single}, RPC args = {}",
        call("fixtureArgs", args)
    );
    write.swap(7, 8);
    let restored = call("aelocPopupWrite", &write);
    assert_eq!(restored["ok"], true, "{restored}");
    assert_eq!(call("aelocPopupRead", args), batch["results"][0]);

    let mut extra = args.clone();
    extra.push(json!(123));
    for malformed in [&args[..6], &extra[..]] {
        assert_eq!(call("aelocPopupRead", malformed)["ok"], false);
        assert_eq!(
            call("aelocPopupReadMany", &[json!([malformed])])["ok"],
            false
        );
    }
    extra[7] = Value::Null;
    assert_eq!(call("aelocPopupReadMany", &[json!([extra])])["ok"], false);
    write.swap(7, 8);
    write.push(json!(123));
    assert_eq!(call("aelocPopupWrite", &write)["ok"], false);
    write.pop();
    write[1] = json!("1".repeat(32));
    let rejected = call("aelocPopupWrite", &write);
    assert!(rejected["error"].as_str().unwrap().contains("guid-changed"));
    assert_eq!(call("aelocPopupRead", args), batch["results"][0]);
    assert!(language.close());
}

#[test]
fn refresh_keeps_one_shared_rpc_until_the_language_session_closes() {
    use std::os::windows::process::CommandExt;

    let folder = tempdir().unwrap();
    let agent =
        std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/language-agent.js");
    let config = write_guard_inputs(folder.path(), Some(&agent));
    let powershell = std::path::PathBuf::from(std::env::var_os("WINDIR").unwrap())
        .join("System32/WindowsPowerShell/v1.0/powershell.exe");
    let target = Target(
        Command::new(powershell)
            .args([
                "-NoProfile",
                "-NonInteractive",
                "-Command",
                "Start-Sleep -Seconds 60",
            ])
            .creation_flags(0x0800_0000)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .unwrap(),
    );
    let slot = aelocalizer_popup_session::rpc_slot();
    let mut language = FridaGuardLanguage::production_with_slot(&config, Arc::clone(&slot));
    let host = target.identity();
    let mapping = aelocalizer_guard_core::mapping::Mapping::new();
    let started = language.apply("on", &host, 1, &mapping);
    assert!(started.ready, "{}", started.error);
    let initial = slot.lock().unwrap().clone().unwrap();
    assert!(language.refresh("on", 1, &mapping).ready);
    let refreshed = slot.lock().unwrap().clone().unwrap();
    assert!(language.close());
    assert!(slot.lock().unwrap().is_none());
    let reopened = language.apply("off", &host, 2, &mapping);
    assert!(reopened.ready, "{}", reopened.error);
    let replacement = slot.lock().unwrap().clone().unwrap();
    assert!(language.close());
    assert!(Arc::ptr_eq(&initial, &refreshed));
    assert!(!Arc::ptr_eq(&initial, &replacement));
}

#[test]
fn guard_control_reports_language_ready_only_with_a_real_agent_session() {
    let folder = tempdir().unwrap();
    let root = folder.path().join("data");
    let agent =
        std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/language-agent.js");
    let config = write_guard_inputs(&root, Some(&agent));
    let paths = config.paths.clone();
    let host = Target::new(60);
    let identity = host.identity();
    let language = FridaGuardLanguage::production(&config);
    let guarded = GuardHost::new(config, Arc::new(RealProbe), Box::new(language)).unwrap();
    let handle = thread::spawn(move || guarded.run());
    wait_status(&paths, Duration::from_secs(3), |status| {
        status["control_ready"] == true
    });

    request(&paths, &identity, 1, "on");
    let status = wait_status(&paths, Duration::from_secs(20), |status| {
        status["language_ready"] == true
    });
    assert_eq!(status["mode"], "on");
    assert_eq!(status["draw_stats"]["agent"], "language-agent");
    assert_eq!(status["map_error"], "");
    assert_eq!(status["phase"], "language-applied");

    request(&paths, &identity, 2, "off");
    let status = wait_status(&paths, Duration::from_secs(10), |status| {
        status["mode"] == "off" && status["applied_gen"] == 2
    });
    assert_eq!(status["phase"], "language-applied");

    fs::write(&paths.stop_flag, b"1").unwrap();
    let exit = handle.join().unwrap();
    assert_eq!(exit.code, 0, "{}", exit.message);
    assert_eq!(
        read_json(&paths.status).unwrap().unwrap()["state"],
        "stopped"
    );
    assert!(!paths.lock.exists());
}

#[test]
fn guard_without_agent_keeps_language_unavailable() {
    let folder = tempdir().unwrap();
    let root = folder.path().join("data");
    let config = write_guard_inputs(&root, None);
    let paths = config.paths.clone();
    let host = Target::new(60);
    let identity = host.identity();
    let language = FridaGuardLanguage::production(&config);
    let guarded = GuardHost::new(config, Arc::new(RealProbe), Box::new(language)).unwrap();
    let handle = thread::spawn(move || guarded.run());
    wait_status(&paths, Duration::from_secs(3), |status| {
        status["control_ready"] == true
    });
    request(&paths, &identity, 1, "on");
    let status = wait_status(&paths, Duration::from_secs(5), |status| {
        status["error"].as_str().is_some_and(|error| {
            error.contains("production-profile-afterfxlib-missing")
                || error.contains("agent-missing")
        })
    });
    assert_eq!(status["language_ready"], false);
    assert_eq!(status["mode"], "on");
    fs::write(&paths.stop_flag, b"1").unwrap();
    let exit = handle.join().unwrap();
    assert_eq!(exit.code, 0, "{}", exit.message);
}

#[test]
fn guard_marks_session_lost_after_the_target_exits() {
    let folder = tempdir().unwrap();
    let root = folder.path().join("data");
    let agent =
        std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/language-agent.js");
    let config = write_guard_inputs(&root, Some(&agent));
    let paths = config.paths.clone();
    let mut host = Target::new(60);
    let identity = host.identity();
    let language = FridaGuardLanguage::production(&config);
    let guarded = GuardHost::new(config, Arc::new(RealProbe), Box::new(language)).unwrap();
    let handle = thread::spawn(move || guarded.run());
    wait_status(&paths, Duration::from_secs(3), |status| {
        status["control_ready"] == true
    });
    request(&paths, &identity, 1, "on");
    wait_status(&paths, Duration::from_secs(20), |status| {
        status["language_ready"] == true
    });

    host.kill();
    let status = wait_status(&paths, Duration::from_secs(10), |status| {
        status["session_lost"] == true
    });
    assert_eq!(status["mode"], "off");
    assert_eq!(status["language_ready"], false);
    fs::write(&paths.stop_flag, b"1").unwrap();
    let exit = handle.join().unwrap();
    assert_eq!(exit.code, 0, "{}", exit.message);
}
