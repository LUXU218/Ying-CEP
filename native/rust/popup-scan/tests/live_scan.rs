use std::{env, fs, path::PathBuf};

use aelocalizer_popup_scan::{PopupRecord, compare_records, scan};

#[test]
fn live_popup_scan_is_read_only_and_matches_python_when_configured() {
    let Ok(pid) = env::var("AELOC_AE_PID") else {
        eprintln!("skip: AELOC_AE_PID is not set");
        return;
    };
    let Ok(data_root) = env::var("AELOC_DATA_ROOT") else {
        eprintln!("skip: AELOC_DATA_ROOT is not set");
        return;
    };
    let result =
        scan(pid.parse().expect("pid"), &PathBuf::from(data_root)).expect("live popup scan");
    assert!(result.diagnostics.read_only);
    assert!(!result.diagnostics.process_writable);
    assert!(
        result.diagnostics.rows >= result.diagnostics.vt_mismatch + result.records.len(),
        "row accounting is inconsistent"
    );
    assert!(!result.records.is_empty(), "no popup records found");

    if let Ok(path) = env::var("AELOC_E37A_PY_JSON") {
        let text = fs::read_to_string(path).expect("read python records");
        let value: serde_json::Value = serde_json::from_str(&text).expect("parse python records");
        let python: Vec<PopupRecord> =
            serde_json::from_value(value["records"].clone()).expect("python record shape");
        let comparison = compare_records(&python, &result.records);
        assert!(
            comparison.python_records == comparison.rust_records,
            "record count differs: python={} rust={}",
            comparison.python_records,
            comparison.rust_records
        );
        assert!(
            comparison.only_in_python.is_empty(),
            "records only in python"
        );
        assert!(comparison.mismatched.is_empty(), "fields differ");
    }
}
