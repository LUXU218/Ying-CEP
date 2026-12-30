#![cfg(windows)]

use std::{collections::BTreeMap, io};

use aelocalizer_effect_owner::{CatalogEntry, RegistryLayout, fit_registry, read_effects};
use aelocalizer_popup_scan::{Profile, ReadOnlyMemory, Region};

const FLT: u64 = 0x1000;
const MANAGER: u64 = 0x2000;
const VECTOR: u64 = 0x3000;
const OBJECT: u64 = 0x4000;
const OFFSET: u64 = 0x60;
type RawFields<'a> = (&'a [u8], &'a [u8], &'a [u8]);

#[derive(Default)]
struct Fixture {
    bytes: BTreeMap<u64, Vec<u8>>,
}

impl ReadOnlyMemory for Fixture {
    fn read(&self, address: u64, size: usize) -> io::Result<Vec<u8>> {
        self.bytes
            .get(&address)
            .and_then(|bytes| bytes.get(..size))
            .map(<[u8]>::to_vec)
            .ok_or_else(|| io::ErrorKind::UnexpectedEof.into())
    }

    fn region_at(&self, _: u64) -> Option<Region> {
        None
    }

    fn regions(&self) -> Vec<Region> {
        vec![]
    }
}

fn profile(encoding: &str) -> Profile {
    serde_json::from_value(serde_json::json!({
        "version": "24.1.0.78", "flt_sha": "test", "manager": 0x10, "fc_vtable": 0x50,
        "name_get": 0x20, "match_get": 0x30, "category_get": 0x40, "encoding": encoding,
    }))
    .unwrap()
}

fn entry(display_name: &str, match_name: &str, category: &str) -> CatalogEntry {
    CatalogEntry {
        display_name: display_name.into(),
        match_name: match_name.into(),
        category: category.into(),
    }
}

fn add_vector(fixture: &mut Fixture, offset: u64, rows: &[RawFields<'_>]) {
    let start = VECTOR + offset;
    let mut vector = Vec::new();
    let mut descriptor = Vec::new();
    for (index, &(display_name, match_name, category)) in rows.iter().enumerate() {
        let address = OBJECT + offset * 0x10000 + (index as u64 * 256);
        let mut raw = vec![0; 160];
        raw[..8].copy_from_slice(&(FLT + 0x50).to_le_bytes());
        for (start, field) in [(16, display_name), (64, match_name), (96, category)] {
            raw[start..start + field.len()].copy_from_slice(field);
        }
        fixture.bytes.insert(address, raw);
        vector.extend_from_slice(&address.to_le_bytes());
        vector.extend_from_slice(&0_u64.to_le_bytes());
    }
    descriptor.extend_from_slice(&start.to_le_bytes());
    descriptor.extend_from_slice(&(start + vector.len() as u64).to_le_bytes());
    fixture.bytes.insert(MANAGER + offset, descriptor);
    fixture.bytes.insert(start, vector);
}

fn fixture(rows: &[RawFields<'_>]) -> Fixture {
    let mut fixture = Fixture::default();
    fixture
        .bytes
        .insert(FLT + 0x10, MANAGER.to_le_bytes().to_vec());
    for (rva, field) in [(0x20, 0x10), (0x30, 0x40), (0x40, 0x60)] {
        fixture
            .bytes
            .insert(FLT + rva, vec![0x48, 0x8d, 0x41, field, 0xc3]);
    }
    add_vector(&mut fixture, OFFSET, rows);
    fixture
}

#[test]
fn fits_the_unique_vector_with_duplicate_host_entries_and_unnamed_rows() {
    let mut memory = fixture(&[
        ("辉光".as_bytes(), b"S_Glow", b"Sapphire"),
        (b"internal", b"", b"vendor"),
        (b"Burst", b"CC Burst", b"CC"),
        (b"internal", b"", b"vendor"),
    ]);
    add_vector(
        &mut memory,
        8,
        &[
            ("辉光".as_bytes(), b"S_Glow", b"Collision"),
            (b"internal", b"", b"vendor"),
            (b"Burst", b"CC Burst", b"CC"),
            (b"internal", b"", b"vendor"),
        ],
    );
    let glow = entry("辉光", "S_Glow", "Sapphire");
    let unnamed = entry("internal", "", "vendor");
    let catalog = [
        entry("Burst", "CC Burst", "CC"),
        glow.clone(),
        unnamed.clone(),
        glow,
        unnamed,
    ];
    let mut profile = profile("utf8");
    let layout = fit_registry(&memory, &profile, FLT, &catalog).unwrap();
    assert_eq!(
        layout,
        RegistryLayout {
            offset: OFFSET,
            encoding: "utf8".into(),
            match_encoding: String::new()
        }
    );

    profile.registry_vector = layout.offset;
    profile.encoding = layout.encoding;
    let read = read_effects(&memory, &profile, FLT).unwrap();
    assert_eq!(read.len(), 2);
    assert_eq!(read[0].display_name, "辉光");
}

#[test]
fn reject_conflicting_host_duplicates_and_named_duplicates_in_memory() {
    let memory = fixture(&[
        (b"Glow", b"S_Glow", b"Sapphire"),
        (b"Burst", b"CC Burst", b"CC"),
    ]);
    let mut catalog = vec![
        entry("Glow", "S_Glow", "Sapphire"),
        entry("Burst", "CC Burst", "CC"),
    ];
    catalog.push(entry("Glow", "S_Glow", "Other"));
    assert!(fit_registry(&memory, &profile("utf8"), FLT, &catalog).is_err());

    let duplicate = fixture(&[
        (b"Glow", b"S_Glow", b"Sapphire"),
        (b"Burst", b"S_Glow", b"CC"),
    ]);
    assert!(fit_registry(&duplicate, &profile("utf8"), FLT, &catalog[..2]).is_err());
}

#[test]
fn rejects_ambiguous_vectors_and_mismatched_category() {
    let rows: &[RawFields<'_>] = &[
        (b"Glow", b"S_Glow", b"Sapphire"),
        (b"Burst", b"CC Burst", b"CC"),
    ];
    let mut memory = fixture(rows);
    let mut catalog = [
        entry("Glow", "S_Glow", "Other"),
        entry("Burst", "CC Burst", "CC"),
    ];
    assert!(fit_registry(&memory, &profile("utf8"), FLT, &catalog).is_err());

    catalog[0].category = "Sapphire".into();
    assert_eq!(
        fit_registry(&memory, &profile("mbcs"), FLT, &catalog)
            .unwrap()
            .encoding,
        "mbcs"
    );
    assert!(fit_registry(&memory, &profile(""), FLT, &catalog).is_err());
    add_vector(&mut memory, 0, rows);
    assert!(fit_registry(&memory, &profile("utf8"), FLT, &catalog).is_err());
}

#[test]
fn uses_cross_encoding_only_when_neither_same_encoding_matches() {
    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn GetACP() -> u32;
    }
    // GetACP has no parameters or side effects.
    let page = unsafe { GetACP() };
    let (match_bytes, match_name): (&[u8], _) = match page {
        936 => (&[0xc2, 0xcb, 0xbe, 0xb5], "滤镜"),
        1252 => (&[0xe9], "é"),
        _ => {
            eprintln!("skip: no cross-encoding fixture for Windows code page {page}");
            return;
        }
    };
    let rows: &[RawFields<'_>] = &[
        ("辉光".as_bytes(), match_bytes, b"Sapphire"),
        (b"Burst", b"CC Burst", b"CC"),
    ];
    let memory = fixture(rows);
    let catalog = [
        entry("辉光", match_name, "Sapphire"),
        entry("Burst", "CC Burst", "CC"),
    ];
    let layout = fit_registry(&memory, &profile("utf8"), FLT, &catalog).unwrap();
    assert_eq!(
        layout,
        RegistryLayout {
            offset: OFFSET,
            encoding: "utf8".into(),
            match_encoding: "mbcs".into()
        }
    );
}

#[test]
fn matches_sign_extended_extendscript_catalog_fields() {
    // 模拟中文版 AE 2020：内存中为 GBK 字节，ExtendScript app.effects 上报为 U+FF00+byte 宽化串。
    let display_gbk: &[u8] = &[0xc4, 0xa3, 0xba, 0xfd]; // "模糊"
    let category_gbk: &[u8] = &[0xc4, 0xa3, 0xba, 0xfd, 0xd3, 0xeb, 0xc8, 0xf1, 0xbb, 0xaf]; // "模糊与锐化"
    let widen = |bytes: &[u8]| -> String {
        bytes
            .iter()
            .map(|&b| {
                if b < 0x80 {
                    char::from(b)
                } else {
                    char::from_u32(0xFF00 + u32::from(b)).unwrap()
                }
            })
            .collect()
    };
    let memory = fixture(&[
        (display_gbk, b"ADBE Gaussian Blur 2", category_gbk),
        (b"Burst", b"CC Burst", b"CC"),
    ]);
    let catalog = [
        entry(&widen(display_gbk), "ADBE Gaussian Blur 2", &widen(category_gbk)),
        entry("Burst", "CC Burst", "CC"),
    ];
    let layout = fit_registry(&memory, &profile("mbcs"), FLT, &catalog).unwrap();
    assert_eq!(
        layout,
        RegistryLayout {
            offset: OFFSET,
            encoding: "mbcs".into(),
            match_encoding: String::new()
        }
    );
}
