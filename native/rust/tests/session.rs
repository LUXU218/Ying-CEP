use aelocalizer_core::session::{
    ChannelPhase, EngineOperation, EngineSession, HostIdentity, LanguageMode, RuntimeReceipt,
};

fn host(pid: u32) -> HostIdentity {
    HostIdentity::new(pid, 1, "C:/Adobe/AfterFX.exe").unwrap()
}

#[test]
fn accepts_only_the_current_host_and_generation() {
    let mut session = EngineSession::default();
    session.request_language(true, 1000);
    let target = host(220);
    let command = session.language_command(target.clone(), true, 1000);
    assert_eq!(command.generation, 1001);
    let mut receipt = RuntimeReceipt {
        host: Some(host(221)),
        mode: Some(LanguageMode::On),
        acknowledgement: Some(command.generation),
        revision: Some(command.generation),
        applied: Some(command.generation),
        ready: true,
    };
    assert_eq!(
        session.language_phase(true, &receipt, true, true),
        ChannelPhase::WaitingReceipt
    );
    receipt.host = Some(target);
    receipt.ready = false;
    assert_eq!(
        session.language_phase(true, &receipt, true, true),
        ChannelPhase::Acknowledged
    );
    receipt.ready = true;
    assert_eq!(
        session.language_phase(true, &receipt, true, true),
        ChannelPhase::Applied
    );
    session.refresh_language(1000);
    assert_eq!(
        session.language_phase(true, &receipt, true, true),
        ChannelPhase::WaitingReceipt
    );
}

#[test]
fn effect_confirmation_and_stop_status_follow_current_intent() {
    let mut session = EngineSession::default();
    let effect = host(400);
    let generation = session.request_effect(true);
    session.record_effect_result(generation, effect.clone(), true);
    assert_eq!(
        session.effect_phase(true, true, true, Some(&effect)),
        ChannelPhase::Ready
    );
    assert_eq!(
        session.effect_phase(true, true, true, Some(&host(401))),
        ChannelPhase::WaitingReceipt
    );
    session.request_effect(false);
    assert_eq!(
        session.effect_phase(false, true, true, Some(&effect)),
        ChannelPhase::WaitingReceipt
    );
    session.begin(EngineOperation::Stopping);
    assert_eq!(session.stop_status(), "正在停止引擎");
    session.finish(Some(false));
    assert_eq!(session.stop_status(), "未确认引擎已停止");
    session.finish(Some(true));
    assert_eq!(session.stop_status(), "引擎已停止");
}
