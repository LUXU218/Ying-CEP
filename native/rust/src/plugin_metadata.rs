use std::collections::HashSet;

use memchr::memmem;

pub(crate) const PIPL_HEADER_BYTES: usize = 17;
const MAX_ITEM_BYTES: u32 = 8192;
const MAX_PARAMETER_BYTES: usize = 80;

#[derive(Debug, PartialEq, Eq)]
pub struct PiplRecord {
    pub attr: &'static str,
    pub offset: usize,
    pub length: usize,
    pub declared_item_len: u32,
}

pub fn pipl_records(bytes: &[u8]) -> Vec<PiplRecord> {
    let mut records = Vec::new();
    for start in memmem::find_iter(bytes, b"MIB8") {
        let offset = start + PIPL_HEADER_BYTES;
        let Some(header) = bytes.get(start..offset) else {
            break;
        };
        let attr = match &header[4..8] {
            b"eman" => "eman",
            b"ANMe" => "ANMe",
            b"gtac" => "gtac",
            _ => continue,
        };
        let declared_item_len =
            u32::from_le_bytes([header[12], header[13], header[14], header[15]]);
        let length = usize::from(header[16]);
        if declared_item_len > MAX_ITEM_BYTES
            || declared_item_len < u32::from(header[16])
            || length > bytes.len() - offset
        {
            continue;
        }
        records.push(PiplRecord {
            attr,
            offset,
            length,
            declared_item_len,
        });
    }
    records
}

pub fn matching_parameter_names<'a>(
    bytes: &'a [u8],
    wanted: &HashSet<Vec<u8>>,
) -> HashSet<&'a [u8]> {
    let mut found = HashSet::new();
    for run in bytes.split(|byte| !(b' '..=b'~').contains(byte)) {
        // Keep the same greedy 80-byte chunks as the original printable-string scan.
        for chunk in run.chunks(MAX_PARAMETER_BYTES) {
            if chunk.len() >= 2 {
                let name = chunk.trim_ascii();
                if !name.is_empty() && wanted.contains(name) {
                    found.insert(name);
                }
            }
        }
    }
    found
}
