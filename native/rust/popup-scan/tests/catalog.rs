use std::{collections::BTreeMap, fs, io, path::Path};

use aelocalizer_popup_scan::{Catalog, Profile, ReadOnlyMemory, Region};
use serde::Deserialize;

const BASE: u64 = 0x1000_0000;
const SIZE: usize = 0x4000;
const ROOT_VTABLE: u64 = 0xDEAD_BEEF;
const POPUP_VT: u64 = 0xCAFE_BABE;
const PARADE: u64 = BASE + 0x800;
const ROOT: u64 = BASE + 0x900;
const PARADE2: u64 = BASE + 0x1000;
const ROOT2: u64 = BASE + 0x1100;
const MATCH_POOL: u64 = BASE + 0x400;

const PARADE_GUID: [u8; 16] = [0x11; 16];
const EFFECT_GUID: [u8; 16] = [0x22; 16];
const PARAM_GUID: [u8; 16] = [0x33; 16];
const UNKNOWN_GUID: [u8; 16] = [0x44; 16];

#[derive(Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
struct PythonRow {
    effect_match_name: String,
    match_name: String,
    address: u64,
    guid: String,
    parent: u64,
}

const PYTHON_POPUP_OWNERSHIP_ROWS: &str = r#"[
  {
    "effectMatchName": "ADBE Test Effect",
    "matchName": "ADBE Test Param",
    "address": 268438784,
    "guid": "33333333333333333333333333333333",
    "parent": 268437760
  },
  {
    "effectMatchName": "ADBE Test Effect",
    "matchName": "",
    "address": 268438912,
    "guid": "44444444444444444444444444444444",
    "parent": 268437760
  }
]"#;

struct FakeMemory {
    bytes: BTreeMap<u64, u8>,
}

impl FakeMemory {
    fn new() -> Self {
        Self {
            bytes: BTreeMap::new(),
        }
    }

    fn write(&mut self, address: u64, data: &[u8]) {
        for (offset, byte) in data.iter().enumerate() {
            self.bytes.insert(address + offset as u64, *byte);
        }
    }

    fn write_u64(&mut self, address: u64, value: u64) {
        self.write(address, &value.to_le_bytes());
    }
}

impl ReadOnlyMemory for FakeMemory {
    fn read(&self, address: u64, size: usize) -> io::Result<Vec<u8>> {
        if address < BASE || address.saturating_add(size as u64) > BASE + SIZE as u64 {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "fake read outside region",
            ));
        }
        let mut out = vec![0u8; size];
        for (offset, byte) in out.iter_mut().enumerate() {
            if let Some(value) = self.bytes.get(&(address + offset as u64)) {
                *byte = *value;
            }
        }
        Ok(out)
    }

    fn region_at(&self, address: u64) -> Option<Region> {
        (address >= BASE && address < BASE + SIZE as u64).then_some(Region {
            base: BASE,
            size: SIZE,
            state: 0x1000,
            protect: 0x04,
            kind: 0x20000,
        })
    }

    fn regions(&self) -> Vec<Region> {
        vec![Region {
            base: BASE,
            size: SIZE,
            state: 0x1000,
            protect: 0x04,
            kind: 0x20000,
        }]
    }
}

fn profile() -> Profile {
    Profile {
        version: "test".into(),
        flt_sha: "flt-test".into(),
        tdb_sha: "tdb-test".into(),
        group_vector: 0x300,
        named_vector: false,
        named_map: 0x320,
        named_tree: false,
        display_cache: 0xE0,
        fc_vtable: 0,
        manager: 0,
        registry_vector: 0,
        name_get: 0,
        match_get: 0,
        category_get: 0,
        match_encoding: String::new(),
        match_pool: 0x400,
        parent_get: 0x10,
        stream_match_get: 0x20,
        count_get: 0x30,
        count_bytes: vec![0x8B, 0x81, 0xD0, 0x02, 0x00, 0x00, 0xC3],
        encoding: "utf8".into(),
        enabled: true,
    }
}

fn add_pool_name(memory: &mut FakeMemory, node: u64, string: u64, guid: [u8; 16], name: &str) {
    memory.write(string, name.as_bytes());
    memory.write(string + name.len() as u64, &[0]);
    memory.write_u64(node + 16, string);
    memory.write(node + 64, &guid);
}

fn fixture() -> FakeMemory {
    let mut memory = FakeMemory::new();
    memory.write(BASE + 0x10, &[0x48, 0x8B, 0x41, 0x20, 0xC3]);
    memory.write(BASE + 0x20, &[0x48, 0x8D, 0x41, 0x08, 0xC3]);
    memory.write(BASE + 0x30, &[0x8B, 0x81, 0xD0, 0x02, 0x00, 0x00, 0xC3]);

    memory.write_u64(MATCH_POOL + 8, 16);
    memory.write_u64(MATCH_POOL + 40, BASE + 0x480);
    memory.write_u64(BASE + 0x480, BASE + 0x4C0);
    memory.write_u64(BASE + 0x4C0, BASE + 0x500);
    add_pool_name(
        &mut memory,
        BASE + 0x500,
        BASE + 0x700,
        PARADE_GUID,
        "ADBE Effect Parade",
    );
    add_pool_name(
        &mut memory,
        BASE + 0x580,
        BASE + 0x780,
        EFFECT_GUID,
        "ADBE Test Effect",
    );
    add_pool_name(
        &mut memory,
        BASE + 0x600,
        BASE + 0x7D0,
        PARAM_GUID,
        "ADBE Test Param",
    );
    memory.write_u64(BASE + 0x500, BASE + 0x580);
    memory.write_u64(BASE + 0x580, BASE + 0x600);

    memory.write(PARADE + 8, &PARADE_GUID);
    memory.write_u64(ROOT, ROOT_VTABLE);
    memory.write(ROOT + 8, &EFFECT_GUID);
    memory.write_u64(ROOT + 32, PARADE);

    memory.write_u64(PARADE + 0x300, BASE + 0xB80);
    memory.write_u64(PARADE + 0x308, BASE + 0xB88);
    memory.write_u64(BASE + 0xB80, ROOT);

    memory.write_u64(ROOT + 0x320, BASE + 0xC40);
    memory.write_u64(BASE + 0xC40, BASE + 0xC60);
    memory.write_u64(BASE + 0xC60, BASE + 0xC40);
    memory.write(BASE + 0xC60 + 16, &PARAM_GUID);
    memory.write_u64(BASE + 0xC60 + 32, BASE + 0xD00);
    memory.write_u64(BASE + 0xD00, POPUP_VT);
    memory.write(BASE + 0xD00 + 8, &PARAM_GUID);
    memory.write_u64(BASE + 0xD00 + 32, ROOT);
    memory.write_u64(BASE + 0xD00 + 0x70, BASE + 0xDC0);
    memory.write(BASE + 0xDC0, b"Straight|Fade|Center");

    let unknown_node = BASE + 0xCC0;
    memory.write_u64(unknown_node, BASE + 0xC40);
    memory.write(unknown_node + 16, &UNKNOWN_GUID);
    memory.write_u64(unknown_node + 32, BASE + 0xD80);
    memory.write_u64(BASE + 0xC60, unknown_node);
    memory.write_u64(BASE + 0xD80, POPUP_VT);
    memory.write(BASE + 0xD80 + 8, &UNKNOWN_GUID);
    memory.write_u64(BASE + 0xD80 + 32, ROOT);
    memory.write_u64(BASE + 0xD80 + 0x70, BASE + 0xE00);
    memory.write(BASE + 0xE00, b"Unknown|Owner");

    memory
}

fn multi_parade_fixture() -> FakeMemory {
    let mut memory = fixture();
    memory.write(PARADE2 + 8, &PARADE_GUID);
    memory.write_u64(ROOT2, ROOT_VTABLE);
    memory.write(ROOT2 + 8, &EFFECT_GUID);
    memory.write_u64(ROOT2 + 32, PARADE2);
    memory.write_u64(PARADE2 + 0x300, BASE + 0x1180);
    memory.write_u64(PARADE2 + 0x308, BASE + 0x1188);
    memory.write_u64(BASE + 0x1180, ROOT2);
    memory
}

fn tiny_pe() -> Vec<u8> {
    let mut raw = vec![0u8; 0x1A0];
    raw[0x3C..0x40].copy_from_slice(&0x80u32.to_le_bytes());
    raw[0x80..0x84].copy_from_slice(b"PE\0\0");
    raw[0x86..0x88].copy_from_slice(&1u16.to_le_bytes());
    raw[0x94..0x96].copy_from_slice(&0xE0u16.to_le_bytes());
    let section = 0x178;
    raw[section + 8..section + 12].copy_from_slice(&0x2000u32.to_le_bytes());
    raw[section + 12..section + 16].copy_from_slice(&0x1000u32.to_le_bytes());
    raw[section + 16..section + 20].copy_from_slice(&0x2000u32.to_le_bytes());
    raw[section + 36..section + 40].copy_from_slice(&0x8000_0000u32.to_le_bytes());
    raw
}

fn discovery_fixture() -> FakeMemory {
    let mut memory = FakeMemory::new();
    memory.write(BASE + 0x10, &[0x48, 0x8B, 0x41, 0x20, 0xC3]);
    memory.write(BASE + 0x20, &[0x48, 0x8D, 0x41, 0x08, 0xC3]);
    memory.write(BASE + 0x30, &[0x8B, 0x81, 0xD0, 0x02, 0x00, 0x00, 0xC3]);

    let pool = BASE + 0x1000;
    memory.write_u64(pool + 8, 16);
    memory.write_u64(pool + 40, BASE + 0x1480);
    let names = [
        ("ADBE Effect Parade", PARADE_GUID),
        ("ADBE Discovery A", [0x21; 16]),
        ("ADBE Discovery B", [0x22; 16]),
        ("ADBE Discovery C", [0x23; 16]),
        ("ADBE Discovery D", [0x24; 16]),
        ("ADBE Discovery E", [0x25; 16]),
    ];
    let mut node = BASE + 0x1500;
    let mut string = BASE + 0x2000;
    for (index, (name, guid)) in names.iter().enumerate() {
        memory.write_u64(
            BASE + 0x1480 + index as u64 * 8,
            BASE + 0x1C00 + index as u64 * 8,
        );
        memory.write_u64(BASE + 0x1C00 + index as u64 * 8, node);
        add_pool_name(&mut memory, node, string, *guid, name);
        node += 0x80;
        string += 0x80;
    }
    memory
}

#[test]
fn catalog_discovers_match_pool_from_writable_tdb_section() {
    let memory = discovery_fixture();
    let mut profile = profile();
    profile.match_pool = 0;
    let path = std::env::temp_dir().join(format!("aeloc-d1-pe-{}.bin", std::process::id()));
    fs::write(&path, tiny_pe()).expect("write PE fixture");
    let catalog = Catalog::new(&memory, &profile, BASE, &path, ROOT_VTABLE).expect("catalog");
    fs::remove_file(&path).ok();
    assert!(catalog.match_pool_discovered());
    assert_eq!(catalog.match_pool_rva(), 0x1000);
    assert_eq!(catalog.names().len(), 6);
    assert_eq!(
        catalog
            .names()
            .get(PARADE_GUID.as_slice())
            .map(String::as_str),
        Some("ADBE Effect Parade")
    );
}

#[test]
fn catalog_exposes_match_pool_parade_root_and_ownership_rows() {
    let memory = fixture();
    let profile = profile();
    let catalog =
        Catalog::new(&memory, &profile, BASE, Path::new("unused"), ROOT_VTABLE).expect("catalog");
    assert_eq!(catalog.match_pool_rva(), 0x400);
    assert_eq!(catalog.match_pool_address(), MATCH_POOL);
    assert!(!catalog.match_pool_discovered());
    assert_eq!(catalog.names().len(), 3, "{:?}", catalog.names());

    let parades = catalog.parades().expect("parades");
    assert_eq!(parades.len(), 1);
    assert!(parades.contains(&PARADE));
    let roots = catalog.roots(&parades).expect("roots");
    assert_eq!(roots, vec![ROOT]);
    let rows = catalog.popup_ownership_rows(&roots).expect("rows");
    assert_eq!(rows.len(), 2);

    let known = rows
        .iter()
        .find(|row| row.match_name == "ADBE Test Param")
        .expect("known owner");
    assert_eq!(known.effect_match_name, "ADBE Test Effect");
    assert_eq!(known.address, BASE + 0xD00);
    assert_eq!(known.guid, PARAM_GUID);
    assert_eq!(known.parent, ROOT);

    let unnamed = rows
        .iter()
        .find(|row| row.guid == UNKNOWN_GUID)
        .expect("unnamed owner retained");
    assert_eq!(unnamed.match_name, "");
}

#[test]
fn catalog_popup_ownership_rows_match_python_fixture() {
    let memory = fixture();
    let profile = profile();
    let catalog =
        Catalog::new(&memory, &profile, BASE, Path::new("unused"), ROOT_VTABLE).expect("catalog");
    let roots = catalog
        .roots(&catalog.parades().expect("parades"))
        .expect("roots");
    let actual: Vec<PythonRow> = catalog
        .popup_ownership_rows(&roots)
        .expect("rows")
        .into_iter()
        .map(|row| PythonRow {
            effect_match_name: row.effect_match_name,
            match_name: row.match_name,
            address: row.address,
            guid: hex::encode(row.guid),
            parent: row.parent,
        })
        .collect();
    let expected: Vec<PythonRow> =
        serde_json::from_str(PYTHON_POPUP_OWNERSHIP_ROWS).expect("Python row fixture");
    assert_eq!(actual, expected);
}

#[test]
fn match_pool_structure_rejects_non_power_of_two_count() {
    let mut memory = fixture();
    memory.write_u64(MATCH_POOL + 8, 3);
    let profile = profile();
    let error = Catalog::new(&memory, &profile, BASE, Path::new("unused"), ROOT_VTABLE)
        .expect_err("invalid match pool");
    assert!(error.to_string().contains("match-pool"));
}

#[test]
fn catalog_prioritizes_tdb_layout_errors_before_match_pool() {
    let mut memory = fixture();
    memory.write(BASE + 0x10, &[0u8; 5]);
    let mut profile = profile();
    profile.match_pool = 0;
    let error = Catalog::new(
        &memory,
        &profile,
        BASE,
        Path::new("missing-pe"),
        ROOT_VTABLE,
    )
    .expect_err("invalid TDB layout");
    assert!(error.to_string().contains("TDB parent getter"));
}

#[test]
fn catalog_discovers_multiple_parade_instances() {
    let memory = multi_parade_fixture();
    let profile = profile();
    let catalog =
        Catalog::new(&memory, &profile, BASE, Path::new("unused"), ROOT_VTABLE).expect("catalog");
    let parades = catalog.parades().expect("parades");
    assert_eq!(parades.len(), 2);
    assert!(parades.contains(&PARADE));
    assert!(parades.contains(&PARADE2));
    let roots = catalog.roots(&parades).expect("roots");
    assert_eq!(roots, vec![ROOT, ROOT2]);
}

fn tree_fixture() -> FakeMemory {
    let mut memory = fixture();
    let container = ROOT + 0x320;
    let head = BASE + 0x1400;
    let node = BASE + 0x1500;
    memory.write_u64(container, head);
    memory.write_u64(container + 8, 1);
    memory.write_u64(head, node);
    memory.write_u64(head + 8, head);
    memory.write_u64(head + 16, head);
    memory.write(head + 0x19, &[1]);

    memory.write_u64(node, head);
    memory.write_u64(node + 8, head);
    memory.write_u64(node + 16, head);
    memory.write(node + 0x19, &[0]);
    memory.write(node + 0x20, &PARAM_GUID);
    memory.write_u64(node + 0x30, BASE + 0xD00);
    memory
}

#[test]
fn named_tree_traverses_the_msvc_map_layout() {
    let memory = tree_fixture();
    let mut profile = profile();
    profile.named_tree = true;
    let catalog =
        Catalog::new(&memory, &profile, BASE, Path::new("unused"), ROOT_VTABLE).expect("catalog");
    let rows = catalog.popup_rows(&[ROOT]).expect("named tree rows");
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0].address, BASE + 0xD00);
    assert_eq!(rows[0].match_name, "ADBE Test Param");
}

#[test]
fn parameter_rows_expose_pf_label_display_name_and_path() {
    let mut memory = fixture();
    let stream = BASE + 0xD00;
    memory.write(stream + 0x40, b"PF Label\0");
    let display = stream + 0xE0;
    let text = BASE + 0x1A00;
    for (index, unit) in "Display\0".encode_utf16().enumerate() {
        memory.write(text + index as u64 * 2, &unit.to_le_bytes());
    }
    memory.write_u64(display, text);
    memory.write_u64(display + 0x10, 7);
    memory.write_u64(display + 0x18, 32);
    let profile = profile();
    let catalog =
        Catalog::new(&memory, &profile, BASE, Path::new("unused"), ROOT_VTABLE).expect("catalog");
    let rows = catalog.parameters(&[ROOT]).expect("parameter rows");
    let row = rows
        .iter()
        .find(|row| row.address == stream)
        .expect("known parameter");
    assert_eq!(row.effect_match_name, "ADBE Test Effect");
    assert_eq!(row.match_name, "ADBE Test Param");
    assert_eq!(row.pf_name, "PF Label");
    assert_eq!(row.display_name, "Display");
    assert!(row.display_cache_ok);
    assert_eq!(
        row.path,
        vec!["ADBE Effect Parade", "ADBE Test Effect", "ADBE Test Param"]
    );

    let unnamed = rows.iter().find(|row| row.guid == UNKNOWN_GUID);
    assert!(unnamed.is_none(), "rows without a match name are omitted");
}

#[test]
fn named_tree_cycle_fails_closed() {
    let mut memory = tree_fixture();
    let head = BASE + 0x1400;
    let node = BASE + 0x1500;
    memory.write_u64(node + 0x10, node);
    memory.write_u64(node + 8, node);
    let mut profile = profile();
    profile.named_tree = true;
    let catalog =
        Catalog::new(&memory, &profile, BASE, Path::new("unused"), ROOT_VTABLE).expect("catalog");
    assert!(catalog.parameters(&[ROOT]).is_err());
    // keep head used so the fixture is not accidentally optimized away
    assert_eq!(memory.read(head + 0x19, 1).unwrap(), vec![1]);
}
