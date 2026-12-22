use std::{
    fs,
    path::Path,
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, Ordering},
    },
    thread,
    time::{Duration, Instant},
};

use aelocalizer_guard_core::{HostIdentity, HostProbe, HostStatus, mapping::Mapping};
use aelocalizer_guard_host::{
    DiscoveryOutcome, GuardHost, HostConfig, LanguageOutcome, LanguagePort, PopupOutcome,
    PopupPort,
    io::{read_json, write_json},
};
use serde_json::{Value, json};
use tempfile::tempdir;

struct FakeProbe {
    host: HostIdentity,
    alive: AtomicBool,
}

impl FakeProbe {
    fn new(host: HostIdentity) -> Self {
        Self {
            host,
            alive: AtomicBool::new(true),
        }
    }
}

impl HostProbe for FakeProbe {
    fn validate(&self, value: &Value) -> Option<HostIdentity> {
        (value.get("pid").and_then(Value::as_u64) == Some(u64::from(self.host.pid)))
            .then(|| self.host.clone())
    }

    fn status(&self, _host: &HostIdentity) -> HostStatus {
        if self.alive.load(Ordering::SeqCst) {
            HostStatus::Alive
        } else {
            HostStatus::Dead
        }
    }
}

#[derive(Default)]
struct LanguageState {
    lost: bool,
    popup_unverified: bool,
    applies: u64,
    refreshes: u64,
    streams: Vec<u64>,
}

#[derive(Clone)]
struct LanguageHandle(Arc<Mutex<LanguageState>>);

impl LanguageHandle {
    fn new() -> Self {
        Self(Arc::new(Mutex::new(LanguageState::default())))
    }

    fn set_lost(&self, lost: bool) {
        self.0.lock().unwrap().lost = lost;
    }

    fn set_streams(&self, streams: Vec<u64>) {
        self.0.lock().unwrap().streams = streams;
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
        let mut state = self.0.lock().unwrap();
        state.applies += 1;
        if state.lost {
            LanguageOutcome::unavailable("language-session-lost")
        } else {
            LanguageOutcome::ready()
        }
    }

    fn refresh(&mut self, _mode: &str, _generation: u64, _mapping: &Mapping) -> LanguageOutcome {
        let mut state = self.0.lock().unwrap();
        state.refreshes += 1;
        if state.lost {
            LanguageOutcome::unavailable("language-session-lost")
        } else {
            LanguageOutcome::ready()
        }
    }

    fn lost(&self) -> bool {
        self.0.lock().unwrap().lost
    }

    fn popup_streams(&self) -> Vec<u64> {
        self.0.lock().unwrap().streams.clone()
    }

    fn typed_popup_supported(&self) -> bool {
        !self.0.lock().unwrap().popup_unverified
    }

    fn close(&mut self) -> bool {
        true
    }
}

struct PopupState {
    phase: String,
    applies: u64,
    refreshes: u64,
    closes: u64,
    lost_calls: u64,
    on_writes: u64,
    fail_apply: bool,
    fail_restore: bool,
    close_failures: u32,
    discoveries: u64,
    discovery_pending: bool,
    last_streams: Vec<u64>,
}

#[derive(Clone)]
struct PopupHandle(Arc<Mutex<PopupState>>);

impl PopupHandle {
    fn new() -> Self {
        Self(Arc::new(Mutex::new(PopupState {
            phase: "idle".into(),
            applies: 0,
            refreshes: 0,
            closes: 0,
            lost_calls: 0,
            on_writes: 0,
            fail_apply: false,
            fail_restore: false,
            close_failures: 0,
            discoveries: 0,
            discovery_pending: false,
            last_streams: Vec::new(),
        })))
    }

    fn set_fail_restore(&self, fail: bool) {
        self.0.lock().unwrap().fail_restore = fail;
    }

    fn set_close_failures(&self, count: u32) {
        self.0.lock().unwrap().close_failures = count;
    }

    fn set_discovery_pending(&self, pending: bool) {
        self.0.lock().unwrap().discovery_pending = pending;
    }

    fn state(&self) -> std::sync::MutexGuard<'_, PopupState> {
        self.0.lock().unwrap()
    }

    fn apply_locked(state: &mut PopupState, mode: &str) {
        if mode == "on" {
            if state.fail_apply || state.phase == "failed-restore-required" {
                return;
            }
            state.phase = "applied".into();
            state.on_writes += 1;
        } else if mode == "off" {
            if state.fail_restore {
                state.phase = "failed-restore-required".into();
            } else {
                state.phase = "off".into();
            }
        }
    }

    fn outcome(state: &PopupState, mode: &str) -> PopupOutcome {
        let ready = match mode {
            "on" => state.phase == "applied",
            "off" => matches!(state.phase.as_str(), "off" | "closed" | "failed-restored"),
            _ => true,
        };
        let failed = state.phase.starts_with("failed");
        PopupOutcome {
            ready,
            error: if failed {
                format!("popup-{}", state.phase)
            } else {
                String::new()
            },
            phase: state.phase.clone(),
            restore_unknown: state.phase == "failed-restore-required",
            diag: json!({
                "backend": "fake",
                "phase": state.phase,
                "written": if state.phase == "applied" { 2 } else { 0 },
                "skipped": 0,
                "reasons": {},
                "error": if failed { "failed" } else { "" },
            }),
        }
    }
}

impl PopupPort for PopupHandle {
    fn apply(&mut self, mode: &str, _host: &HostIdentity, _generation: u64) -> PopupOutcome {
        let mut state = self.0.lock().unwrap();
        state.applies += 1;
        Self::apply_locked(&mut state, mode);
        Self::outcome(&state, mode)
    }

    fn refresh(&mut self, mode: &str, _host: &HostIdentity, _generation: u64) -> PopupOutcome {
        let mut state = self.0.lock().unwrap();
        state.refreshes += 1;
        if (mode == "on" && state.phase == "off")
            || (mode == "off" && state.phase == "failed-restore-required")
        {
            Self::apply_locked(&mut state, mode);
        }
        Self::outcome(&state, mode)
    }

    fn status(&self, mode: &str) -> PopupOutcome {
        let state = self.0.lock().unwrap();
        Self::outcome(&state, mode)
    }

    fn close(&mut self) -> bool {
        let mut state = self.0.lock().unwrap();
        state.closes += 1;
        if state.close_failures > 0 {
            state.close_failures -= 1;
            state.phase = "failed-restore-required".into();
            return false;
        }
        state.phase = "closed".into();
        true
    }

    fn session_lost(&mut self, host_alive: bool) -> bool {
        let mut state = self.0.lock().unwrap();
        state.lost_calls += 1;
        if !host_alive {
            state.phase = "closed".into();
            return true;
        }
        if state.fail_restore {
            state.phase = "session-lost".into();
            false
        } else {
            state.phase = "off".into();
            true
        }
    }

    fn needs_restore(&self) -> bool {
        matches!(
            self.0.lock().unwrap().phase.as_str(),
            "applied" | "failed-restore-required" | "session-lost"
        )
    }

    fn diagnostics(&self) -> Value {
        let state = self.0.lock().unwrap();
        let failed = state.phase.starts_with("failed");
        if state.phase == "session-lost" {
            return json!({"backend": "fake", "phase": state.phase,
                          "error": "popup-agent-not-attached", "restore_unknown": true});
        }
        json!({
            "backend": "fake",
            "phase": state.phase,
            "written": if state.phase == "applied" { 2 } else { 0 },
            "skipped": 0,
            "reasons": {},
            "error": if failed { "failed" } else { "" },
        })
    }

    fn discover(&mut self, _host: &HostIdentity, streams: &[u64]) -> DiscoveryOutcome {
        let mut state = self.0.lock().unwrap();
        state.discoveries += 1;
        state.last_streams = streams.to_vec();
        let pending = state.discovery_pending;
        DiscoveryOutcome {
            available: true,
            pending,
            rows_pending: false,
            error: String::new(),
            diag: json!({
                "backend": "fake",
                "available": true,
                "pending": pending,
                "rows_pending": false,
                "visible_streams": streams.len(),
                "rows": if pending { 0 } else { 2 },
            }),
        }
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
        "request_id": format!("e37c-{mode}-{generation}"),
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

fn start(
    root: &Path,
) -> (
    HostConfig,
    Arc<FakeProbe>,
    LanguageHandle,
    PopupHandle,
    HostIdentity,
) {
    let dict = root.join("engine_dict");
    fs::create_dir_all(&dict).unwrap();
    fs::write(dict.join("extra_overrides.json"), b"{}").unwrap();
    let host = host_identity();
    let probe = Arc::new(FakeProbe::new(host.clone()));
    let language = LanguageHandle::new();
    let popup = PopupHandle::new();
    let config = HostConfig::new(root, Some(dict));
    (config, probe, language, popup, host)
}

#[test]
fn popup_applies_after_language_and_duplicate_request_is_idempotent() {
    let folder = tempdir().unwrap();
    let root = folder.path().join("data");
    let (config, probe, language, popup, host) = start(&root);
    let paths = config.paths.clone();
    let guarded = GuardHost::new_with_popup(
        config,
        probe,
        Box::new(language),
        Some(Box::new(popup.clone())),
    )
    .unwrap();
    let handle = thread::spawn(move || guarded.run());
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
    let status = read_json(&paths.status).unwrap().unwrap();
    assert_eq!(status["phase"], "language-applied");
    assert_eq!(status["popup_diag"]["phase"], "applied");
    let applies = popup.state().applies;
    assert_eq!(applies, 1);

    write_json(&paths.request, &request(&host, "on", 1)).unwrap();
    thread::sleep(Duration::from_millis(300));
    assert_eq!(popup.state().applies, applies);

    write_json(&paths.request, &request(&host, "off", 2)).unwrap();
    wait_until(
        || {
            read_json(&paths.status)
                .ok()
                .flatten()
                .is_some_and(|value| value["mode"] == "off" && value["applied_gen"] == 2)
        },
        Duration::from_secs(5),
    );
    let status = read_json(&paths.status).unwrap().unwrap();
    assert_eq!(status["popup_diag"]["phase"], "off");

    fs::write(&paths.stop_flag, b"1").unwrap();
    assert_eq!(handle.join().unwrap().code, 0);
    assert!(!paths.lock.exists());
}

#[test]
fn unverified_popup_does_not_write_or_keep_the_guard_running() {
    let folder = tempdir().unwrap();
    let (config, probe, language, popup, host) = start(folder.path());
    language.0.lock().unwrap().popup_unverified = true;
    let paths = config.paths.clone();
    let guarded = GuardHost::new_with_popup(
        config,
        probe,
        Box::new(language),
        Some(Box::new(popup.clone())),
    )
    .unwrap();
    let handle = thread::spawn(move || guarded.run());
    wait_for(&paths.status, Duration::from_secs(3));

    write_json(&paths.request, &request(&host, "on", 1)).unwrap();
    wait_until(
        || {
            read_json(&paths.status)
                .ok()
                .flatten()
                .is_some_and(|value| value["applied_gen"] == 1)
        },
        Duration::from_secs(5),
    );
    let status = read_json(&paths.status).unwrap().unwrap();
    assert_eq!(status["popup_diag"]["phase"], "unsupported");
    assert_eq!(status["popup_error"], "popup-layout-unverified");
    fs::write(&paths.stop_flag, b"1").unwrap();
    assert_eq!(handle.join().unwrap().code, 0);
    assert_eq!(popup.state().applies, 0);
    assert!(!paths.lock.exists());
}

#[test]
fn restore_failure_keeps_failed_state_and_rejects_on() {
    let folder = tempdir().unwrap();
    let root = folder.path().join("data");
    let (config, probe, language, popup, host) = start(&root);
    popup.set_fail_restore(true);
    let paths = config.paths.clone();
    let guarded = GuardHost::new_with_popup(
        config,
        probe,
        Box::new(language),
        Some(Box::new(popup.clone())),
    )
    .unwrap();
    let handle = thread::spawn(move || guarded.run());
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
    let writes_before = popup.state().on_writes;

    write_json(&paths.request, &request(&host, "off", 2)).unwrap();
    wait_until(
        || {
            read_json(&paths.status)
                .ok()
                .flatten()
                .is_some_and(|value| {
                    value["phase"] == "failed-restore-required" && value["language_ready"] == false
                })
        },
        Duration::from_secs(5),
    );
    let status = read_json(&paths.status).unwrap().unwrap();
    assert_eq!(status["popup_restore_unknown"], true);
    assert!(
        status["popup_error"]
            .as_str()
            .is_some_and(|error| error.contains("failed"))
    );

    write_json(&paths.request, &request(&host, "on", 3)).unwrap();
    thread::sleep(Duration::from_millis(300));
    let state = popup.state();
    assert_eq!(state.phase, "failed-restore-required");
    assert_eq!(state.on_writes, writes_before);
    drop(state);

    popup.set_fail_restore(false);
    write_json(&paths.request, &request(&host, "off", 4)).unwrap();
    wait_until(
        || {
            read_json(&paths.status)
                .ok()
                .flatten()
                .is_some_and(|value| value["language_ready"] == true)
        },
        Duration::from_secs(5),
    );
    assert_eq!(popup.state().phase, "off");

    fs::write(&paths.stop_flag, b"1").unwrap();
    assert_eq!(handle.join().unwrap().code, 0);
}

#[test]
fn language_loss_restores_popup_and_reconnect_reapplies() {
    let folder = tempdir().unwrap();
    let root = folder.path().join("data");
    let (config, probe, language, popup, host) = start(&root);
    let paths = config.paths.clone();
    let guarded = GuardHost::new_with_popup(
        config,
        probe,
        Box::new(language.clone()),
        Some(Box::new(popup.clone())),
    )
    .unwrap();
    let handle = thread::spawn(move || guarded.run());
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
                    value["language_ready"] == false && value["popup_diag"]["phase"] == "off"
                })
        },
        Duration::from_secs(5),
    );
    let status = read_json(&paths.status).unwrap().unwrap();
    assert!(status["popup_error"] == "");
    assert!(popup.state().lost_calls >= 1);

    language.set_lost(false);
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

#[test]
fn lost_agent_reports_pending_popup_restore_until_off_completes() {
    let folder = tempdir().unwrap();
    let root = folder.path().join("data");
    let (config, probe, language, popup, host) = start(&root);
    let paths = config.paths.clone();
    let guarded = GuardHost::new_with_popup(
        config,
        probe,
        Box::new(language.clone()),
        Some(Box::new(popup.clone())),
    )
    .unwrap();
    let handle = thread::spawn(move || guarded.run());
    wait_for(&paths.status, Duration::from_secs(3));

    write_json(&paths.request, &request(&host, "on", 1)).unwrap();
    wait_until(
        || {
            read_json(&paths.status)
                .ok()
                .flatten()
                .is_some_and(|status| status["applied_gen"] == 1)
        },
        Duration::from_secs(5),
    );
    popup.set_fail_restore(true);
    language.set_lost(true);
    wait_until(
        || {
            read_json(&paths.status)
                .ok()
                .flatten()
                .is_some_and(|status| status["popup_diag"]["phase"] == "session-lost")
        },
        Duration::from_secs(5),
    );
    let pending = read_json(&paths.status).unwrap().unwrap();

    popup.set_fail_restore(false);
    language.set_lost(false);
    write_json(&paths.request, &request(&host, "off", 2)).unwrap();
    wait_until(
        || {
            read_json(&paths.status)
                .ok()
                .flatten()
                .is_some_and(|status| status["applied_gen"] == 2)
        },
        Duration::from_secs(5),
    );
    let restored = read_json(&paths.status).unwrap().unwrap();
    fs::write(&paths.stop_flag, b"1").unwrap();
    assert_eq!(handle.join().unwrap().code, 0);

    assert_eq!(pending["popup_error"], "popup-agent-not-attached");
    assert_eq!(pending["popup_restore_unknown"], true);
    assert_eq!(restored["popup_restore_unknown"], false);
}

#[test]
fn discovery_runs_while_off_with_language_streams_and_reports_pending() {
    let folder = tempdir().unwrap();
    let root = folder.path().join("data");
    let (config, probe, language, popup, host) = start(&root);
    language.set_streams(vec![0x1000, 0x1008]);
    popup.set_discovery_pending(true);
    let paths = config.paths.clone();
    let guarded = GuardHost::new_with_popup(
        config,
        probe,
        Box::new(language),
        Some(Box::new(popup.clone())),
    )
    .unwrap();
    let handle = thread::spawn(move || guarded.run());
    wait_for(&paths.status, Duration::from_secs(3));

    write_json(&paths.request, &request(&host, "off", 1)).unwrap();
    wait_until(
        || {
            read_json(&paths.status)
                .ok()
                .flatten()
                .is_some_and(|value| {
                    value["discovery_diag"]["available"] == true
                        && value["discovery_diag"]["visible_streams"] == 2
                })
        },
        Duration::from_secs(5),
    );
    let status = read_json(&paths.status).unwrap().unwrap();
    assert_eq!(status["rows_pending"], false);
    assert_eq!(status["background_discovery_pending"], true);
    assert_eq!(status["discovery_diag"]["pending"], true);
    let applies = popup.state().applies;
    let writes = popup.state().on_writes;
    assert_eq!(popup.state().last_streams, vec![0x1000, 0x1008]);
    assert!(popup.state().discoveries >= 1);
    assert_eq!(popup.state().applies, applies);
    assert_eq!(popup.state().on_writes, writes);

    popup.set_discovery_pending(false);
    wait_until(
        || {
            read_json(&paths.status)
                .ok()
                .flatten()
                .is_some_and(|value| {
                    value["discovery_diag"]["pending"] == false
                        && value["rows_pending"] == false
                        && value["background_discovery_pending"] == false
                })
        },
        Duration::from_secs(5),
    );

    fs::write(&paths.stop_flag, b"1").unwrap();
    assert_eq!(handle.join().unwrap().code, 0);
    assert!(!paths.lock.exists());
}

#[test]
fn shutdown_retries_popup_close_until_released() {
    let folder = tempdir().unwrap();
    let root = folder.path().join("data");
    let (config, probe, language, popup, _host) = start(&root);
    popup.set_close_failures(1);
    let paths = config.paths.clone();
    let guarded = GuardHost::new_with_popup(
        config,
        probe,
        Box::new(language),
        Some(Box::new(popup.clone())),
    )
    .unwrap();
    let handle = thread::spawn(move || guarded.run());
    wait_for(&paths.status, Duration::from_secs(3));

    fs::write(&paths.stop_flag, b"1").unwrap();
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
    assert!(popup.state().closes >= 2);
    assert!(!paths.lock.exists());
}
