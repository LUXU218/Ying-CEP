use std::{env, fs};

use aelocalizer_popup_scan::PopupRecord;
use sha2::{Digest, Sha256};

const E37A_RECORD_COUNT: usize = 270;
const E37A_SET_SHA256: &str = "7423c96512f78204b44a49c2fa5774bab22b85de6d4bfa380568756eb281c1f8";

fn canonical_digest(records: &[PopupRecord]) -> String {
    let mut sorted = records.to_vec();
    sorted.sort_by(|left, right| {
        (
            left.address,
            left.pointer,
            left.guid.as_str(),
            left.effect_match_name.as_str(),
            left.match_name.as_str(),
        )
            .cmp(&(
                right.address,
                right.pointer,
                right.guid.as_str(),
                right.effect_match_name.as_str(),
                right.match_name.as_str(),
            ))
    });
    let blob = serde_json::to_string(&sorted).expect("serialize records");
    let digest = Sha256::digest(blob.as_bytes());
    hex::encode(digest)
}

#[test]
fn e37a_evidence_preserves_record_shape_and_digest() {
    let Ok(path) = env::var("AELOC_E37A_JSON") else {
        eprintln!("skip: AELOC_E37A_JSON is not set");
        return;
    };
    let text = fs::read_to_string(path).expect("read E3.7a records");
    let value: serde_json::Value = serde_json::from_str(&text).expect("parse E3.7a records");
    let records: Vec<PopupRecord> =
        serde_json::from_value(value["records"].clone()).expect("E3.7a record shape");
    assert_eq!(records.len(), E37A_RECORD_COUNT);
    assert_eq!(canonical_digest(&records), E37A_SET_SHA256);
}
