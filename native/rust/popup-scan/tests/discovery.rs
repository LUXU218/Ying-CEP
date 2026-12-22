use std::{
    cell::Cell,
    collections::BTreeMap,
    io,
    path::Path,
    sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
    },
    time::{Duration, Instant},
};

use aelocalizer_popup_scan::{
    Catalog, DiscoveryIdentity, DiscoveryOptions, DiscoveryState, Profile, ReadOnlyMemory, Region,
};

const A: u64 = 0x1000_0000;
const B: u64 = 0x2000_0000;
const SIZE_A: usize = 0x4000;
const SIZE_B: usize = 0x2000;
const ROOT_VTABLE: u64 = 0xDEAD_BEEF;
const PARADE_GUID: [u8; 16] = [0x11; 16];
const EFFECT_A_GUID: [u8; 16] = [0x22; 16];
const EFFECT_B_GUID: [u8; 16] = [0x23; 16];
const PARAM_A_GUID: [u8; 16] = [0x33; 16];
const PARAM_B_GUID: [u8; 16] = [0x34; 16];

struct FakeMemory {
    bytes: BTreeMap<u64, u8>,
    regions: Vec<Region>,
    fail_reads: Cell<bool>,
}

impl FakeMemory {
    fn new(regions: &[(u64, usize)]) -> Self {
        Self {
            bytes: BTreeMap::new(),
            regions: regions
                .iter()
                .map(|(base, size)| Region {
                    base: *base,
                    size: *size,
                    state: 0x1000,
                    protect: 0x04,
                    kind: 0x20000,
                })
                .collect(),
            fail_reads: Cell::new(false),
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

    fn contains(&self, address: u64, size: usize) -> bool {
        self.regions.iter().any(|region| {
            address >= region.base
                && address.saturating_add(size as u64) <= region.base + region.size as u64
        })
    }
}

impl ReadOnlyMemory for FakeMemory {
    fn read(&self, address: u64, size: usize) -> io::Result<Vec<u8>> {
        if self.fail_reads.get() || !self.contains(address, size) {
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
        self.regions
            .iter()
            .find(|region| address >= region.base && address < region.base + region.size as u64)
            .copied()
    }

    fn regions(&self) -> Vec<Region> {
        self.regions.clone()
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

fn base_fixture() -> FakeMemory {
    let mut memory = FakeMemory::new(&[(A, SIZE_A), (B, SIZE_B)]);
    memory.write(A + 0x10, &[0x48, 0x8B, 0x41, 0x20, 0xC3]);
    memory.write(A + 0x20, &[0x48, 0x8D, 0x41, 0x08, 0xC3]);
    memory.write(A + 0x30, &[0x8B, 0x81, 0xD0, 0x02, 0x00, 0x00, 0xC3]);

    memory.write_u64(A + 0x408, 16);
    memory.write_u64(A + 0x428, A + 0x480);
    memory.write_u64(A + 0x480, A + 0x4C0);
    memory.write_u64(A + 0x4C0, A + 0x500);
    add_pool_name(
        &mut memory,
        A + 0x500,
        A + 0x700,
        PARADE_GUID,
        "ADBE Effect Parade",
    );
    add_pool_name(
        &mut memory,
        A + 0x580,
        A + 0x780,
        EFFECT_A_GUID,
        "ADBE Discovery A",
    );
    add_pool_name(
        &mut memory,
        A + 0x600,
        A + 0x800,
        EFFECT_B_GUID,
        "ADBE Discovery B",
    );
    add_pool_name(
        &mut memory,
        A + 0x680,
        A + 0x880,
        PARAM_A_GUID,
        "ADBE Param A",
    );
    add_pool_name(
        &mut memory,
        A + 0x780,
        A + 0x8C0,
        PARAM_B_GUID,
        "ADBE Param B",
    );
    memory.write_u64(A + 0x500, A + 0x580);
    memory.write_u64(A + 0x580, A + 0x600);
    memory.write_u64(A + 0x600, A + 0x680);
    memory.write_u64(A + 0x680, A + 0x780);
    memory.write_u64(A + 0x780, 0);
    memory
}

fn add_parade(
    memory: &mut FakeMemory,
    base: u64,
    parade: u64,
    root: u64,
    effect_guid: [u8; 16],
    param_guid: [u8; 16],
    param_address: u64,
) {
    memory.write(parade + 8, &PARADE_GUID);
    memory.write_u64(root, ROOT_VTABLE);
    memory.write(root + 8, &effect_guid);
    memory.write_u64(root + 32, parade);

    memory.write_u64(parade + 0x300, base + 0xB80);
    memory.write_u64(parade + 0x308, base + 0xB88);
    memory.write_u64(base + 0xB80, root);

    memory.write_u64(root + 0x320, base + 0xC40);
    memory.write_u64(base + 0xC40, base + 0xC60);
    memory.write_u64(base + 0xC60, base + 0xC40);
    memory.write(base + 0xC60 + 16, &param_guid);
    memory.write_u64(base + 0xC60 + 32, param_address);
    memory.write(param_address + 8, &param_guid);
    memory.write_u64(param_address + 32, root);
}

fn fixture() -> FakeMemory {
    let mut memory = base_fixture();
    add_parade(
        &mut memory,
        A,
        A + 0x800,
        A + 0x900,
        EFFECT_A_GUID,
        PARAM_A_GUID,
        A + 0xD00,
    );
    add_parade(
        &mut memory,
        B,
        B + 0x800,
        B + 0x900,
        EFFECT_B_GUID,
        PARAM_B_GUID,
        B + 0xD00,
    );
    // A visible activity stream points at B's root.
    memory.write_u64(A + 0x1800 + 32, B + 0x900);
    // A malformed stream and a valid address pointing at a non-root object.
    memory.write_u64(A + 0x1900 + 32, A + 0x1A00);
    memory
}

fn catalog_for<'a>(memory: &'a FakeMemory, profile: &'a Profile) -> Catalog<'a> {
    Catalog::new(memory, profile, A, Path::new("unused"), ROOT_VTABLE).expect("catalog")
}

fn identity(creation_time: u64) -> DiscoveryIdentity {
    DiscoveryIdentity {
        pid: 4242,
        creation_time,
        image: "C:\\Adobe\\AfterFX.exe".into(),
        flt_sha: "flt-test".into(),
        tdb_sha: "tdb-test".into(),
        match_pool: A + 0x400,
    }
}

fn default_options() -> DiscoveryOptions {
    DiscoveryOptions {
        rescan_interval: Duration::ZERO,
        ..DiscoveryOptions::default()
    }
}

#[test]
fn full_and_incremental_scans_find_a_root_across_a_chunk_boundary() {
    const CHUNK: usize = 4 * 1024 * 1024;
    let mut memory = base_fixture();
    memory.regions[1].size = CHUNK + SIZE_B;
    let root = B + CHUNK as u64 - 16;
    add_parade(
        &mut memory,
        A,
        A + 0x1300,
        root,
        EFFECT_A_GUID,
        PARAM_A_GUID,
        A + 0x1D00,
    );
    // An unaligned occurrence of the same vtable cannot identify an object.
    let unaligned = B + 0x401;
    memory.write_u64(unaligned, ROOT_VTABLE);
    memory.write_u64(unaligned + 32, A + 0x2000);
    memory.write(A + 0x2008, &PARADE_GUID);

    let profile = profile();
    let catalog = catalog_for(&memory, &profile);
    let full = catalog.parades().unwrap();
    let mut incremental = DiscoveryState::new();
    let result = incremental
        .scan(&memory, &catalog, &identity(1), &default_options())
        .unwrap();
    assert_eq!(full, [A + 0x1300].into_iter().collect());
    assert_eq!(result.parades, full);
    assert_eq!(result.roots, vec![root]);
    assert_eq!(result.rows.len(), 1);
}

#[test]
fn discovery_scans_regions_incrementally_and_resumes_from_the_cursor() {
    let memory = fixture();
    let profile = profile();
    let catalog = catalog_for(&memory, &profile);
    let identity = identity(1);
    let checks = Arc::new(AtomicUsize::new(0));
    let cancel_checks = Arc::clone(&checks);
    let mut state = DiscoveryState::new();
    let mut scan_options = default_options();
    scan_options.cancel = Some(Arc::new(move || {
        cancel_checks.fetch_add(1, Ordering::SeqCst) >= 1
    }));

    let first = state
        .scan(&memory, &catalog, &identity, &scan_options)
        .unwrap();
    assert!(first.pending);
    assert!(!first.identity_changed);
    assert_eq!(first.regions_total, 2);
    assert_eq!(first.regions_scanned, 1);
    assert_eq!(first.roots_found, 1);
    assert_eq!(first.rows_found, 1);
    assert_eq!(first.rows[0].parent, B + 0x900);

    let second = state
        .scan(&memory, &catalog, &identity, &default_options())
        .unwrap();
    assert!(!second.pending);
    assert_eq!(second.regions_scanned, 2);
    assert_eq!(second.parades_found, 2);
    assert_eq!(second.roots_found, 2);
    assert_eq!(second.rows_found, 2);
}

#[test]
fn discovery_resolves_visible_streams_and_ignores_invalid_hints() {
    let memory = fixture();
    let profile = profile();
    let catalog = catalog_for(&memory, &profile);
    let identity = identity(1);
    let mut state = DiscoveryState::new();
    let mut scan_options = default_options();
    scan_options.visible_streams = vec![A + 0x1800, 0, 0x1001, A + 0x1900, 0x7FFF_FFFF_FFFF_FFF8];

    let result = state
        .scan(&memory, &catalog, &identity, &scan_options)
        .unwrap();
    assert_eq!(result.visible_roots.len(), 1);
    assert!(result.visible_roots.contains(&(B + 0x900)));
    assert_eq!(result.rows.len(), 2);
    assert_eq!(
        result.rows[0].parent,
        B + 0x900,
        "rows owned by a visible stream must be prioritized"
    );
    assert!(result.rows.iter().any(|row| row.parent == A + 0x900));
}

#[test]
fn identity_change_drops_cached_parades_and_rows() {
    let memory = fixture();
    let profile = profile();
    let catalog = catalog_for(&memory, &profile);
    let mut state = DiscoveryState::new();
    let first = state
        .scan(&memory, &catalog, &identity(1), &default_options())
        .unwrap();
    assert_eq!(first.parades_found, 2);
    assert_eq!(first.rows_found, 2);

    let empty = base_fixture();
    let empty_catalog = catalog_for(&empty, &profile);
    let changed = state
        .scan(&empty, &empty_catalog, &identity(2), &default_options())
        .unwrap();
    assert!(changed.identity_changed);
    assert_eq!(changed.parades_found, 0);
    assert_eq!(changed.roots_found, 0);
    assert!(changed.rows.is_empty());
    assert_eq!(state.identity().map(|value| value.creation_time), Some(2));
}

#[test]
fn expired_deadline_and_cancellation_return_partial_state_then_resume() {
    let memory = fixture();
    let profile = profile();
    let catalog = catalog_for(&memory, &profile);
    let identity = identity(1);
    let mut state = DiscoveryState::new();

    let mut expired = default_options();
    expired.deadline = Some(Instant::now() - Duration::from_secs(1));
    let result = state.scan(&memory, &catalog, &identity, &expired).unwrap();
    assert!(result.pending);
    assert_eq!(result.regions_scanned, 0);
    assert_eq!(result.rows_found, 0);

    let mut cancelled = default_options();
    cancelled.cancel = Some(Arc::new(|| true));
    let result = state
        .scan(&memory, &catalog, &identity, &cancelled)
        .unwrap();
    assert!(result.pending);
    assert_eq!(result.rows_found, 0);

    let result = state
        .scan(&memory, &catalog, &identity, &default_options())
        .unwrap();
    assert!(!result.pending);
    assert_eq!(result.roots_found, 2);
    assert_eq!(result.rows_found, 2);
}

#[test]
fn catalog_errors_drop_cached_addresses_and_recover_on_the_next_call() {
    let memory = fixture();
    let good_profile = profile();
    let mut bad_profile = profile();
    bad_profile.named_tree = true;
    let bad_catalog = catalog_for(&memory, &bad_profile);
    let good_catalog = catalog_for(&memory, &good_profile);
    let identity = identity(1);
    let mut state = DiscoveryState::new();

    let error = state
        .scan(&memory, &bad_catalog, &identity, &default_options())
        .expect_err("a mismatched named_tree layout must fail closed");
    assert!(!error.to_string().is_empty());
    assert!(state.identity().is_some());

    let recovered = state
        .scan(&memory, &good_catalog, &identity, &default_options())
        .expect("the next call must retry after a structural error");
    assert!(!recovered.pending);
    assert_eq!(recovered.parades_found, 2);
    assert_eq!(recovered.rows_found, 2);
}

#[test]
fn read_errors_advance_instead_of_wedging_and_a_rescan_recovers() {
    let memory = fixture();
    let profile = profile();
    let catalog = catalog_for(&memory, &profile);
    let identity = identity(1);
    let mut state = DiscoveryState::new();
    memory.fail_reads.set(true);

    let failed = state
        .scan(&memory, &catalog, &identity, &default_options())
        .unwrap();
    assert!(!failed.pending, "unreadable regions must not loop forever");
    assert_eq!(failed.rows_found, 0);

    memory.fail_reads.set(false);
    let recovered = state
        .scan(&memory, &catalog, &identity, &default_options())
        .unwrap();
    assert!(!recovered.pending);
    assert_eq!(recovered.roots_found, 2);
    assert_eq!(recovered.rows_found, 2);
}
