use std::{
    fs,
    path::{Path, PathBuf},
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, Ordering},
    },
    thread,
    time::{Duration, Instant},
};

use aelocalizer_guard_core::{HostIdentity, HostProbe, HostStatus, mapping::Mapping};
use aelocalizer_guard_host::{
    GuardHost, HostConfig, LanguageOutcome, LanguagePort, PopupOutcome, PopupPort, TitleOutcome,
    TitlePort,
    io::{read_json, write_json},
};
use serde_json::{Value, json};
use tempfile::tempdir;

struct FakeProbe {
    host: HostIdentity,
    alive: AtomicBool,
    dies_when_stopping: Mutex<Option<PathBuf>>,
}

impl FakeProbe {
    fn new(host: HostIdentity) -> Self {
        Self {
            host,
            alive: AtomicBool::new(true),
            dies_when_stopping: Mutex::new(None),
        }
    }
}

impl HostProbe for FakeProbe {
    fn validate(&self, value: &Value) -> Option<HostIdentity> {
        (value.get("pid").and_then(Value::as_u64) == Some(u64::from(self.host.pid)))
            .then(|| self.host.clone())
    }

    fn status(&self, _host: &HostIdentity) -> HostStatus {
        if self
            .dies_when_stopping
            .lock()
            .unwrap()
            .as_ref()
            .is_some_and(|path| {
                read_json(path)
                    .ok()
                    .flatten()
                    .is_some_and(|status| status["state"] == "stopping")
            })
        {
            self.alive.store(false, Ordering::SeqCst);
        }
        if self.alive.load(Ordering::SeqCst) {
            return HostStatus::Alive;
        }
        HostStatus::Dead
    }
}

#[derive(Default)]
struct LanguageState {
    lost: bool,
    closes: u64,
    events: Arc<Mutex<Vec<String>>>,
}

#[derive(Clone)]
struct LanguageHandle(Arc<Mutex<LanguageState>>);

impl LanguageHandle {
    fn new(events: Arc<Mutex<Vec<String>>>) -> Self {
        Self(Arc::new(Mutex::new(LanguageState {
            lost: false,
            closes: 0,
            events,
        })))
    }

    fn set_lost(&self, lost: bool) {
        self.0.lock().unwrap().lost = lost;
    }
}

impl LanguagePort for LanguageHandle {
    fn apply(
        &mut self,
        _mode: &str,
        _host: &HostIdentity,
        _generation: u64,
        _mapping: &Mapping,
    ) -> LanguageOutcome {
        if self.0.lock().unwrap().lost {
            LanguageOutcome::unavailable("language-session-lost")
        } else {
            LanguageOutcome::ready()
        }
    }

    fn refresh(&mut self, _mode: &str, _generation: u64, _mapping: &Mapping) -> LanguageOutcome {
        if self.0.lock().unwrap().lost {
            LanguageOutcome::unavailable("language-session-lost")
        } else {
            LanguageOutcome::ready()
        }
    }

    fn lost(&self) -> bool {
        self.0.lock().unwrap().lost
    }

    fn close(&mut self) -> bool {
        let mut state = self.0.lock().unwrap();
        state.closes += 1;
        state.events.lock().unwrap().push("language:close".into());
        true
    }
}

struct PopupHandle(Arc<Mutex<Vec<String>>>);

impl PopupPort for PopupHandle {
    fn apply(&mut self, _mode: &str, _host: &HostIdentity, _generation: u64) -> PopupOutcome {
        outcome("applied")
    }

    fn refresh(&mut self, mode: &str, _host: &HostIdentity, _generation: u64) -> PopupOutcome {
        outcome(if mode == "on" { "applied" } else { "off" })
    }

    fn status(&self, mode: &str) -> PopupOutcome {
        outcome(if mode == "on" { "applied" } else { "off" })
    }

    fn close(&mut self) -> bool {
        self.0.lock().unwrap().push("popup:close".into());
        true
    }

    fn session_lost(&mut self, _host_alive: bool) -> bool {
        true
    }

    fn needs_restore(&self) -> bool {
        false
    }

    fn diagnostics(&self) -> Value {
        json!({"backend": "fake", "phase": "off", "error": ""})
    }
}

fn outcome(phase: &str) -> PopupOutcome {
    PopupOutcome {
        ready: true,
        error: String::new(),
        phase: phase.into(),
        restore_unknown: false,
        diag: json!({"backend": "fake", "phase": phase}),
    }
}

struct TitleState {
    phase: String,
    applies: u64,
    refreshes: u64,
    closes: u64,
    lost_calls: u64,
    fail_apply: bool,
    close_failures: u32,
    needs_restore: bool,
    events: Arc<Mutex<Vec<String>>>,
}

#[derive(Clone)]
struct TitleHandle(Arc<Mutex<TitleState>>);

impl TitleHandle {
    fn new(events: Arc<Mutex<Vec<String>>>) -> Self {
        Self(Arc::new(Mutex::new(TitleState {
            phase: "off".into(),
            applies: 0,
            refreshes: 0,
            closes: 0,
            lost_calls: 0,
            fail_apply: false,
            close_failures: 0,
            needs_restore: false,
            events,
        })))
    }

    fn set_fail_apply(&self, fail: bool) {
        self.0.lock().unwrap().fail_apply = fail;
    }

    fn set_close_failures(&self, count: u32) {
        self.0.lock().unwrap().close_failures = count;
    }

    fn state(&self) -> std::sync::MutexGuard<'_, TitleState> {
        self.0.lock().unwrap()
    }

    fn apply_locked(state: &mut TitleState, mode: &str) {
        if mode == "on" {
            if state.fail_apply {
                state.phase = "failed-restore-required".into();
                state.needs_restore = true;
            } else {
                state.phase = "applied".into();
                state.needs_restore = true;
            }
        } else {
            state.phase = "off".into();
            state.needs_restore = false;
        }
    }

    fn outcome(state: &TitleState, mode: &str) -> TitleOutcome {
        let ready = match mode {
            "on" => state.phase == "applied",
            "off" => matches!(state.phase.as_str(), "off" | "closed"),
            _ => true,
        };
        let error = if state.phase.starts_with("failed") {
            format!("title-{}", state.phase)
        } else {
            String::new()
        };
        TitleOutcome {
            ready,
            error,
            phase: state.phase.clone(),
            restore_unknown: state.phase == "failed-restore-required",
            diag: json!({
                "backend": "fake",
                "phase": state.phase,
                "restore_unknown": state.phase == "failed-restore-required",
                "error": if state.phase.starts_with("failed") { "failed" } else { "" },
            }),
        }
    }
}

impl TitlePort for TitleHandle {
    fn apply(
        &mut self,
        mode: &str,
        _host: &HostIdentity,
        _generation: u64,
        _mapping: &Mapping,
    ) -> TitleOutcome {
        let mut state = self.0.lock().unwrap();
        state.applies += 1;
        state
            .events
            .lock()
            .unwrap()
            .push(format!("title:apply:{mode}"));
        Self::apply_locked(&mut state, mode);
        Self::outcome(&state, mode)
    }

    fn refresh(
        &mut self,
        mode: &str,
        _host: &HostIdentity,
        _generation: u64,
        _mapping: &Mapping,
    ) -> TitleOutcome {
        let mut state = self.0.lock().unwrap();
        state.refreshes += 1;
        if mode == "on" && state.phase.starts_with("failed") && !state.fail_apply {
            state.phase = "applied".into();
            state.needs_restore = true;
        }
        Self::outcome(&state, mode)
    }

    fn status(&self, mode: &str) -> TitleOutcome {
        Self::outcome(&self.0.lock().unwrap(), mode)
    }

    fn close(&mut self) -> bool {
        let mut state = self.0.lock().unwrap();
        state.closes += 1;
        state.events.lock().unwrap().push("title:close".into());
        if state.close_failures > 0 {
            state.close_failures -= 1;
            state.phase = "failed-restore-required".into();
            state.needs_restore = true;
            return false;
        }
        state.phase = "closed".into();
        state.needs_restore = false;
        true
    }

    fn session_lost(&mut self, host_alive: bool) -> bool {
        let mut state = self.0.lock().unwrap();
        state.lost_calls += 1;
        state.events.lock().unwrap().push(format!(
            "title:session-lost:{}",
            if host_alive { "alive" } else { "dead" }
        ));
        if host_alive && state.needs_restore {
            state.phase = "failed-restore-required".into();
        } else if host_alive {
            state.phase = "session-lost".into();
        } else {
            state.phase = "closed".into();
            state.needs_restore = false;
        }
        if !host_alive {
            state.close_failures = 0;
        }
        true
    }

    fn needs_restore(&self) -> bool {
        self.0.lock().unwrap().needs_restore
    }

    fn diagnostics(&self) -> Value {
        let state = self.0.lock().unwrap();
        json!({
            "backend": "fake",
            "phase": state.phase,
            "restore_unknown": state.phase == "failed-restore-required",
            "error": if state.phase.starts_with("failed") { "failed" } else { "" },
        })
    }
}

fn host_identity() -> HostIdentity {
    HostIdentity {
        pid: 4242,
        ctime: 638_000_000_000_000_000,
        image: "C:\\Program Files\\Adobe\\AfterFX.exe".to_owned(),
    }
}

fn request(host: &HostIdentity, mode: &str, generation: u64) -> Value {
    json!({
        "protocol": "aeloc-managed-guard/1",
        "gen": generation,
        "request_id": format!("e37f-{mode}-{generation}"),
        "host": host,
        "mode": mode,
    })
}

fn wait_for(path: &Path, timeout: Duration) -> Value {
    let deadline = Instant::now() + timeout;
    loop {
        if let Ok(Some(value)) = read_json(path) {
            return value;
        }
        assert!(Instant::now() < deadline, "timed out waiting for {path:?}");
        thread::sleep(Duration::from_millis(20));
    }
}

fn wait_until(mut predicate: impl FnMut() -> bool, timeout: Duration) {
    let deadline = Instant::now() + timeout;
    while !predicate() {
        assert!(Instant::now() < deadline, "timed out waiting for condition");
        thread::sleep(Duration::from_millis(20));
    }
}

struct Fixture {
    config: HostConfig,
    probe: Arc<FakeProbe>,
    language: LanguageHandle,
    popup: PopupHandle,
    title: TitleHandle,
    host: HostIdentity,
    events: Arc<Mutex<Vec<String>>>,
}

fn fixture(root: &Path) -> Fixture {
    let dict = root.join("engine_dict");
    fs::create_dir_all(&dict).unwrap();
    fs::write(dict.join("extra_overrides.json"), b"{}").unwrap();
    let host = host_identity();
    let probe = Arc::new(FakeProbe::new(host.clone()));
    let events = Arc::new(Mutex::new(Vec::new()));
    let config = HostConfig::new(root, Some(dict));
    Fixture {
        config,
        probe,
        language: LanguageHandle::new(Arc::clone(&events)),
        popup: PopupHandle(Arc::clone(&events)),
        title: TitleHandle::new(Arc::clone(&events)),
        host,
        events,
    }
}

impl Fixture {
    fn start(
        self,
    ) -> (
        thread::JoinHandle<aelocalizer_guard_host::HostExit>,
        aelocalizer_guard_host::ControlPaths,
    ) {
        let guarded = GuardHost::new_with_ports(
            self.config,
            self.probe,
            Some(Box::new(self.title)),
            Box::new(self.language),
            Some(Box::new(self.popup)),
        )
        .unwrap();
        let paths = guarded.paths().clone();
        (thread::spawn(move || guarded.run()), paths)
    }
}

#[test]
fn first_stop_after_restart_recovers_the_saved_host_before_closing() {
    let folder = tempdir().unwrap();
    let fixture = fixture(&folder.path().join("data"));
    let title = fixture.title.clone();
    fixture.config.paths.ensure_directories().unwrap();
    write_json(
        &fixture.config.paths.status,
        &json!({"native_recovery_host": fixture.host}),
    )
    .unwrap();
    fs::write(&fixture.config.paths.stop_flag, b"1").unwrap();
    let (handle, paths) = fixture.start();
    assert_eq!(handle.join().unwrap().code, 0);
    assert_eq!(title.state().applies, 1);
    assert_eq!(
        read_json(&paths.status).unwrap().unwrap()["state"],
        "stopped"
    );
}

#[test]
fn stop_after_rejected_language_attach_has_no_native_owner_to_restore() {
    let folder = tempdir().unwrap();
    let fixture = fixture(&folder.path().join("data"));
    let host = fixture.host.clone();
    let title = fixture.title.clone();
    fixture.language.set_lost(true);
    let (handle, paths) = fixture.start();
    wait_for(&paths.status, Duration::from_secs(3));

    write_json(&paths.request, &request(&host, "on", 1)).unwrap();
    wait_until(
        || {
            read_json(&paths.status)
                .ok()
                .flatten()
                .is_some_and(|status| {
                    status["error"]
                        .as_str()
                        .is_some_and(|error| error.contains("language-session-lost"))
                })
        },
        Duration::from_secs(5),
    );
    let rejected = read_json(&paths.status).unwrap().unwrap();
    fs::write(&paths.stop_flag, b"1").unwrap();
    wait_until(|| handle.is_finished(), Duration::from_secs(4));
    assert_eq!(handle.join().unwrap().code, 0);
    assert!(
        rejected
            .get("native_recovery_host")
            .is_some_and(Value::is_null)
    );
    assert_eq!(title.state().applies, 0);
    assert!(!paths.lock.exists());
}

#[test]
fn off_rebinds_the_title_port_after_language_returns_with_no_title_records() {
    let folder = tempdir().unwrap();
    let fixture = fixture(folder.path());
    let host = fixture.host.clone();
    let language = fixture.language.clone();
    language.set_lost(true);
    let (handle, paths) = fixture.start();
    wait_for(&paths.status, Duration::from_secs(3));
    write_json(&paths.request, &request(&host, "off", 1)).unwrap();
    let status = || read_json(&paths.status).unwrap().unwrap();
    wait_until(
        || status()["title_phase"] == "session-lost",
        Duration::from_secs(3),
    );
    language.set_lost(false);
    let deadline = Instant::now() + Duration::from_secs(3);
    let mut receipt = status();
    while receipt["applied_gen"] != 1 && Instant::now() < deadline {
        thread::sleep(Duration::from_millis(20));
        receipt = status();
    }
    fs::write(&paths.stop_flag, b"1").unwrap();
    assert_eq!(handle.join().unwrap().code, 0);
    assert_eq!(receipt["applied_gen"], 1, "{receipt}");
    assert_eq!(receipt["title_phase"], "off");
}

#[test]
fn title_applies_with_language_and_restores_before_shutdown() {
    let folder = tempdir().unwrap();
    let root = folder.path().join("data");
    let fixture = fixture(&root);
    let events = Arc::clone(&fixture.events);
    let title = fixture.title.clone();
    let host = fixture.host.clone();
    let (handle, paths) = fixture.start();
    let status = wait_for(&paths.status, Duration::from_secs(3));
    assert_eq!(status["title_enabled"], true);
    assert_eq!(status["title_ready"], true);
    assert_eq!(status["title_phase"], "off");

    write_json(&paths.request, &request(&host, "on", 1)).unwrap();
    wait_until(
        || {
            read_json(&paths.status)
                .ok()
                .flatten()
                .is_some_and(|value| {
                    value["language_ready"] == true && value["title_phase"] == "applied"
                })
        },
        Duration::from_secs(5),
    );
    assert_eq!(title.state().applies, 1);
    assert_eq!(
        read_json(&paths.status).unwrap().unwrap()["native_recovery_host"],
        json!(host)
    );

    write_json(&paths.request, &request(&host, "on", 1)).unwrap();
    thread::sleep(Duration::from_millis(300));
    assert_eq!(title.state().applies, 1);

    write_json(&paths.request, &request(&host, "off", 2)).unwrap();
    wait_until(
        || {
            read_json(&paths.status)
                .ok()
                .flatten()
                .is_some_and(|value| {
                    value["mode"] == "off"
                        && value["applied_gen"] == 2
                        && value["title_ready"] == true
                })
        },
        Duration::from_secs(5),
    );
    assert_eq!(title.state().phase, "off");

    fs::write(&paths.stop_flag, b"1").unwrap();
    assert_eq!(handle.join().unwrap().code, 0);
    let events = events.lock().unwrap();
    let title_close = events
        .iter()
        .rposition(|event| event == "title:close")
        .unwrap();
    let popup_close = events
        .iter()
        .rposition(|event| event == "popup:close")
        .unwrap();
    let language_close = events
        .iter()
        .rposition(|event| event == "language:close")
        .unwrap();
    assert!(title_close < popup_close);
    assert!(popup_close < language_close);
    assert!(!paths.lock.exists());
}

#[test]
fn stop_releases_stale_title_bindings_when_ae_exits_after_off() {
    let folder = tempdir().unwrap();
    let fixture = fixture(&folder.path().join("data"));
    let host = fixture.host.clone();
    let title = fixture.title.clone();
    let events = fixture.events.clone();
    title.set_close_failures(100);
    *fixture.probe.dies_when_stopping.lock().unwrap() = Some(fixture.config.paths.status.clone());
    let (handle, paths) = fixture.start();
    wait_for(&paths.status, Duration::from_secs(3));

    write_json(&paths.request, &request(&host, "off", 1)).unwrap();
    wait_until(
        || {
            read_json(&paths.status)
                .ok()
                .flatten()
                .is_some_and(|status| status["applied_gen"] == 1)
        },
        Duration::from_secs(5),
    );
    fs::write(&paths.stop_flag, b"1").unwrap();
    wait_until(|| handle.is_finished(), Duration::from_secs(4));
    assert_eq!(handle.join().unwrap().code, 0);
    assert!(
        events
            .lock()
            .unwrap()
            .iter()
            .any(|event| event == "title:session-lost:dead")
    );
    assert!(!paths.lock.exists());
}

#[test]
fn title_restore_failure_keeps_script_loaded_until_retry_succeeds() {
    let folder = tempdir().unwrap();
    let root = folder.path().join("data");
    let fixture = fixture(&root);
    let events = Arc::clone(&fixture.events);
    let title = fixture.title.clone();
    let language = fixture.language.clone();
    let host = fixture.host.clone();
    title.set_close_failures(1);
    let (handle, paths) = fixture.start();
    wait_for(&paths.status, Duration::from_secs(3));

    write_json(&paths.request, &request(&host, "on", 1)).unwrap();
    wait_until(
        || {
            read_json(&paths.status)
                .ok()
                .flatten()
                .is_some_and(|value| value["language_ready"] == true)
        },
        Duration::from_secs(5),
    );

    fs::write(&paths.stop_flag, b"1").unwrap();
    wait_until(|| title.state().closes >= 1, Duration::from_secs(5));
    assert_eq!(language.0.lock().unwrap().closes, 0);
    assert!(matches!(
        read_json(&paths.status).unwrap().unwrap()["state"].as_str(),
        Some("stopping")
    ));

    wait_until(
        || {
            read_json(&paths.status)
                .ok()
                .flatten()
                .is_some_and(|value| value["state"] == "stopped")
        },
        Duration::from_secs(5),
    );
    assert_eq!(handle.join().unwrap().code, 0);
    assert_eq!(language.0.lock().unwrap().closes, 1);
    assert!(title.state().closes >= 2);
    assert_eq!(
        read_json(&paths.status).unwrap().unwrap()["effect_restore_pending"],
        false
    );
    let events = events.lock().unwrap();
    assert!(events.iter().any(|event| event == "language:close"));
}

#[test]
fn title_session_loss_reports_restore_unknown_and_reapplies_after_reconnect() {
    let folder = tempdir().unwrap();
    let root = folder.path().join("data");
    let fixture = fixture(&root);
    let title = fixture.title.clone();
    let language = fixture.language.clone();
    let host = fixture.host.clone();
    let (handle, paths) = fixture.start();
    wait_for(&paths.status, Duration::from_secs(3));

    write_json(&paths.request, &request(&host, "on", 1)).unwrap();
    wait_until(
        || {
            read_json(&paths.status)
                .ok()
                .flatten()
                .is_some_and(|value| value["language_ready"] == true)
        },
        Duration::from_secs(5),
    );

    language.set_lost(true);
    wait_until(
        || {
            read_json(&paths.status)
                .ok()
                .flatten()
                .is_some_and(|value| {
                    value["language_ready"] == false && value["title_restore_unknown"] == true
                })
        },
        Duration::from_secs(5),
    );
    assert!(title.state().lost_calls >= 1);

    language.set_lost(false);
    wait_until(
        || {
            read_json(&paths.status)
                .ok()
                .flatten()
                .is_some_and(|value| {
                    value["language_ready"] == true && value["title_phase"] == "applied"
                })
        },
        Duration::from_secs(5),
    );

    fs::write(&paths.stop_flag, b"1").unwrap();
    assert_eq!(handle.join().unwrap().code, 0);
}

#[test]
fn title_apply_failure_keeps_localization_unready_until_retry() {
    let folder = tempdir().unwrap();
    let root = folder.path().join("data");
    let fixture = fixture(&root);
    let title = fixture.title.clone();
    let host = fixture.host.clone();
    title.set_fail_apply(true);
    let (handle, paths) = fixture.start();
    wait_for(&paths.status, Duration::from_secs(3));

    write_json(&paths.request, &request(&host, "on", 1)).unwrap();
    wait_until(
        || {
            read_json(&paths.status)
                .ok()
                .flatten()
                .is_some_and(|value| {
                    value["language_ready"] == false
                        && value["title_phase"] == "failed-restore-required"
                })
        },
        Duration::from_secs(5),
    );
    let status = read_json(&paths.status).unwrap().unwrap();
    assert!(
        status["title_error"]
            .as_str()
            .is_some_and(|error| error.contains("failed"))
    );

    title.set_fail_apply(false);
    wait_until(
        || {
            read_json(&paths.status)
                .ok()
                .flatten()
                .is_some_and(|value| value["language_ready"] == true)
        },
        Duration::from_secs(5),
    );

    fs::write(&paths.stop_flag, b"1").unwrap();
    assert_eq!(handle.join().unwrap().code, 0);
}
