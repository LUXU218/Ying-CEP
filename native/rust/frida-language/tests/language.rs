#![cfg(all(windows, target_env = "msvc"))]

use std::{
    collections::BTreeMap,
    process::{Child, Command, Stdio},
    sync::{
        Arc, Mutex,
        atomic::{AtomicUsize, Ordering},
    },
    thread::sleep,
    time::{Duration, Instant},
};

use aelocalizer_frida_language::{
    Agent, FridaLanguage, LanguageConfig, LanguageTarget, SessionOutcome,
};
use serde_json::{Value, json};
use windows_sys::Win32::System::Threading::{GetCurrentProcess, GetProcessHandleCount};

static TEST_LOCK: Mutex<()> = Mutex::new(());

const FIXTURE: &str = r#"
rpc.exports = {
  ready: function () { return true; },
  mode: function (on, wire) {
    globalThis.__mode = on;
    globalThis.__wire = wire;
    return true;
  },
  setmap: function (map) {
    globalThis.__map = map;
    send({ k: 'map', size: Object.keys(map || {}).length });
    return true;
  },
  stats: function () {
    return { pending: false, active: 0, seen_rev: globalThis.__rev || 0,
             mode: globalThis.__mode === true };
  },
  observe: function () {
    return { seen: { 'Example': '示例' }, applied: { 'Example': '示例' },
             miss: {}, enum_seen: {}, diagnostics: [] };
  }
};
recv(function (message) { send({ k: 'post', message: message }); });
send({ k: 'ready', fixture: 'p24e' });
"#;

const POPUP_STREAMS: &str = r#"
rpc.exports = {
  ready: function () { return true; },
  mode: function (on, wire) { globalThis.__mode = on; return true; },
  setmap: function (map) {
    send({ popup_streams: ['0x1000', '0x1008'] });
    return true;
  },
  stats: function () {
    return { pending: false, active: 0, seen_rev: 0,
             mode: globalThis.__mode === true };
  },
  observe: function () { return {}; }
};
"#;

const REJECT_READY: &str = r#"
rpc.exports = { ready: function () { return false; } };
send({ k: 'reject', fixture: 'p24e' });
"#;

const SLOW_READY: &str = r#"
rpc.exports = {
  ready: function () {
    var end = Date.now() + 800;
    while (Date.now() < end) {}
    return true;
  }
};
"#;

const SLOW_STATS: &str = r#"
rpc.exports = {
  ready: function () { return true; },
  mode: function (on, wire) { globalThis.__mode = on; return true; },
  setmap: function (map) {
    if (map && map.Slow !== undefined) { globalThis.__slow_once = true; }
    return true;
  },
  stats: function () {
    if (globalThis.__slow_once) {
      globalThis.__slow_once = false;
      var end = Date.now() + 600;
      while (Date.now() < end) {}
    }
    return { pending: false, active: 0, seen_rev: 0 };
  }
};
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

    fn identity(&self) -> LanguageTarget {
        let identity = aelocalizer_frida_language_test_identity(self.pid());
        LanguageTarget::new(identity.0, identity.1, "ping.exe")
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

fn aelocalizer_frida_language_test_identity(pid: u32) -> (u32, u64) {
    use std::ffi::OsString;
    use std::os::windows::ffi::OsStringExt;
    use windows_sys::Win32::{
        Foundation::{CloseHandle, FILETIME},
        System::Threading::{
            GetProcessTimes, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION,
            QueryFullProcessImageNameW,
        },
    };
    let handle = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid) };
    assert!(!handle.is_null(), "open target process");
    let mut created = FILETIME::default();
    let mut exited = FILETIME::default();
    let mut kernel = FILETIME::default();
    let mut user = FILETIME::default();
    let ok = unsafe { GetProcessTimes(handle, &mut created, &mut exited, &mut kernel, &mut user) };
    let ctime = (u64::from(created.dwHighDateTime) << 32) | u64::from(created.dwLowDateTime);
    let mut buffer = vec![0u16; 1024];
    let mut size = buffer.len() as u32;
    let image_ok = unsafe { QueryFullProcessImageNameW(handle, 0, buffer.as_mut_ptr(), &mut size) };
    let image = OsString::from_wide(&buffer[..size as usize])
        .to_string_lossy()
        .into_owned();
    unsafe { CloseHandle(handle) };
    assert_ne!(ok, 0, "process times");
    assert_ne!(image_ok, 0, "process image");
    let _ = image;
    (pid, ctime)
}

fn agent(source: &str) -> Agent {
    Agent::from_source("p24e-fixture", source)
}

fn mapping() -> BTreeMap<String, Value> {
    let mut map = BTreeMap::new();
    map.insert("Example".to_owned(), json!("示例"));
    map
}

fn config() -> LanguageConfig {
    LanguageConfig {
        command_timeout: Duration::from_secs(10),
        ready_timeout: Duration::from_secs(10),
        rpc_timeout: Duration::from_secs(3),
        close_timeout: Duration::from_secs(3),
        drain_timeout: Duration::from_secs(2),
    }
}

fn start_language(source: &str) -> FridaLanguage {
    FridaLanguage::with_agent(agent(source), config())
}

fn handle_count() -> u32 {
    let mut count = 0;
    unsafe {
        GetProcessHandleCount(GetCurrentProcess(), &mut count);
    }
    count
}

#[test]
fn missing_agent_is_reported_without_starting_frida() {
    let _guard = TEST_LOCK.lock().unwrap();
    let mut language = FridaLanguage::with_agent_path(None, config());
    let outcome = language.apply(true, &LanguageTarget::new(1, 1, "x"), 1, &mapping());
    assert!(!outcome.ready);
    assert!(outcome.error.contains("agent-missing"), "{outcome:?}");
    assert!(language.diagnostics()["draw"].is_object());
}

#[test]
fn real_session_apply_messages_refresh_observe_and_close() {
    let _guard = TEST_LOCK.lock().unwrap();
    let target = Target::new(60);
    let mut language = start_language(FIXTURE);
    let outcome = language.apply(true, &target.identity(), 1, &mapping());
    assert!(outcome.ready, "{outcome:?}");
    assert_eq!(
        language.phase(),
        aelocalizer_frida_language::SessionPhase::Ready
    );

    let refreshed = language.refresh(true, 1, &mapping());
    assert!(refreshed.ready, "{refreshed:?}");
    let diagnostics = language.diagnostics();
    assert_eq!(diagnostics["draw"]["agent"], "p24e-fixture");
    assert!(
        diagnostics["draw"]["messages"].as_u64().unwrap_or(0) >= 2,
        "load and setmap messages must be received: {diagnostics}"
    );
    assert_eq!(diagnostics["draw"]["messages_dropped"], 0);

    let observed = language.observe();
    assert_eq!(observed["seen"]["Example"], "示例");
    assert_eq!(language.observed()["applied"]["Example"], "示例");

    let mut changed = mapping();
    changed.insert("Second".to_owned(), json!("第二"));
    let refreshed = language.refresh(true, 1, &changed);
    assert!(refreshed.ready, "{refreshed:?}");

    let closed = language.close();
    assert!(closed.released);
    assert!(!closed.restore_unknown);
    assert_eq!(
        language.phase(),
        aelocalizer_frida_language::SessionPhase::Closed
    );
    assert!(language.observe().is_null());
    drop(target);

    let again = Target::new(30);
    let outcome = language.apply(true, &again.identity(), 2, &mapping());
    assert!(outcome.ready, "Frida runtime must be reusable: {outcome:?}");
    assert!(language.close().released);
}

#[test]
fn popup_stream_messages_are_ingested_and_cleared_on_close() {
    let _guard = TEST_LOCK.lock().unwrap();
    let target = Target::new(60);
    let identity = target.identity();
    let mut language = start_language(POPUP_STREAMS);
    assert!(language.apply(true, &identity, 1, &mapping()).ready);
    assert!(
        language.popup_streams().is_empty(),
        "a new session must not inherit stream addresses"
    );

    let deadline = Instant::now() + Duration::from_secs(3);
    while language.popup_streams().is_empty() && Instant::now() < deadline {
        assert!(language.refresh(true, 1, &mapping()).ready);
        sleep(Duration::from_millis(50));
    }
    assert_eq!(language.popup_streams(), vec![0x1000, 0x1008]);
    assert_eq!(language.diagnostics()["draw"]["visible_streams"], 2);

    assert!(language.close().released);
    assert!(language.popup_streams().is_empty());
}

#[test]
fn target_exit_is_detected_and_released_without_claiming_ready() {
    let _guard = TEST_LOCK.lock().unwrap();
    let mut target = Target::new(60);
    let identity = target.identity();
    let mut language = start_language(FIXTURE);
    assert!(language.apply(true, &identity, 1, &mapping()).ready);

    target.kill();
    let deadline = Instant::now() + Duration::from_secs(8);
    let mut last = SessionOutcome::ready();
    while Instant::now() < deadline {
        last = language.refresh(true, 1, &mapping());
        if !last.ready {
            break;
        }
        sleep(Duration::from_millis(50));
    }
    assert!(!last.ready, "dead target must not stay ready: {last:?}");
    let closed = language.close();
    assert!(closed.released);
    assert!(!language.is_ready());
}

#[test]
fn rejected_and_timed_out_ready_never_report_ready() {
    let _guard = TEST_LOCK.lock().unwrap();
    let target = Target::new(60);
    let identity = target.identity();

    let mut rejected = start_language(REJECT_READY);
    let outcome = rejected.apply(true, &identity, 1, &mapping());
    assert!(!outcome.ready, "{outcome:?}");
    assert!(
        outcome.error.contains("language-agent-ready"),
        "{outcome:?}"
    );
    assert!(rejected.close().released);

    let mut timed_config = config();
    timed_config.ready_timeout = Duration::from_millis(200);
    let mut timed =
        FridaLanguage::with_agent(Agent::from_source("p24e-slow", SLOW_READY), timed_config);
    let outcome = timed.apply(true, &identity, 2, &mapping());
    assert!(!outcome.ready, "{outcome:?}");
    assert!(
        outcome.error.contains("timeout") || outcome.error.contains("timed out"),
        "{outcome:?}"
    );
    assert!(timed.close().released);
}

#[test]
fn duplicate_apply_reuses_the_session_and_target_switch_is_serialized() {
    let _guard = TEST_LOCK.lock().unwrap();
    let first = Target::new(60);
    let second = Target::new(60);
    let first_identity = first.identity();
    let second_identity = second.identity();
    let mut language = start_language(FIXTURE);

    assert!(language.apply(true, &first_identity, 1, &mapping()).ready);
    let starts = language.diagnostics()["draw"]["sessions"]
        .as_u64()
        .unwrap_or(0);
    assert_eq!(starts, 1);
    assert!(language.apply(true, &first_identity, 1, &mapping()).ready);
    assert_eq!(
        language.diagnostics()["draw"]["sessions"]
            .as_u64()
            .unwrap_or(0),
        starts
    );
    assert_eq!(
        language.target().map(|target| target.pid),
        Some(first.pid())
    );

    assert!(language.apply(true, &second_identity, 2, &mapping()).ready);
    assert_eq!(
        language.target().map(|target| target.pid),
        Some(second.pid())
    );
    assert!(language.close().released);
}

#[test]
fn stats_timeout_degrades_then_recovers_without_reusing_a_stale_ready_state() {
    let _guard = TEST_LOCK.lock().unwrap();
    let target = Target::new(60);
    let identity = target.identity();
    let mut settings = config();
    settings.rpc_timeout = Duration::from_millis(150);
    let mut language =
        FridaLanguage::with_agent(Agent::from_source("p24e-slow-stats", SLOW_STATS), settings);
    assert!(language.apply(true, &identity, 1, &mapping()).ready);

    let mut slow = mapping();
    slow.insert("Slow".to_owned(), json!("慢"));
    let degraded = language.refresh(true, 1, &slow);
    assert!(!degraded.ready, "{degraded:?}");
    assert!(degraded.error.contains("timeout") || degraded.error.contains("timed out"));
    assert_eq!(
        language.phase(),
        aelocalizer_frida_language::SessionPhase::Degraded
    );

    sleep(Duration::from_millis(700));
    let recovered = language.refresh(true, 1, &slow);
    assert!(recovered.ready, "{recovered:?}");
    assert_eq!(
        language.phase(),
        aelocalizer_frida_language::SessionPhase::Ready
    );
    assert!(language.close().released);
    assert!(!language.is_ready());
}

#[test]
fn repeated_sessions_release_handles_and_state() {
    let _guard = TEST_LOCK.lock().unwrap();
    let target = Target::new(60);
    let identity = target.identity();
    let mut language = start_language(FIXTURE);
    assert!(language.apply(true, &identity, 1, &mapping()).ready);
    assert!(language.close().released);
    let baseline = handle_count();
    for generation in 2..=4 {
        let outcome = language.apply(true, &identity, generation, &mapping());
        assert!(outcome.ready, "{outcome:?}");
        assert!(language.close().released);
        assert!(!language.is_ready());
        assert!(language.target().is_none());
    }
    let after = handle_count();
    assert!(
        after <= baseline + 8,
        "handle count grew from {baseline} to {after}"
    );
}

#[test]
fn factory_agent_is_cached_while_attached_and_rebuilt_after_close() {
    let _guard = TEST_LOCK.lock().unwrap();
    let target = Target::new(60);
    let identity = target.identity();
    let calls = Arc::new(AtomicUsize::new(0));
    let factory_calls = Arc::clone(&calls);
    let factory: aelocalizer_frida_language::AgentFactory = Arc::new(move |_target, _mapping| {
        factory_calls.fetch_add(1, Ordering::SeqCst);
        Ok(Agent::from_source("p24e-factory", FIXTURE))
    });
    let mut language = FridaLanguage::with_agent_factory(factory, config());
    assert!(language.apply(false, &identity, 1, &mapping()).ready);
    assert_eq!(calls.load(Ordering::SeqCst), 1);
    assert!(language.apply(false, &identity, 2, &mapping()).ready);
    assert_eq!(
        calls.load(Ordering::SeqCst),
        1,
        "same target must reuse the generated agent"
    );
    assert!(language.close().released);
    assert!(language.apply(false, &identity, 3, &mapping()).ready);
    assert_eq!(
        calls.load(Ordering::SeqCst),
        2,
        "reconnect must re-derive the agent instead of reusing stale profiles"
    );
    assert!(language.close().released);
}
