use std::{env, path::Path};

use aelocalizer_frida_host::{Host, HostConfig, HostEvent};
use aelocalizer_guard_core::identity::process_identity;
use aelocalizer_guard_core::mapping::Mapping as GuardMapping;
use aelocalizer_guard_core::{HostProbe, ProductionProbe};
use aelocalizer_guard_host::{FridaGuardLanguage, HostConfig as GuardHostConfig, LanguagePort};
use aelocalizer_guard_profile::{derive_production, render_agent};
use serde_json::{Map, json};

fn ae_pid() -> Option<u32> {
    env::var("AELOC_AE_PID")
        .ok()
        .and_then(|value| value.parse::<u32>().ok())
}

#[test]
fn live_ae_read_only_connect_repeat_and_release() {
    let Some(pid) = ae_pid() else {
        eprintln!("skip: set AELOC_AE_PID to the running AfterFX.exe process");
        return;
    };
    let identity = process_identity(pid)
        .expect("query AE identity")
        .expect("AE process must be alive");
    assert!(
        identity.image.to_ascii_lowercase().ends_with("afterfx.exe"),
        "target is not AfterFX.exe: {}",
        identity.image
    );
    let support = Path::new(&identity.image)
        .parent()
        .expect("AE image directory");
    assert!(
        support.join("AfterFXLib.dll").is_file(),
        "AfterFXLib.dll missing beside {}",
        identity.image
    );
    let probe = ProductionProbe;
    let good_host = json!({
        "pid": identity.pid,
        "ctime": identity.ctime.to_string(),
        "image": identity.image,
    });
    assert!(
        probe.validate(&good_host).is_some(),
        "real AE identity must validate"
    );
    let mut wrong_ctime = good_host.clone();
    wrong_ctime["ctime"] = json!((identity.ctime + 1).to_string());
    assert!(
        probe.validate(&wrong_ctime).is_none(),
        "changed ctime must be rejected"
    );
    let mut wrong_image = good_host.clone();
    wrong_image["image"] = json!(r"C:\Windows\System32\notepad.exe");
    assert!(
        probe.validate(&wrong_image).is_none(),
        "non-AE image must be rejected"
    );
    let mut wrong_pid = good_host.clone();
    wrong_pid["pid"] = json!(0);
    assert!(
        probe.validate(&wrong_pid).is_none(),
        "missing pid must be rejected"
    );
    println!(
        "real AE identity validated: pid={} ctime={} image={}",
        identity.pid, identity.ctime, identity.image
    );

    let folder = tempfile::tempdir().expect("temp data root");
    let config = GuardHostConfig::new(folder.path(), None);
    let mut language = FridaGuardLanguage::production(&config);
    let mut mapping = GuardMapping::new();
    mapping.insert("Example".to_owned(), json!("示例"));

    let outcome = language.apply("off", &identity, 1, &mapping);
    let diagnostics = language.diagnostics();
    println!("{}", serde_json::to_string_pretty(&diagnostics).unwrap());
    assert!(
        outcome.ready,
        "read-only AE session not ready: {}",
        outcome.error
    );
    assert_eq!(diagnostics["draw"]["pre_hooked"], json!(true));
    assert_eq!(diagnostics["draw"]["post_hooked"], json!(true));
    assert_eq!(diagnostics["draw"]["call_intact"], json!(true));
    assert_eq!(diagnostics["draw"]["on"], json!(false));
    assert_eq!(diagnostics["draw"]["agent"], json!("aeloc-production"));
    assert_eq!(diagnostics["draw"]["phase"], json!("ready"));

    mapping.insert("Radius".to_owned(), json!("半径"));
    let refreshed = language.refresh("off", 2, &mapping);
    let diagnostics = language.diagnostics();
    assert!(refreshed.ready, "setmap on AE failed: {}", refreshed.error);
    assert_eq!(diagnostics["draw"]["map_count"], json!(2));
    assert_eq!(diagnostics["draw"]["map_seq"], json!(2));
    assert_eq!(diagnostics["draw"]["on"], json!(false));

    let observed = language.observe();
    assert!(observed.is_object(), "observe must return an object");
    assert!(language.close(), "first AE session did not release");

    // Reconnect: a closed production session must rebuild profiles instead
    // of reusing the previous agent, while remaining read-only.
    let second = language.apply("off", &identity, 3, &mapping);
    let diagnostics = language.diagnostics();
    assert!(
        second.ready,
        "read-only AE reconnect not ready: {}",
        second.error
    );
    assert_eq!(diagnostics["draw"]["agent"], json!("aeloc-production"));
    assert_eq!(diagnostics["draw"]["on"], json!(false));
    assert!(language.close(), "second AE session did not release");

    // RPC parameter/exception path on the same live AE process. The session
    // stays in mode off; no project or parameter write is requested.
    let profiles = derive_production(&support.join("AfterFXLib.dll"), &support.join("dvaui.dll"))
        .expect("derive production profiles");
    let mut map = Map::new();
    map.insert("Example".to_owned(), json!("示例"));
    let source = render_agent(&profiles, &map).expect("render production agent");
    let direct = Host::spawn(HostConfig {
        command_timeout: std::time::Duration::from_secs(15),
        shutdown_timeout: std::time::Duration::from_secs(10),
        ..HostConfig::default()
    })
    .expect("spawn direct host");
    direct
        .wait_ready(std::time::Duration::from_secs(20))
        .unwrap();
    direct.attach(pid).unwrap();
    direct
        .load_script(source, "ae-production-rpc".to_owned())
        .unwrap();
    assert_eq!(
        direct
            .rpc("ready", &[], std::time::Duration::from_secs(15))
            .unwrap(),
        json!(true)
    );
    assert_eq!(
        direct
            .rpc(
                "mode",
                &[json!(false), json!(7)],
                std::time::Duration::from_secs(5)
            )
            .unwrap(),
        json!(true),
        "mode(off) wire update must be accepted"
    );
    assert_eq!(
        direct
            .rpc(
                "mode",
                &[json!(false), json!("invalid-wire")],
                std::time::Duration::from_secs(5)
            )
            .unwrap(),
        json!(false),
        "mode must reject a non-numeric wire"
    );
    let error = direct
        .rpc(
            "aeloc_missing_method",
            &[],
            std::time::Duration::from_secs(5),
        )
        .expect_err("unknown RPC on live AE must fail");
    assert!(!error.to_string().is_empty());

    // Real-AE transport probe after the production script is unloaded. This
    // verifies send()/RPC timeout/recovery without enabling translation.
    direct.unload_script().unwrap();
    direct
        .load_script(
            r#"
send({ probe: 'aeloc-d3-message', readOnly: true });
rpc.exports = {
  ping: function () { return { ok: true, writable: false }; },
  slow: function () {
    var end = Date.now() + 500;
    while (Date.now() < end) {}
    return 'late';
  }
};
"#
            .to_owned(),
            "ae-d3-transport-probe".to_owned(),
        )
        .unwrap();
    let event = direct
        .wait_for_event(std::time::Duration::from_secs(5), |event| {
            matches!(event, HostEvent::Message(_))
        })
        .expect("real AE script message");
    let HostEvent::Message(message) = event else {
        panic!("unexpected event");
    };
    let envelope: serde_json::Value =
        serde_json::from_str(&message.json).expect("parse real AE script message");
    let payload = envelope.get("payload").unwrap_or(&envelope);
    assert_eq!(payload["probe"], json!("aeloc-d3-message"));
    assert_eq!(payload["readOnly"], json!(true));
    let pong = direct
        .rpc("ping", &[], std::time::Duration::from_secs(5))
        .expect("probe RPC on real AE");
    assert_eq!(pong["ok"], json!(true));
    assert_eq!(pong["writable"], json!(false));
    let timeout = direct
        .rpc("slow", &[], std::time::Duration::from_millis(50))
        .expect_err("slow probe RPC must time out");
    assert!(!timeout.to_string().is_empty());
    let recovered = direct
        .rpc("ping", &[], std::time::Duration::from_secs(5))
        .expect("probe RPC must recover after timeout");
    assert_eq!(recovered["ok"], json!(true));
    println!(
        "real AE transport probe: message={} timeout={} recovered={}",
        payload["probe"], timeout, recovered["ok"]
    );
    println!("raw real AE message: {}", message.json);
    direct.shutdown().unwrap();

    assert!(
        process_identity(pid)
            .expect("query AE after close")
            .is_some(),
        "AE exited during the read-only session"
    );
    println!(
        "AE read-only sessions released; target pid={pid} image={}",
        identity.image
    );
}
