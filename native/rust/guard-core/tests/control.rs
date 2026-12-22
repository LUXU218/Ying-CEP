use std::{
    collections::HashSet,
    sync::{Arc, Mutex},
};

use aelocalizer_guard_core::control::{ControlState, PROTOCOL};
use aelocalizer_guard_core::identity::{HostIdentity, HostProbe, HostStatus, normalize_image};
use serde_json::{Value, json};

struct FakeProbe {
    hosts: Mutex<HashSet<(u32, u64, String)>>,
    unknown: Mutex<HashSet<(u32, u64, String)>>,
}

impl FakeProbe {
    fn new(hosts: &[HostIdentity]) -> Self {
        Self {
            hosts: Mutex::new(hosts.iter().map(Self::key).collect()),
            unknown: Mutex::new(HashSet::new()),
        }
    }

    fn key(host: &HostIdentity) -> (u32, u64, String) {
        (host.pid, host.ctime, host.image.clone())
    }

    fn dead(&self, host: &HostIdentity) {
        self.hosts.lock().unwrap().remove(&Self::key(host));
    }

    fn unknown(&self, host: &HostIdentity) {
        self.unknown.lock().unwrap().insert(Self::key(host));
    }
}

impl HostProbe for FakeProbe {
    fn validate(&self, value: &Value) -> Option<HostIdentity> {
        let object = value.as_object()?;
        let pid = object.get("pid")?.as_u64()?;
        let ctime = object.get("ctime")?.as_u64()?;
        let image = object.get("image")?.as_str()?;
        if pid == 0 || ctime == 0 || image.is_empty() || pid > u32::MAX as u64 {
            return None;
        }
        let host = HostIdentity {
            pid: pid as u32,
            ctime,
            image: normalize_image(image),
        };
        self.hosts
            .lock()
            .unwrap()
            .contains(&Self::key(&host))
            .then_some(host)
    }

    fn status(&self, host: &HostIdentity) -> HostStatus {
        let key = Self::key(host);
        if self.unknown.lock().unwrap().contains(&key) {
            return HostStatus::Unknown;
        }
        if self.hosts.lock().unwrap().contains(&key) {
            HostStatus::Alive
        } else {
            HostStatus::Dead
        }
    }
}

fn host(pid: u32, ctime: u64) -> HostIdentity {
    HostIdentity {
        pid,
        ctime,
        image: normalize_image("C:\\AE\\AfterFX.exe"),
    }
}

fn host_json(host: &HostIdentity) -> Value {
    json!({"pid": host.pid, "ctime": host.ctime, "image": "C:\\AE\\AfterFX.exe"})
}

fn request(generation: u64, host: &HostIdentity, mode: &str) -> Value {
    json!({
        "protocol": PROTOCOL,
        "gen": generation,
        "request_id": format!("r{generation}"),
        "host": host_json(host),
        "mode": mode,
    })
}

fn state(probe: &Arc<FakeProbe>) -> ControlState {
    ControlState::new(probe.clone())
}

#[test]
fn title_only_request_keeps_language_off_and_requires_a_new_generation_to_toggle() {
    let target = host(7, 111);
    let probe = Arc::new(FakeProbe::new(std::slice::from_ref(&target)));
    let mut control = state(&probe);
    let mut title_only = request(1, &target, "on");
    title_only["channels"] = json!({"language": false, "title": true});
    assert!(control.handle(&title_only).accepted);
    assert_eq!(control.title_mode(), "on");
    assert_eq!(control.language_mode(), "off");
    assert_eq!(
        control.status(10, 20, true)["channels"],
        json!({"language": false, "title": true})
    );

    let mut language_only = title_only.clone();
    language_only["channels"] = json!({"language": true, "title": false});
    assert_eq!(
        control.handle(&language_only).error,
        Some("same-gen-channels")
    );
    assert_eq!(control.language_mode(), "off");
    language_only["gen"] = json!(2);
    assert!(control.handle(&language_only).accepted);
    assert_eq!(control.title_mode(), "off");
    assert_eq!(control.language_mode(), "on");
}

#[test]
fn forged_or_wrong_host_is_rejected_without_committing_generation() {
    let h1 = host(1, 111);
    let probe = Arc::new(FakeProbe::new(std::slice::from_ref(&h1)));
    let mut state = state(&probe);

    let outcome = state.handle(&request(
        5,
        &HostIdentity {
            pid: 9,
            ..h1.clone()
        },
        "on",
    ));
    assert!(!outcome.accepted);
    assert_eq!(outcome.error, Some("host"));
    assert_eq!(state.last_gen, 0);
    assert_eq!(state.mode, "off");

    let outcome = state.handle(&request(5, &h1, "on"));
    assert!(outcome.accepted);
    assert_eq!(state.last_gen, 5);
    assert_eq!(state.state, "control-acked");
    let status = state.status(1, 1, true);
    assert_eq!(status["language_ready"], json!(false));
    assert_eq!(status["rows_pending"], json!(false));
    assert_eq!(status["background_discovery_pending"], json!(false));
    assert_eq!(status["ack_gen"], json!(5));
    assert_eq!(status["protocol"], json!(PROTOCOL));
}

#[test]
fn diagnostics_are_synced_to_status() {
    let probe = Arc::new(FakeProbe::new(&[]));
    let mut state = state(&probe);
    state.sync_language_diag(&json!({
        "rows_pending": true,
        "background_discovery_pending": true,
        "draw_error": "draw-x",
        "map_error": "map-x",
        "popup_reasons": {"capacity": 2},
        "popup_unsupported": 3,
    }));
    let status = state.status(1, 1, true);
    assert_eq!(status["rows_pending"], json!(true));
    assert_eq!(status["background_discovery_pending"], json!(true));
    assert_eq!(status["draw_error"], json!("draw-x"));
    assert_eq!(status["map_error"], json!("map-x"));
    assert_eq!(status["popup_reasons"]["capacity"], json!(2));
    assert_eq!(status["popup_unsupported"], json!(3));
    assert_eq!(status["language_ready"], json!(false));
}

#[test]
fn stale_generation_does_not_change_mode() {
    let h1 = host(1, 111);
    let probe = Arc::new(FakeProbe::new(std::slice::from_ref(&h1)));
    let mut state = state(&probe);
    assert!(state.handle(&request(5, &h1, "on")).accepted);
    let outcome = state.handle(&request(4, &h1, "off"));
    assert!(!outcome.accepted);
    assert_eq!(outcome.error, Some("stale-gen"));
    assert_eq!(state.mode, "on");
}

#[test]
fn live_other_host_is_busy_but_dead_host_can_be_replaced() {
    let h1 = host(1, 111);
    let h2 = host(2, 222);
    let probe = Arc::new(FakeProbe::new(&[h1.clone(), h2.clone()]));
    let mut state = state(&probe);
    assert!(state.handle(&request(5, &h1, "on")).accepted);

    let outcome = state.handle(&request(6, &h2, "off"));
    assert!(!outcome.accepted);
    assert_eq!(outcome.error, Some("host-busy"));
    assert_eq!(state.mode, "on");

    probe.dead(&h1);
    let outcome = state.handle(&request(7, &h2, "off"));
    assert!(outcome.accepted);
    assert_eq!(state.host.as_ref().map(|host| host.pid), Some(2));
    assert!(!state.session_lost);
}

#[test]
fn unknown_old_host_does_not_authorize_replacement() {
    let h1 = host(1, 111);
    let h2 = host(2, 222);
    let probe = Arc::new(FakeProbe::new(&[h1.clone(), h2.clone()]));
    let mut state = state(&probe);
    assert!(state.handle(&request(5, &h1, "on")).accepted);
    probe.unknown(&h1);
    let outcome = state.handle(&request(6, &h2, "off"));
    assert!(!outcome.accepted);
    assert_eq!(outcome.error, Some("host-unknown"));
    assert_eq!(state.session, ControlState::host_key(&h1));
}

#[test]
fn stop_needs_no_live_host() {
    let probe = Arc::new(FakeProbe::new(&[]));
    let mut state = state(&probe);
    let outcome = state.handle(&json!({
        "protocol": PROTOCOL,
        "gen": 1,
        "request_id": "s",
        "mode": "stop",
        "host": {"pid": 9, "ctime": 9, "image": "AfterFX.exe"},
    }));
    assert!(outcome.accepted);
    assert!(outcome.stop_requested);
    assert_eq!(state.state, "stopped");
}

#[test]
fn idempotent_ack_and_same_generation_mode_conflict() {
    let h1 = host(1, 111);
    let probe = Arc::new(FakeProbe::new(std::slice::from_ref(&h1)));
    let mut state = state(&probe);
    assert!(state.handle(&request(5, &h1, "on")).accepted);
    state.language_ready = true;
    let again = state.handle(&request(5, &h1, "on"));
    assert!(again.accepted);
    assert!(!again.stop_requested);
    assert!(state.idempotent);
    assert!(
        state.language_ready,
        "idempotent ack must not clear readiness"
    );

    let conflict = state.handle(&request(5, &h1, "off"));
    assert!(!conflict.accepted);
    assert_eq!(conflict.error, Some("same-gen-mode"));
}

#[test]
fn dead_session_is_marked_lost() {
    let h1 = host(1, 111);
    let probe = Arc::new(FakeProbe::new(std::slice::from_ref(&h1)));
    let mut state = state(&probe);
    assert!(state.handle(&request(5, &h1, "on")).accepted);
    state.language_ready = true;
    state.pending = true;
    probe.dead(&h1);
    state.mark_session_lost();
    assert!(state.session_lost);
    assert_eq!(state.mode, "off");
    assert_eq!(state.state, "session-lost");
    assert_eq!(state.error, "host-exited");
    assert!(!state.language_ready);
    assert!(!state.pending);
}

#[test]
fn malformed_requests_do_not_mutate_state() {
    let probe = Arc::new(FakeProbe::new(&[]));
    let mut state = state(&probe);
    for request in [
        json!(null),
        json!({"protocol": "wrong", "mode": "on", "gen": 1}),
        json!({"protocol": PROTOCOL, "mode": "bad", "gen": 1}),
        json!({"protocol": PROTOCOL, "mode": "on", "gen": 0}),
        json!({"protocol": PROTOCOL, "mode": "on", "gen": 1.0}),
        json!({"protocol": PROTOCOL, "mode": "on", "gen": "1"}),
        json!({"protocol": PROTOCOL, "mode": "on", "gen": 1, "host": null}),
    ] {
        let before = (state.last_gen, state.mode.clone(), state.state.clone());
        assert!(!state.handle(&request).accepted);
        assert_eq!(
            (state.last_gen, state.mode.clone(), state.state.clone()),
            before
        );
    }
}
