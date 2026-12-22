//! Real-AE production wiring: the opt-in popup port shares the production
//! language agent's RPC, writes one GBK label, restores it, and never opens a
//! writable process handle on the Rust side.
//!
//! Runs only when `AELOC_AE_PID` and `AELOC_DATA_ROOT` point at the disposable
//! acceptance target. The test writes and restores one popup definition; it
//! does not save or alter the AE project.

use std::{collections::BTreeMap, env, fs, path::PathBuf, time::Duration};

use aelocalizer_guard_core::identity::process_identity;
use aelocalizer_guard_host::{
    FridaGuardLanguage, HostConfig, LanguagePort, PopupPort, popup::NativePopupPort,
};
use aelocalizer_popup_session::{SharedPopupRpc, rpc_slot};
use serde_json::{Value, json};

fn required(name: &str) -> Option<String> {
    env::var(name).ok().filter(|value| !value.is_empty())
}

fn read_agent(
    slot: &SharedPopupRpc,
    record: &aelocalizer_popup_scan::PopupRecord,
    vt: u64,
) -> Vec<u8> {
    let value = slot
        .call(
            "aelocPopupRead",
            &[
                json!(format!("0x{:X}", record.address)),
                json!(record.guid),
                json!(format!("0x{:X}", record.parent)),
                json!(format!("0x{:X}", record.pointer)),
                json!(format!("0x{:X}", record.offset)),
                json!(format!("0x{:X}", vt)),
                json!(record.capacity),
            ],
            Duration::from_secs(5),
        )
        .expect("agent popup read");
    let object = value.as_object().expect("read response");
    assert_eq!(object.get("ok").and_then(Value::as_bool), Some(true));
    hex::decode(object["bytes"].as_str().expect("bytes")).expect("hex")
}

#[test]
fn real_ae_popup_port_writes_and_restores_through_production_agent() {
    let Some(pid) = required("AELOC_AE_PID") else {
        println!("skip: AELOC_AE_PID not set");
        return;
    };
    let Some(data_root) = required("AELOC_DATA_ROOT") else {
        println!("skip: AELOC_DATA_ROOT not set");
        return;
    };
    let pid: u32 = pid.parse().expect("pid");
    let source_root = PathBuf::from(&data_root);
    let scan = aelocalizer_popup_scan::scan(pid, &source_root).expect("read-only scan");
    let record = scan
        .records
        .iter()
        .find(|record| {
            let raw = hex::decode(&record.raw).unwrap_or_default();
            let first = raw.split(|byte| *byte == b'|').next().unwrap_or_default();
            first.len() >= 4 && first.is_ascii()
        })
        .expect("no ASCII popup record with room for a GBK label");
    let original = hex::decode(&record.raw).expect("raw");
    let mut parts = original.split(|byte| *byte == b'|');
    let first = parts.next().expect("first part");
    let chinese = encoding_rs::GBK.encode("测试").0.into_owned();
    assert!(chinese.len() <= first.len());
    let mut translated = chinese;
    for part in parts {
        translated.push(b'|');
        translated.extend_from_slice(part);
    }
    let first_text = std::str::from_utf8(first).expect("ascii").to_owned();
    assert!(translated.len() < record.capacity as usize);

    let temp = tempfile::tempdir().expect("temp root");
    fs::copy(
        source_root.join("adapter_profiles.json"),
        temp.path().join("adapter_profiles.json"),
    )
    .expect("copy profile");
    let dict = temp.path().join("engine-dict");
    fs::create_dir_all(&dict).expect("dict dir");
    let scoped = format!(
        "{}\x1f{}\x1f{}",
        record.effect_match_name, record.match_name, first_text
    );
    fs::write(
        dict.join("extra_overrides.json"),
        serde_json::to_vec(&json!({ scoped: "测试" })).expect("mapping json"),
    )
    .expect("mapping file");

    let config = HostConfig::new(temp.path(), Some(dict));
    let host = process_identity(pid)
        .ok()
        .flatten()
        .expect("AE process identity");
    let slot = rpc_slot();
    let mut language = FridaGuardLanguage::production_with_slot(&config, slot.clone());
    let empty = BTreeMap::new();
    let language_outcome = language.apply("off", &host, 1, &empty);
    assert!(
        language_outcome.ready,
        "production language agent not ready: {}",
        language_outcome.error
    );
    let mut popup = NativePopupPort::with_rpc(&config, slot.clone());
    let on = popup.apply("on", &host, 2);
    let channel = slot
        .lock()
        .unwrap()
        .clone()
        .expect("shared production RPC handle");
    let after_on = read_agent(&channel, record, scan.popup_vt);
    let off = popup.apply("off", &host, 3);
    let after_off = read_agent(&channel, record, scan.popup_vt);
    let popup_closed = popup.close();
    let language_closed = language.close();

    assert!(on.ready, "popup on not ready: {} / {:?}", on.error, on.diag);
    assert!(
        after_on.starts_with(&translated),
        "Chinese write not visible"
    );
    assert!(
        off.ready,
        "popup off not ready: {} / {:?}",
        off.error, off.diag
    );
    assert!(
        after_off.starts_with(&original),
        "original definition not restored"
    );
    assert!(popup_closed, "popup close left a write pending");
    assert!(language_closed, "language close failed");
    println!(
        "popup port live: {} / {} -> {} bytes, phase={} -> {}",
        record.effect_match_name,
        record.match_name,
        translated.len(),
        on.phase,
        off.phase
    );
}
