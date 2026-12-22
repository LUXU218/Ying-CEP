//! Real-AE language on/off probe with the production dictionary.
//!
//! This verifies the Rust paint session applies Chinese, reports its counters,
//! and releases the Frida script on off. It never opens a popup write path and
//! never saves the AE project.

use std::{env, fs, thread, time::Duration};

use aelocalizer_guard_core::identity::process_identity;
use aelocalizer_guard_core::mapping::Mapping;
use aelocalizer_guard_host::{FridaGuardLanguage, HostConfig, LanguagePort};
use serde_json::{Value, json};

fn required(name: &str) -> Option<String> {
    env::var(name).ok().filter(|value| !value.is_empty())
}

#[test]
fn real_ae_language_on_off_applies_and_releases() {
    let Some(pid) = required("AELOC_AE_PID") else {
        println!("skip: AELOC_AE_PID not set");
        return;
    };
    let Some(dict) = required("AELOC_ENGINE_DICT") else {
        println!("skip: AELOC_ENGINE_DICT not set");
        return;
    };
    let pid: u32 = pid.parse().expect("pid");
    let host = process_identity(pid)
        .ok()
        .flatten()
        .expect("AE process identity");
    let raw: Value = serde_json::from_slice(
        &fs::read(std::path::Path::new(&dict).join("extra_overrides.json")).expect("dictionary"),
    )
    .expect("dictionary json");
    let mut mapping = Mapping::new();
    for (key, value) in raw.as_object().expect("dictionary object") {
        if let Some(value) = value.as_str() {
            mapping.insert(key.clone(), json!(value));
        }
    }
    println!("dictionary entries: {}", mapping.len());

    let folder = tempfile::tempdir().expect("temp data root");
    let config = HostConfig::new(folder.path(), None);
    let mut language = FridaGuardLanguage::production(&config);
    let on = language.apply("on", &host, 1, &mapping);
    let on_diag = language.diagnostics();
    let observed = language.observe();
    println!("on: ready={} error={}", on.ready, on.error);
    println!(
        "draw: {}",
        serde_json::to_string(&on_diag["draw"]).unwrap_or_default()
    );
    println!(
        "observe: {}",
        serde_json::to_string(&observed).unwrap_or_default()
    );
    if let Some(hold) = required("AELOC_E37E_HOLD_MS").and_then(|value| value.parse::<u64>().ok()) {
        thread::sleep(Duration::from_millis(hold));
    }
    let off = language.apply("off", &host, 2, &mapping);
    let off_diag = language.diagnostics();
    println!(
        "off: ready={} error={} on={} pending={} text_hits={} text_replaced={} popup_hits={} popup_replaced={}",
        off.ready,
        off.error,
        off_diag["draw"]["on"],
        off_diag["draw"]["pending"],
        off_diag["draw"]["text_hits"],
        off_diag["draw"]["text_replaced"],
        off_diag["draw"]["popup_hits"],
        off_diag["draw"]["popup_replaced"]
    );
    let closed = language.close();
    assert!(on.ready, "language on not ready: {}", on.error);
    assert!(off.ready, "language off not ready: {}", off.error);
    assert_eq!(on_diag["draw"]["on"], json!(true));
    assert_eq!(on_diag["draw"]["popup_enabled"], json!(true));
    assert_eq!(off_diag["draw"]["on"], json!(false));
    assert!(closed, "language session did not release");
}
