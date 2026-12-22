use aelocalizer_popup_scan::{PopupRecord, compare_records};

fn record(address: u64, raw: &str) -> PopupRecord {
    PopupRecord {
        effect_match_name: "CC Light Burst 2.5".into(),
        match_name: "CC Light Burst 2.5-0004".into(),
        address,
        guid: "0312b3e79220d7c28cb15e48491d7f3e".into(),
        parent: 0x1000,
        pointer: 0x2000 + address,
        offset: 0x70,
        raw: raw.into(),
        original: raw.into(),
        text: String::new(),
        capacity: 5,
    }
}

#[test]
fn identical_records_match() {
    let left = vec![record(0x10, "414243"), record(0x20, "444546")];
    let right = vec![record(0x20, "444546"), record(0x10, "414243")];
    let comparison = compare_records(&left, &right);
    assert!(comparison.matched == 2);
    assert!(comparison.only_in_python.is_empty());
    assert!(comparison.mismatched.is_empty());
}

#[test]
fn raw_difference_is_reported() {
    let left = vec![record(0x10, "414243")];
    let right = vec![record(0x10, "414244")];
    let comparison = compare_records(&left, &right);
    assert_eq!(comparison.matched, 0);
    assert_eq!(comparison.mismatched.len(), 1);
    assert_eq!(
        comparison.mismatched[0].key,
        "10/CC Light Burst 2.5@CC Light Burst 2.5-0004"
    );
}

#[test]
fn missing_record_is_reported() {
    let left = vec![record(0x10, "414243"), record(0x20, "444546")];
    let right = vec![record(0x10, "414243")];
    let comparison = compare_records(&left, &right);
    assert_eq!(comparison.matched, 1);
    assert_eq!(comparison.only_in_python.len(), 1);
    assert_eq!(comparison.only_in_python[0].address, 0x20);
}
