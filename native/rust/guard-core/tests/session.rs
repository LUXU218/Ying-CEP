use aelocalizer_guard_core::session::{
    BackgroundSession, EngineOperation, EngineSessionState, background_ready, host_identity,
};
use serde_json::{Value, json};

fn host() -> Value {
    json!({"pid": 8, "ctime": 19, "image": r"C:\QA\AfterFX.exe"})
}

fn identity() -> (u32, u64, String) {
    host_identity(&host()).unwrap()
}

fn receipt(generation: u64) -> Value {
    json!({
        "host": host(),
        "mode": "on",
        "gen": generation,
        "ack_gen": generation,
        "applied_gen": generation,
        "language_ready": true,
    })
}

#[test]
fn host_identity_requires_exact_integer_fields_and_normalizes_image() {
    assert_eq!(
        host_identity(&json!({
            "pid": 8,
            "ctime": 19,
            "image": "C:/QA/AfterFX.exe"
        })),
        Some((8, 19, r"c:\qa\afterfx.exe".to_owned()))
    );
    for invalid in [
        json!(null),
        json!({"pid": 0, "ctime": 19, "image": "C:\\QA\\AfterFX.exe"}),
        json!({"pid": 8, "ctime": 0, "image": "C:\\QA\\AfterFX.exe"}),
        json!({"pid": true, "ctime": 19, "image": "C:\\QA\\AfterFX.exe"}),
        json!({"pid": 8, "ctime": 19, "image": ""}),
    ] {
        assert_eq!(host_identity(&invalid), None);
    }
}

#[test]
fn language_control_separates_request_acknowledgement_and_application() {
    let mut state = EngineSessionState::default();
    state.request_language(true, 70);
    let command = state.language_command(identity(), true, 80).unwrap();
    let receipt = receipt(command.generation);
    let phase =
        |receipt: &Value, confirmed: bool| state.language_phase(true, receipt, true, confirmed);
    assert_eq!(phase(&receipt, false), "waiting-receipt");
    assert_eq!(
        phase(
            &json!({
                "host": {"pid": 8, "ctime": 20, "image": r"C:\QA\AfterFX.exe"},
                "mode": "on",
                "gen": command.generation,
                "ack_gen": command.generation,
                "applied_gen": command.generation,
                "language_ready": true,
            }),
            true
        ),
        "waiting-receipt"
    );
    let with = |key: &str, value: Value| {
        let mut receipt = receipt.clone();
        receipt[key] = value;
        receipt
    };
    assert_eq!(phase(&with("ack_gen", json!(79)), true), "waiting-receipt");
    assert_eq!(phase(&with("applied_gen", json!(79)), true), "acknowledged");
    assert_eq!(
        phase(&with("language_ready", json!(false)), true),
        "acknowledged"
    );
    assert_eq!(phase(&receipt, true), "applied");

    state.request_language(false, 81);
    assert_eq!(
        state.language_phase(false, &receipt, true, true),
        "waiting-receipt"
    );
}

#[test]
fn reopening_background_reuses_the_existing_language_command() {
    let mut state = EngineSessionState::default();
    let session = BackgroundSession {
        generation: 12,
        host_pid: 8,
        host_ctime: 19,
        host_image: r"c:\qa\afterfx.exe".to_owned(),
    };
    state.resume_background(Some(session));
    assert_eq!(state.channels(false, true), [false, true, true]);
    assert_eq!(
        state.language_command(identity(), true, 80),
        state.sent_language_command
    );
    assert_eq!(state.language_generation, 12);
    assert_eq!(
        state.language_command((8, 20, identity().2), true, 81),
        Some(aelocalizer_guard_core::session::LanguageCommand {
            host: (8, 20, identity().2),
            mode: "on".to_owned(),
            generation: 81,
        })
    );
    assert_eq!(state.language_generation, 81);
    assert!(state.sent_language_command.is_none());
}

#[test]
fn effect_receipts_are_scoped_to_host_and_generation() {
    let mut state = EngineSessionState::default();
    let generation = state.request_effect(true);
    assert_eq!(
        state.effect_phase(true, true, true, Some(&identity())),
        "waiting-receipt"
    );
    state.effect_receipt = Some((generation, identity(), true));
    assert_eq!(
        state.effect_phase(true, true, true, Some(&identity())),
        "ready"
    );
    assert_eq!(
        state.effect_phase(true, true, true, Some(&(8, 20, identity().2))),
        "waiting-receipt"
    );
    state.request_effect(false);
    state.request_effect(true);
    assert_eq!(
        state.effect_phase(true, true, true, Some(&identity())),
        "waiting-receipt"
    );
}

#[test]
fn unsupported_effect_status_is_scoped_to_host_and_generation() {
    let mut state = EngineSessionState::default();
    let generation = state.request_effect(true);
    state.effect_unsupported = Some((generation, identity()));
    assert_eq!(
        state.effect_phase(true, true, true, Some(&identity())),
        "unsupported"
    );
    assert_eq!(
        state.effect_phase(true, true, false, Some(&identity())),
        "waiting-receipt"
    );
    assert_eq!(
        state.effect_phase(true, true, true, Some(&(8, 20, identity().2))),
        "waiting-receipt"
    );
    state.request_effect(false);
    state.request_effect(true);
    assert_eq!(
        state.effect_phase(true, true, true, Some(&identity())),
        "waiting-receipt"
    );
}

#[test]
fn operation_and_background_ready_states_match_receipts() {
    let mut state = EngineSessionState::default();
    assert!(!state.busy());
    state.begin(EngineOperation::Stopping);
    assert!(state.busy());
    assert_eq!(state.stop_status(), "正在停止引擎");
    state.finish(Some(false));
    assert_eq!(state.stop_status(), "未确认引擎已停止");
    state.finish(Some(true));
    assert_eq!(state.stop_status(), "引擎已停止");

    let applied = receipt(80);
    let command = aelocalizer_guard_core::session::LanguageCommand {
        host: identity(),
        mode: "on".to_owned(),
        generation: 80,
    };
    assert!(background_ready(
        &applied,
        true,
        true,
        false,
        true,
        true,
        Some(&command)
    ));
    assert!(!background_ready(
        &applied,
        false,
        true,
        false,
        true,
        true,
        Some(&command)
    ));
    assert!(background_ready(
        &json!({}),
        true,
        true,
        true,
        false,
        false,
        None
    ));
}
