#![cfg(all(windows, target_env = "msvc"))]

use std::{
    process::{Child, Command, Stdio},
    sync::Mutex,
    thread::sleep,
    time::{Duration, Instant},
};

use aelocalizer_frida::Error as FridaError;
use aelocalizer_frida_host::{
    FRIDA_VERSION, Host, HostConfig, HostError, HostEvent, HostState, ScriptMessage,
};
use serde_json::json;
use windows_sys::Win32::System::Threading::{GetCurrentProcess, GetProcessHandleCount};

static TEST_LOCK: Mutex<()> = Mutex::new(());

const FIXTURE: &str = r#"
rpc.exports = {
  ready: function () { return true; },
  echo: function (value) { return { value: value, kind: 'echo' }; },
  mode: function (on, wire) { return [on, wire]; },
  fail: function () { throw new Error('boom'); },
  slow: function (ms) {
    var end = Date.now() + ms;
    while (Date.now() < end) {}
    return ms;
  }
};
recv(function (message) {
  send({ k: 'post', message: message });
});
send({ k: 'ready', fixture: 'p22' });
"#;

struct Target(Child);

impl Target {
    fn new(seconds: u32) -> Self {
        let count = seconds.to_string();
        let child = Command::new("ping")
            .args(["-n", count.as_str(), "127.0.0.1"])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .expect("start disposable target");
        sleep(Duration::from_millis(300));
        Self(child)
    }

    fn pid(&self) -> u32 {
        self.0.id()
    }

    fn kill(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

impl Drop for Target {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

fn start_host() -> Host {
    let host = Host::spawn(HostConfig::default()).expect("spawn host");
    let ready = host
        .wait_ready(Duration::from_secs(10))
        .expect("host ready");
    assert_eq!(ready.frida_version, FRIDA_VERSION);
    host
}

fn wait_message(host: &Host, needle: &str) -> ScriptMessage {
    match host
        .wait_for_event(
            Duration::from_secs(10),
            |event| matches!(event, HostEvent::Message(message) if message.json.contains(needle)),
        )
        .expect("script message")
    {
        HostEvent::Message(message) => message,
        other => panic!("unexpected event: {other:?}"),
    }
}

fn handle_count() -> u32 {
    let mut count = 0;
    unsafe {
        GetProcessHandleCount(GetCurrentProcess(), &mut count);
    }
    count
}

#[test]
fn lifecycle_reconnect_and_invalid_commands() {
    let _guard = TEST_LOCK.lock().unwrap();
    let mut target = Target::new(60);
    let host = start_host();

    host.attach(target.pid()).expect("attach");
    assert_eq!(
        host.status().expect("attached status").state,
        HostState::Attached
    );
    host.load_script(FIXTURE, "p22-lifecycle")
        .expect("load script");
    wait_message(&host, "ready");
    assert_eq!(
        host.status().expect("script status").state,
        HostState::ScriptLoaded
    );
    assert_eq!(
        host.rpc("ready", &[], Duration::from_secs(5))
            .expect("ready RPC"),
        json!(true)
    );
    assert_eq!(
        host.rpc("echo", &[json!("你好")], Duration::from_secs(5))
            .expect("echo RPC"),
        json!({"value": "你好", "kind": "echo"})
    );
    let failure = host
        .rpc("fail", &[], Duration::from_secs(5))
        .expect_err("JS exception");
    assert!(failure.to_string().contains("boom"), "{failure}");
    host.post(json!({"hello": "world"}).to_string())
        .expect("post to script");
    wait_message(&host, "\"post\"");

    host.reconnect(target.pid())
        .expect("reconnect while loaded");
    assert_eq!(
        host.status().expect("reconnect status").state,
        HostState::Attached
    );
    host.load_script(FIXTURE, "p22-reconnected")
        .expect("load after reconnect");
    wait_message(&host, "ready");
    assert_eq!(
        host.rpc("ready", &[], Duration::from_secs(5))
            .expect("reconnected RPC"),
        json!(true)
    );
    assert!(host.load_script(FIXTURE, "duplicate").is_err());
    host.unload_script().expect("unload script");
    assert!(host.rpc("ready", &[], Duration::from_secs(1)).is_err());

    host.detach().expect("detach");
    assert_eq!(host.status().expect("idle status").state, HostState::Idle);
    assert!(host.attach(u32::MAX).is_err(), "invalid pid must fail");
    assert_eq!(
        host.status().expect("status after invalid attach").state,
        HostState::Idle
    );

    host.attach(target.pid()).expect("reattach");
    host.load_script(FIXTURE, "p22-reattach")
        .expect("load reattach script");
    wait_message(&host, "ready");
    assert_eq!(
        host.rpc("ready", &[], Duration::from_secs(5))
            .expect("reattach RPC"),
        json!(true)
    );
    host.shutdown().expect("shutdown");
    target.kill();
}

#[test]
fn target_exit_is_reported_and_new_target_can_be_attached() {
    let _guard = TEST_LOCK.lock().unwrap();
    let mut target = Target::new(60);
    let host = start_host();

    host.attach(target.pid()).expect("attach");
    host.load_script(FIXTURE, "p22-exit").expect("load script");
    wait_message(&host, "ready");
    target.kill();

    let event = host
        .wait_for_event(Duration::from_secs(15), |event| {
            matches!(
                event,
                HostEvent::SessionDetached {
                    expected: false,
                    ..
                }
            )
        })
        .expect("target exit event");
    match event {
        HostEvent::SessionDetached { expected, .. } => {
            assert!(!expected);
        }
        other => panic!("unexpected event: {other:?}"),
    }
    assert_eq!(
        host.status().expect("idle after target exit").state,
        HostState::Idle
    );

    let mut replacement = Target::new(60);
    host.attach(replacement.pid()).expect("attach replacement");
    host.load_script(FIXTURE, "p22-replacement")
        .expect("load replacement script");
    wait_message(&host, "ready");
    assert_eq!(
        host.rpc("ready", &[], Duration::from_secs(5))
            .expect("replacement RPC"),
        json!(true)
    );
    host.shutdown().expect("shutdown");
    replacement.kill();
}

#[test]
fn repeated_start_stop_cycles_release_handles() {
    let _guard = TEST_LOCK.lock().unwrap();
    let target = Target::new(60);

    {
        let host = start_host();
        host.attach(target.pid()).expect("warmup attach");
        host.load_script(FIXTURE, "p22-warmup")
            .expect("warmup load");
        wait_message(&host, "ready");
        host.shutdown().expect("warmup shutdown");
    }
    sleep(Duration::from_millis(200));
    let baseline = handle_count();

    for cycle in 0..3 {
        let host = start_host();
        host.attach(target.pid()).expect("cycle attach");
        host.load_script(FIXTURE, format!("p22-cycle-{cycle}"))
            .expect("cycle load");
        wait_message(&host, "ready");
        assert_eq!(
            host.rpc("ready", &[], Duration::from_secs(5))
                .expect("cycle RPC"),
            json!(true)
        );
        host.shutdown().expect("cycle shutdown");
        sleep(Duration::from_millis(100));
    }

    let after = handle_count();
    println!("handle count baseline={baseline} after={after}");
    assert!(
        after <= baseline + 32,
        "handle count grew from {baseline} to {after} across start/stop cycles"
    );
}

#[test]
fn idle_errors_do_not_kill_the_actor() {
    let _guard = TEST_LOCK.lock().unwrap();
    let host = start_host();
    assert!(host.load_script(FIXTURE, "idle").is_err());
    assert!(host.rpc("ready", &[], Duration::from_secs(1)).is_err());
    assert!(host.detach().is_err());
    assert!(host.attach(u32::MAX).is_err());
    host.unload_script().expect("idle unload is a no-op");
    assert_eq!(host.status().expect("status").state, HostState::Idle);
    host.shutdown().expect("shutdown");
}

#[test]
fn rpc_timeout_releases_the_actor_for_later_calls() {
    let _guard = TEST_LOCK.lock().unwrap();
    let target = Target::new(60);
    let host = start_host();
    host.attach(target.pid()).expect("attach");
    host.load_script(FIXTURE, "p22-timeout")
        .expect("load script");
    wait_message(&host, "ready");

    let error = host
        .rpc("slow", &[json!(300)], Duration::from_millis(50))
        .expect_err("RPC must time out");
    assert!(
        matches!(error, HostError::Frida(FridaError::Timeout(_))),
        "unexpected timeout error: {error}"
    );
    assert_eq!(
        host.rpc("ready", &[], Duration::from_secs(5))
            .expect("host still serves RPC"),
        json!(true)
    );
    host.shutdown().expect("shutdown");
}

#[test]
fn deinit_probe_finishes_within_timeout() {
    let _guard = TEST_LOCK.lock().unwrap();
    run_deinit_probe(0);
    run_deinit_probe(1);
}

fn run_deinit_probe(attempt: usize) {
    // Do not pipe stdout/stderr here: Frida's helper process can inherit the
    // write end and keep a read-to-EOF blocked long after the probe exits.
    let mut child = Command::new(env!("CARGO_BIN_EXE_deinit_probe"))
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .expect("start deinit probe");
    let deadline = Instant::now() + Duration::from_secs(25);

    loop {
        if let Some(status) = child.try_wait().expect("poll deinit probe") {
            assert!(status.success(), "deinit probe {attempt} failed: {status}");
            return;
        }
        if Instant::now() >= deadline {
            let _ = child.kill();
            let _ = child.wait();
            panic!("deinit probe {attempt} hung for 25s");
        }
        sleep(Duration::from_millis(50));
    }
}
