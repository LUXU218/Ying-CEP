//! Real-AE parity for the full parameter row model.
//!
//! Runs only with a live AE, its read-only data root, and a Python row dump.
//! The comparison is exact on owner, display name, PF label and path.

use std::{env, fs, path::PathBuf};

use aelocalizer_popup_scan::{Catalog, Process, Profile, scan};
use serde_json::Value;

fn required(name: &str) -> Option<String> {
    env::var(name).ok().filter(|value| !value.is_empty())
}

#[test]
fn live_parameter_rows_match_python_when_configured() {
    let Some(pid) = required("AELOC_AE_PID") else {
        println!("skip: AELOC_AE_PID not set");
        return;
    };
    let Some(data_root) = required("AELOC_DATA_ROOT") else {
        println!("skip: AELOC_DATA_ROOT not set");
        return;
    };
    let Some(python_path) = required("AELOC_E37E_PY_ROWS") else {
        println!("skip: AELOC_E37E_PY_ROWS not set");
        return;
    };
    let pid: u32 = pid.parse().expect("pid");
    let data_root = PathBuf::from(data_root);
    let scan = scan(pid, &data_root).expect("read-only scan");
    let process = Process::attach_ae(pid).expect("read-only attach");
    let modules = process.modules().expect("modules");
    let tdb = modules
        .iter()
        .find(|module| module.name.eq_ignore_ascii_case("tdb.dll"))
        .expect("tdb.dll");
    let profile = Profile::load(&data_root, &scan.flt_sha256).expect("profile");
    let catalog =
        Catalog::new(&process, &profile, tdb.base, &tdb.path, scan.root_vtable).expect("catalog");
    let parades = catalog.parades().expect("parades");
    let roots = catalog.roots(&parades).expect("roots");
    let entries = catalog.parameters(&roots).expect("parameter rows");
    let actual: Vec<Value> = entries
        .iter()
        .map(|entry| {
            serde_json::json!({
                "effectMatchName": entry.effect_match_name,
                "matchName": entry.match_name,
                "displayName": entry.display_name,
                "pfName": entry.pf_name,
                "address": entry.address,
                "guid": hex::encode(entry.guid),
                "parent": entry.parent,
            })
        })
        .collect();

    let fixture: Value =
        serde_json::from_slice(&fs::read(python_path).expect("python rows")).expect("json");
    let expected = fixture["rows"].as_array().expect("rows").clone();
    let key = |row: &Value| {
        (
            row["address"].as_u64().unwrap_or(0),
            row["guid"].as_str().unwrap_or("").to_owned(),
            row["effectMatchName"].as_str().unwrap_or("").to_owned(),
            row["matchName"].as_str().unwrap_or("").to_owned(),
        )
    };
    let mut actual_sorted = actual;
    let mut expected_sorted = expected;
    actual_sorted.sort_by_key(key);
    expected_sorted.sort_by_key(key);
    assert_eq!(
        actual_sorted.len(),
        expected_sorted.len(),
        "row count differs: rust={} python={}",
        actual_sorted.len(),
        expected_sorted.len()
    );
    assert_eq!(actual_sorted, expected_sorted, "parameter rows differ");
    println!(
        "parameter rows: {} exact rows, parades={}, roots={}",
        entries.len(),
        parades.len(),
        roots.len()
    );
}
