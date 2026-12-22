use std::collections::HashSet;

use aelocalizer_core::plugin_metadata::{PiplRecord, matching_parameter_names, pipl_records};

fn item(attr: &[u8; 4], declared: u32, name: &[u8]) -> Vec<u8> {
    let mut bytes = b"MIB8".to_vec();
    bytes.extend(attr);
    bytes.extend([0; 4]);
    bytes.extend(declared.to_le_bytes());
    bytes.push(name.len() as u8);
    bytes.extend(name);
    bytes
}

#[test]
fn preserves_offsets_and_skips_unknown_oversized_and_truncated_records() {
    let mut file = b"unrelated".to_vec();
    file.extend(item(b"nope", 4, b"name"));
    file.extend(item(b"eman", 9000, b"skip"));
    let offset = file.len() + 17;
    file.extend(item(b"ANMe", 9, b"internal"));
    file.extend(item(b"gtac", 3, b"cat")[..19].iter());
    assert_eq!(
        pipl_records(&file),
        vec![PiplRecord {
            attr: "ANMe",
            offset,
            length: 8,
            declared_item_len: 9,
        }],
    );
}

#[test]
fn parameter_names_use_printable_ascii_runs_with_the_original_chunk_limit() {
    let long = vec![b'X'; 80];
    let wanted = HashSet::from([
        b"Color".to_vec(),
        long.clone(),
        b"Yes".to_vec(),
        b"X".to_vec(),
    ]);
    let mut file = b"\x00 Color \x01\x0b".to_vec();
    file.extend(&long);
    file.extend(b"Yes\xffX");
    assert_eq!(
        matching_parameter_names(&file, &wanted),
        HashSet::from([b"Color".as_slice(), long.as_slice(), b"Yes".as_slice()]),
    );
}
