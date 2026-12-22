//! Real-AE probe for the production agent title extension.
//!
//! It drives the same language session and `NativeTitlePort` used by the guard
//! EXE, then reads the extension's own counters/samples over the shared RPC.
//! A run with `panes=0` is a failed UI precondition, not a title-hook pass.

use std::{env, fs, thread, time::Duration};

use aelocalizer_guard_core::{identity::process_identity, mapping::Mapping};
use aelocalizer_guard_host::{
    FridaGuardLanguage, HostConfig, LanguagePort, TitlePort, title::NativeTitlePort,
};
use aelocalizer_popup_session::rpc_slot;
use serde_json::{Value, json};

fn required(name: &str) -> Option<String> {
    env::var(name).ok().filter(|value| !value.is_empty())
}

fn mapping(path: &std::path::Path) -> Mapping {
    let raw: Value = serde_json::from_slice(&fs::read(path).expect("dictionary")).expect("json");
    let mut mapping = Mapping::new();
    for (key, value) in raw.as_object().expect("dictionary object") {
        if let Some(value) = value.as_str() {
            mapping.insert(key.clone(), json!(value));
        }
    }
    mapping
}

#[test]
fn production_agent_title_extension_applies_and_restores_real_panes() {
    let Some(pid) = required("AELOC_AE_PID") else {
        println!("skip: AELOC_AE_PID not set");
        return;
    };
    let Some(data_root) = required("AELOC_E37F_DATA_ROOT") else {
        println!("skip: AELOC_E37F_DATA_ROOT not set");
        return;
    };
    let data_root = std::path::PathBuf::from(data_root);
    let dict = required("AELOC_ENGINE_DICT")
        .map(std::path::PathBuf::from)
        .unwrap_or_else(|| data_root.join("engine_dict"));
    let pid: u32 = pid.parse().expect("pid");
    let host = process_identity(pid)
        .ok()
        .flatten()
        .expect("AE process identity");
    let mapping = mapping(&dict.join("extra_overrides.json"));
    println!("dictionary entries: {}", mapping.len());

    let mut config = HostConfig::new(&data_root, Some(dict));
    config.title_enabled = true;
    let slot = rpc_slot();
    let mut language = FridaGuardLanguage::production_with_slot(&config, slot.clone());
    let mut title = NativeTitlePort::with_rpc(&config, slot.clone());

    let language_on = language.apply("on", &host, 1, &mapping);
    println!(
        "language on: ready={} error={}",
        language_on.ready, language_on.error
    );
    assert!(
        language_on.ready,
        "language session not ready: {}",
        language_on.error
    );

    let on = title.apply("on", &host, 1, &mapping);
    println!(
        "title on: ready={} phase={} error={}",
        on.ready, on.phase, on.error
    );
    assert!(on.ready, "title apply not ready: {}", on.error);

    let deadline = std::time::Instant::now() + Duration::from_secs(10);
    let mut stats = Value::Null;
    while std::time::Instant::now() < deadline {
        thread::sleep(Duration::from_millis(300));
        stats = {
            let rpc = slot.lock().unwrap().clone().expect("shared rpc");
            rpc.call("aelocTitleStats", &[], Duration::from_secs(3))
                .expect("title stats")
        };
        let panes = stats.get("panes").and_then(Value::as_u64).unwrap_or(0);
        let patched = stats
            .get("namePatched")
            .and_then(Value::as_u64)
            .unwrap_or(0);
        println!("title stats: panes={panes} patched={patched}");
        if patched > 0 {
            break;
        }
        title.refresh("on", &host, 1, &mapping);
    }
    println!("title stats final: {stats}");
    let panes = stats.get("panes").and_then(Value::as_u64).unwrap_or(0);
    let patched = stats
        .get("namePatched")
        .and_then(Value::as_u64)
        .unwrap_or(0);
    assert!(
        panes > 0,
        "title hook saw no panes; Effect Controls must be open and painted"
    );
    assert!(patched > 0, "title hook patched no pane caption");

    let records = {
        let rpc = slot.lock().unwrap().clone().expect("shared rpc");
        rpc.call("aelocTitleExport", &[], Duration::from_secs(3))
            .expect("title export")
    };
    println!("title records: {records}");
    assert!(
        records["records"]
            .as_array()
            .is_some_and(|items| !items.is_empty()),
        "no translated pane records"
    );

    if let Some(hold) = required("AELOC_E37F_HOLD_MS").and_then(|value| value.parse::<u64>().ok()) {
        thread::sleep(Duration::from_millis(hold));
    }

    let off = title.apply("off", &host, 2, &mapping);
    println!(
        "title off: ready={} phase={} error={} diag={}",
        off.ready, off.phase, off.error, off.diag
    );
    assert!(off.ready, "title restore not ready: {}", off.error);
    let after = {
        let rpc = slot.lock().unwrap().clone().expect("shared rpc");
        rpc.call("aelocTitleStats", &[], Duration::from_secs(3))
            .expect("title stats after off")
    };
    println!("title stats after off: {after}");
    let records_after = {
        let rpc = slot.lock().unwrap().clone().expect("shared rpc");
        rpc.call("aelocTitleExport", &[], Duration::from_secs(3))
            .expect("title export after off")
    };
    println!("title records after off: {records_after}");
    assert!(
        after
            .get("pauseSetName")
            .and_then(Value::as_u64)
            .unwrap_or(0)
            > 0,
        "restore did not write any original caption"
    );
    assert!(
        records_after["records"]
            .as_array()
            .is_some_and(Vec::is_empty),
        "translated pane records remain after off"
    );

    assert!(title.close(), "title port close");
    assert!(language.close(), "language session release");
}
