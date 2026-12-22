//! Reusable, read-only parameter discovery for popup records.
//!
//! `Catalog` owns the verified profile dependency and exposes match-pool,
//! parade, root and `popup_ownership` rows without exposing any write path.

use std::{
    collections::{HashMap, HashSet},
    fmt,
    path::Path,
    sync::atomic::{AtomicBool, AtomicUsize, Ordering},
    thread,
    time::Instant,
};

use serde::Serialize;

use crate::{
    Result, ScanError,
    host::Process,
    profile::Profile,
    read::{
        MAX_STREAMS, PARADE_SCAN_OVERLAP,
        ReadOnlyMemory, bounded_ascii, decode_text, parade_parents, read_array, read_bytes, read_guid,
        read_u64,
    },
};

const PARADE_NAME: &str = "ADBE Effect Parade";
// Keep a bounded working set per lane without issuing a request for every small page.
const SCAN_BATCH: usize = 64 * 1024;
const MAX_PARAMETER_LABEL: usize = 4096;
const DISPLAY_CACHE_SIZE: usize = 32;

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ParameterRow {
    pub effect_match_name: String,
    pub match_name: String,
    pub address: u64,
    pub guid: [u8; 16],
    pub parent: u64,
}

/// A complete read-only parameter row. `popup` records only need the
/// ownership subset above; the localization engine also needs the PF label,
/// display-name cache and effect/parameter path.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ParameterEntry {
    pub effect_match_name: String,
    pub match_name: String,
    pub display_name: String,
    pub pf_name: String,
    pub address: u64,
    pub guid: [u8; 16],
    pub parent: u64,
    pub path: Vec<String>,
    pub display_cache_ok: bool,
}

pub struct Catalog<'a> {
    memory: &'a dyn ReadOnlyMemory,
    profile: &'a Profile,
    tdb_base: u64,
    root_vtable: u64,
    names: HashMap<Vec<u8>, String>,
    match_pool_rva: u64,
    match_pool_discovered: bool,
    adopted: bool,
    pub(crate) stop: Option<&'a AtomicBool>,
}

impl fmt::Debug for Catalog<'_> {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("Catalog")
            .field("tdb_base", &self.tdb_base)
            .field("root_vtable", &self.root_vtable)
            .field("match_pool_rva", &self.match_pool_rva)
            .field("match_pool_discovered", &self.match_pool_discovered)
            .field("names", &self.names.len())
            .finish_non_exhaustive()
    }
}

impl<'a> Catalog<'a> {
    pub fn new(
        memory: &'a dyn ReadOnlyMemory,
        profile: &'a Profile,
        tdb_base: u64,
        tdb_path: &Path,
        root_vtable: u64,
    ) -> Result<Self> {
        validate_tdb_layout(memory, tdb_base, profile)?;
        Self::new_validated(memory, profile, tdb_base, tdb_path, root_vtable, false)
    }

    /// Construct after the caller has validated the TDB layout.
    pub(crate) fn new_validated(
        memory: &'a dyn ReadOnlyMemory,
        profile: &'a Profile,
        tdb_base: u64,
        tdb_path: &Path,
        root_vtable: u64,
        adopted: bool,
    ) -> Result<Self> {
        let (match_pool_rva, match_pool_discovered) = if profile.match_pool != 0 {
            (profile.match_pool, false)
        } else {
            (discover_match_pool(memory, tdb_base, tdb_path)?, true)
        };
        let names = read_match_pool(memory, tdb_base.saturating_add(match_pool_rva))?;
        Ok(Self {
            memory, profile, tdb_base, root_vtable, names, match_pool_rva, match_pool_discovered, adopted,
            stop: None,
        })
    }

    pub fn names(&self) -> &HashMap<Vec<u8>, String> {
        &self.names
    }

    pub fn match_pool_rva(&self) -> u64 {
        self.match_pool_rva
    }

    pub fn match_pool_address(&self) -> u64 {
        self.tdb_base.saturating_add(self.match_pool_rva)
    }

    pub fn match_pool_discovered(&self) -> bool {
        self.match_pool_discovered
    }

    pub fn parades(&self) -> Result<HashSet<u64>> {
        let (blocks, mut stats) = parade_blocks(self.memory);
        let found = scan_parade_blocks(self.memory, self, &blocks, &mut stats);
        if self.interrupted() { return Err(ScanError::Cancelled) }
        Ok(found)
    }

    fn interrupted(&self) -> bool {
        self.stop.is_some_and(|stop| stop.load(Ordering::Relaxed))
    }

    pub(crate) fn search_parades(
        &self, process: &Process,
        previous: Option<(&crate::EffectIndex, &crate::DiscoveryIdentity)>,
        track: bool,
    ) -> Result<(HashSet<u64>, ParadeSearchStats, Option<crate::effect_index::Directory>)> {
        let start = Instant::now();
        // Derive the next index from the map actually searched. A second
        // enumeration after the walk could mark an unseen commit as covered.
        let layout = process.allocated_regions();
        let directory = if track {
            crate::effect_index::Directory::from_map(process, &layout)
        } else { None };
        let index = previous.and_then(|(index, identity)|
            index.changes(directory.as_ref()?, &layout, identity, self.root_vtable));
        let (blocks, mut stats) = if let Some(changes) = index {
            let (blocks, mut stats) = region_blocks(changes.regions, start);
            stats.tracked_segments = changes.segments;
            stats.effect_heap_bytes = changes.heap_bytes;
            stats.other_changed_bytes = changes.new_bytes;
            stats.metadata_bytes = changes.metadata_bytes;
            (blocks, stats)
        } else {
            if previous.is_some() { eprintln!("AE menu allocation family changed, refreshing the catalog"); }
            let (blocks, mut stats) = region_blocks(layout.into_iter().map(|(region, _)| region).collect(), start);
            if let Some(dir) = &directory { stats.metadata_bytes = dir.metadata_bytes; }
            (blocks, stats)
        };
        let serial = std::env::var_os("AELOC_POPUP_SCAN_WORKERS").is_some_and(|value| value == "1");
        let parades = if !serial && blocks.len() > 1 {
            scan_parade_blocks_concurrently(process, self, &blocks, &mut stats)?
        } else {
            scan_parade_blocks(process, self, &blocks, &mut stats)
        };
        if self.interrupted() { return Err(ScanError::Cancelled) }
        Ok((parades, stats, directory))
    }

    pub fn roots(&self, parades: &HashSet<u64>) -> Result<Vec<u64>> {
        Ok(self.root_links(parades)?.into_iter().map(|r| r.address).collect())
    }

    pub(crate) fn root_links(&self, parades: &HashSet<u64>) -> Result<Vec<crate::effect_index::RootLink>> {
        let mut roots = Vec::new();
        for &parade in parades {
            if !self.is_parade(parade) { continue }
            let Some(data) = vector(self.memory, parade.saturating_add(self.profile.group_vector))? else {
                continue;
            };
            for root in pointers(&data) {
                // Read the type, GUID and parent together. A reused slot may
                // keep its address while moving to a different effect group.
                let header = read_array::<40>(self.memory, root)?;
                if word(&header, 0) == self.root_vtable && word(&header, 32) == parade {
                    roots.push(crate::effect_index::RootLink {
                        address: root, parent: parade, guid: header[8..24].try_into().unwrap(),
                    });
                }
            }
        }
        roots.sort_unstable();
        roots.dedup();
        if roots.windows(2).any(|pair| pair[0].address == pair[1].address) {
            return Err(ScanError::Message("菜单归属在读取期间发生变化".into()));
        }
        Ok(roots)
    }

    /// Return every linked owner needed by the popup alias prepass.
    pub fn popup_rows(&self, roots: &[u64]) -> Result<Vec<ParameterRow>> {
        Ok(self.timed_popup_rows(roots)?.0)
    }

    pub(crate) fn timed_popup_rows(
        &self,
        roots: &[u64],
    ) -> Result<(Vec<ParameterRow>, Option<u128>)> {
        self.walk(roots, true, |row| Ok(Some(row)))
    }

    pub fn parameters(&self, roots: &[u64]) -> Result<Vec<ParameterEntry>> {
        let (rows, _) = self.walk(roots, false, |row| {
            let ParameterRow { effect_match_name, match_name, address, guid, parent } = row;
            let label = read_array::<32>(self.memory, address.saturating_add(0x40))?;
            let Some(nul) = label.iter().position(|&b| b == 0) else { return Ok(None) };
            let pf_name = decode_text(&label[..nul], &self.profile.encoding);
            let cached = display_name(self.memory, address, self.profile.display_cache);
            let display_cache_ok = cached.is_some();
            let display_name = cached.filter(|text| !text.is_empty()).unwrap_or_else(|| pf_name.clone());
            if display_name.is_empty() { return Ok(None) }
            Ok(Some(ParameterEntry {
                path: vec![PARADE_NAME.to_owned(), effect_match_name.clone(), match_name.clone()],
                effect_match_name, match_name, display_name, pf_name, address, guid, parent, display_cache_ok,
            }))
        })?;
        Ok(rows)
    }

    // Unnamed rows can share storage with a named popup and must participate in alias checks.
    fn walk<T>(&self, roots: &[u64], include_unnamed: bool,
        mut visit: impl FnMut(ParameterRow) -> Result<Option<T>>,
    ) -> Result<(Vec<T>, Option<u128>)> {
        let mut rows = Vec::new();
        let mut tree_us = None;
        for &parent in roots {
            let effect = read_guid(self.memory, parent.saturating_add(8)).ok()
                .and_then(|guid| self.names.get(guid.as_slice())).map_or("", String::as_str);
            if !include_unnamed && effect.is_empty() { continue }
            let start = (self.profile.named_tree || self.adopted).then(Instant::now);
            let (children, tree) = child_streams(self.memory, self.profile, parent, self.adopted)?;
            if let Some(start) = start.filter(|_| tree) {
                *tree_us.get_or_insert(0) += start.elapsed().as_micros();
            }
            for (address, guid) in children {
                let name = self.names.get(guid.as_slice()).map_or("", String::as_str);
                if !include_unnamed && name.is_empty() { continue }
                if let Some(entry) = visit(ParameterRow {
                    effect_match_name: effect.to_owned(), match_name: name.to_owned(), address, guid, parent,
                })? {
                    rows.push(entry);
                }
            }
        }
        Ok((rows, tree_us))
    }

    /// Explicit name for the Python `rows(popup_ownership=True)` subset.
    pub fn popup_ownership_rows(&self, roots: &[u64]) -> Result<Vec<ParameterRow>> {
        self.popup_rows(roots)
    }

    pub fn root_vtable(&self) -> u64 {
        self.root_vtable
    }

    pub fn is_parade(&self, address: u64) -> bool {
        read_guid(self.memory, address.saturating_add(8))
            .ok()
            .and_then(|guid| self.names.get(guid.as_slice()))
            .is_some_and(|name| name == PARADE_NAME)
    }

    /// Resolve visible activity streams to their owning parade/root pairs.
    ///
    /// Streams are hints only: an address is accepted only after the parade
    /// GUID, root vtable/parent and parade vector checks pass.
    pub fn visible_parades(&self, streams: &[u64]) -> Result<(HashSet<u64>, HashSet<u64>)> {
        let mut parades = HashSet::new();
        let mut roots = HashSet::new();
        for stream in streams.iter().take(128) {
            if *stream == 0 || *stream % 8 != 0 {
                continue;
            }
            let Ok(root) = read_u64(self.memory, stream.saturating_add(32)) else {
                continue;
            };
            if root == 0 || root % 8 != 0 {
                continue;
            }
            let Ok(parade) = read_u64(self.memory, root.saturating_add(32)) else {
                continue;
            };
            if read_u64(self.memory, root).ok() != Some(self.root_vtable)
                || !self.is_parade(parade)
                || !self.parade_contains_root(parade, root)
            {
                continue;
            }
            parades.insert(parade);
            roots.insert(root);
        }
        Ok((parades, roots))
    }

    fn parade_contains_root(&self, parade: u64, root: u64) -> bool {
        vector(self.memory, parade.saturating_add(self.profile.group_vector))
            .is_ok_and(|data| data.is_some_and(|bytes| pointers(&bytes).any(|p| p == root)))
    }
}

fn word(data: &[u8], at: usize) -> u64 {
    u64::from_le_bytes(data[at..at + 8].try_into().unwrap())
}

fn pointers(bytes: &[u8]) -> impl Iterator<Item = u64> + '_ {
    bytes.as_chunks::<8>().0.iter().copied().map(u64::from_le_bytes).filter(|&p| p != 0)
}

fn vector(memory: &dyn ReadOnlyMemory, address: u64) -> Result<Option<Vec<u8>>> {
    let bounds = read_array::<16>(memory, address)?;
    let (begin, end) = (word(&bounds, 0), word(&bounds, 8));
    if begin % 8 != 0 || end % 8 != 0 || end < begin || end - begin > MAX_STREAMS as u64 * 8 {
        return Ok(None);
    }
    if begin == end { return Ok(Some(Vec::new())) }
    read_bytes(memory, begin, (end - begin) as usize).map(Some)
}

pub(crate) fn validate_tdb_layout(
    memory: &dyn ReadOnlyMemory,
    tdb_base: u64,
    profile: &Profile,
) -> Result<()> {
    if profile.parent_get == 0 || profile.stream_match_get == 0 || profile.count_get == 0 {
        return Err(ScanError::Message("TDB 参数结构布局缺失".into()));
    }
    if profile.count_bytes.is_empty() {
        return Err(ScanError::Message("TDB count bytes 缺失".into()));
    }
    for (name, offset, expected) in [
        ("parent", profile.parent_get, &[0x48, 0x8B, 0x41, 0x20, 0xC3][..]),
        ("stream", profile.stream_match_get, &[0x48, 0x8D, 0x41, 0x08, 0xC3]),
        ("count", profile.count_get, profile.count_bytes.as_slice()),
    ] {
        if read_bytes(memory, tdb_base.saturating_add(offset), expected.len())? != expected {
            return Err(ScanError::Message(format!("TDB {name} getter 不匹配")));
        }
    }
    Ok(())
}

fn writable_sections(path: &Path) -> Result<Vec<(u64, u64)>> {
    let raw = std::fs::read(path)?;
    let invalid = || ScanError::Message("PE section 越界".into());
    let offset = raw.get(0x3c..0x40).ok_or_else(invalid)?;
    let pe = u32::from_le_bytes(offset.try_into().unwrap()) as usize;
    let header = raw.get(pe..pe + 24).filter(|h| h.starts_with(b"PE\0\0")).ok_or_else(invalid)?;
    let count = u16::from_le_bytes([header[6], header[7]]) as usize;
    let start = pe + 24 + u16::from_le_bytes([header[20], header[21]]) as usize;
    let sections = raw.get(start..start + 40 * count).ok_or_else(invalid)?;
    Ok(sections.as_chunks::<40>().0.iter().filter_map(|s| {
        let field = |at| u32::from_le_bytes(s[at..at + 4].try_into().unwrap());
        (field(36) & 0xa000_0000 == 0x8000_0000)
            .then(|| (u64::from(field(12)), u64::from(field(8).max(field(16)))))
    }).collect())
}

fn pool_name(memory: &dyn ReadOnlyMemory, node: u64, data: &[u8; 80]) -> Result<String> {
    let pointer = word(data, 16);
    bounded_ascii(memory, if pointer == 0 { node + 24 } else { pointer })
}

fn candidate_pool(memory: &dyn ReadOnlyMemory, heads: &[u8]) -> Result<bool> {
    let (mut sampled, mut adobe) = (0, false);
    for bucket in pointers(heads) {
        let node = read_u64(memory, bucket)?;
        if node == 0 { continue }
        let name = pool_name(memory, node, &read_array(memory, node)?)?;
        if name.is_empty() { continue }
        adobe |= name.starts_with("ADBE ");
        sampled += 1;
        if sampled == 32 { break }
    }
    if sampled < 6 || !adobe { return Ok(false) }
    walk_pool(memory, heads, |_, name| name == PARADE_NAME)
}

// Stop as soon as a candidate proves ownership. A selected pool must be readable in full.
fn walk_pool(
    memory: &dyn ReadOnlyMemory, heads: &[u8], mut visit: impl FnMut(&[u8], String) -> bool,
) -> Result<bool> {
    let mut seen = HashSet::new();
    for bucket in pointers(heads) {
        let mut node = read_u64(memory, bucket)?;
        while node != 0 && seen.insert(node) {
            if seen.len() > 200_000 {
                return Err(ScanError::Message("match-pool 节点过多".into()));
            }
            let data = read_array::<80>(memory, node)?;
            // Unknown names remain anonymous owners during popup conflict checks.
            if let Ok(name) = pool_name(memory, node, &data) && visit(&data[64..], name) {
                return Ok(true);
            }
            node = word(&data, 0);
        }
    }
    Ok(false)
}

fn discover_match_pool(memory: &dyn ReadOnlyMemory, tdb_base: u64, tdb_path: &Path) -> Result<u64> {
    let mut candidates = HashSet::new();
    for (vaddr, size) in writable_sections(tdb_path)? {
        let bytes = read_bytes(memory, tdb_base.saturating_add(vaddr), size as usize)?;
        for (index, window) in bytes.as_chunks::<8>().0.windows(6).enumerate() {
            let count = u64::from_le_bytes(window[1]);
            let buckets = u64::from_le_bytes(window[5]);
            if !(16..=65536).contains(&count) || !count.is_power_of_two() || buckets < 0x10000 {
                continue;
            }
            let Ok(heads) = read_bytes(memory, buckets, count as usize * 8) else { continue };
            if matches!(candidate_pool(memory, &heads), Ok(true)) {
                candidates.insert(vaddr + index as u64 * 8);
            }
        }
    }
    match candidates.len() {
        0 => Err(ScanError::Message("未找到 TDB match-pool".into())),
        1 => Ok(*candidates.iter().next().unwrap()),
        n => Err(ScanError::Message(format!("match-pool 候选不唯一（{n}）"))),
    }
}

fn read_match_pool(memory: &dyn ReadOnlyMemory, pool: u64) -> Result<HashMap<Vec<u8>, String>> {
    let count = read_u64(memory, pool.saturating_add(8))?;
    if !count.is_power_of_two() || count > 1_048_576 {
        return Err(ScanError::Message("match-pool 结构不匹配".into()));
    }
    let buckets = read_u64(memory, pool.saturating_add(40))?;
    let heads = read_bytes(memory, buckets, count as usize * 8)?;
    let mut names = HashMap::new();
    walk_pool(memory, &heads, |guid, name| {
        names.insert(guid.to_vec(), name);
        false
    })?;
    Ok(names)
}

#[derive(Clone, Debug, Default, Serialize)]
pub struct ParadeSearchStats {
    workers: usize,
    region_enumeration_us: u128,
    blocks: usize,
    failed_reads: usize,
    changed_blocks: usize,
    requested_bytes: u64,
    tracked_segments: usize,
    effect_heap_bytes: u64,
    other_changed_bytes: u64,
    metadata_bytes: u64,
    pub(crate) added_roots: usize,
    pub(crate) removed_roots: usize,
    pub(crate) changed_root_pages: usize,
    pub(crate) reused_root_slots: usize,
    // Work durations are summed across the concurrently active readers.
    read_work_us: u128,
    match_work_us: u128,
    verify_parents_us: u128,
}

impl ParadeSearchStats {
    pub fn is_incremental(&self) -> bool {
        self.tracked_segments != 0
    }

    pub fn complete(&self) -> bool {
        self.blocks != 0 && self.failed_reads == 0
    }
}

type Block = (u64, usize);

fn parade_blocks(memory: &dyn ReadOnlyMemory) -> (Vec<Block>, ParadeSearchStats) {
    let started = Instant::now();
    region_blocks(memory.regions(), started)
}

fn region_blocks(regions: Vec<crate::Region>, started: Instant) -> (Vec<Block>, ParadeSearchStats) {
    let mut stats = ParadeSearchStats {
        workers: 1,
        region_enumeration_us: started.elapsed().as_micros(),
        ..ParadeSearchStats::default()
    };
    let mut blocks = Vec::new();
    for region in regions.into_iter().filter(crate::discovery::eligible_region) {
        let mut at = region.base;
        let end = region.end();
        while at < end {
            let size = (SCAN_BATCH + PARADE_SCAN_OVERLAP).min((end - at) as usize);
            stats.requested_bytes += size as u64;
            blocks.push((at, size));
            at = at.saturating_add(SCAN_BATCH as u64);
        }
    }
    stats.blocks = blocks.len();
    (blocks, stats)
}

#[derive(Default)]
struct BlockReader {
    data: Vec<u8>,
    failed_reads: usize,
    changed_blocks: usize,
    read_us: u128,
    match_us: u128,
}

impl BlockReader {
    fn parents(
        &mut self,
        memory: &dyn ReadOnlyMemory,
        (address, size): Block,
        pattern: [u8; 8],
    ) -> Vec<u64> {
        if let Some(found) = self.read_parents(memory, address, size, pattern) {
            return found;
        }
        // During a layer edit AE can release a segment after enumeration.
        // Reconcile only a changed layout. Never accept an unreadable live span.
        let end = address + size as u64;
        let mut cursor = address;
        let mut found = Vec::new();
        while cursor < end {
            let Some(region) = memory.region_at(cursor) else { break };
            let next = region.end().min(end);
            if region.base > cursor || next <= cursor { break }
            if crate::discovery::eligible_region(&region) {
                if cursor == address && next == end { break }
                let Some(part) = self.read_parents(memory, cursor, (next - cursor) as usize, pattern)
                    else { break };
                found.extend(part);
            } else {
                // The fresh enumeration excludes the same non-candidate pages
                // as parade_blocks (including newly protected stack guards).
                // Recheck the boundary before advancing. This does not retire
                // any existing owner, whose header is verified independently.
                if memory.region_at(cursor) != Some(region) { break }
            }
            cursor = next;
        }
        if cursor == end {
            self.changed_blocks += 1;
        } else {
            eprintln!("popup block changed or unreadable: size={size} offset={}", cursor - address);
            self.failed_reads += 1;
        }
        found
    }

    fn read_parents(
        &mut self, memory: &dyn ReadOnlyMemory, address: u64, size: usize, pattern: [u8; 8],
    ) -> Option<Vec<u64>> {
        if self.data.len() < size {
            self.data.resize(size, 0);
        }
        let chunk = &mut self.data[..size];
        let stage = Instant::now();
        let read = memory.read_into(address, chunk);
        self.read_us += stage.elapsed().as_micros();
        if read.is_err() { return None }
        let stage = Instant::now();
        let parents = parade_parents(address, chunk, pattern)
            .filter(|parent| *parent != 0)
            .collect();
        self.match_us += stage.elapsed().as_micros();
        Some(parents)
    }

    fn account(&self, stats: &mut ParadeSearchStats) {
        stats.failed_reads += self.failed_reads;
        stats.changed_blocks += self.changed_blocks;
        stats.read_work_us += self.read_us;
        stats.match_work_us += self.match_us;
    }
}

fn verify_parents(catalog: &Catalog, parents: Vec<u64>, parades: &mut HashSet<u64>, stats: &mut ParadeSearchStats) {
    let stage = Instant::now();
    for parent in parents {
        // Cache successful owners only. A transient parent read failure gets
        // another chance when a later root points to the same parade.
        if !parades.contains(&parent) && catalog.is_parade(parent) {
            parades.insert(parent);
        }
    }
    stats.verify_parents_us += stage.elapsed().as_micros();
}

fn scan_parade_blocks(
    memory: &dyn ReadOnlyMemory,
    catalog: &Catalog,
    blocks: &[Block],
    stats: &mut ParadeSearchStats,
) -> HashSet<u64> {
    let pattern = catalog.root_vtable().to_le_bytes();
    let mut reader = BlockReader::default();
    let mut parades = HashSet::new();
    for &block in blocks {
        if catalog.interrupted() { break }
        verify_parents(catalog, reader.parents(memory, block, pattern), &mut parades, stats);
    }
    reader.account(stats);
    parades
}

fn scan_parade_blocks_concurrently(
    memory: &(impl ReadOnlyMemory + Sync),
    catalog: &Catalog,
    blocks: &[Block],
    stats: &mut ParadeSearchStats,
) -> Result<HashSet<u64>> {
    let pattern = catalog.root_vtable().to_le_bytes();
    // Fixed lanes can leave all readers waiting for a single slow block.
    // Claim the next block as soon as the previous one has been examined.
    let lanes = if blocks.len() >= 128 {
        thread::available_parallelism().map_or(2, |n| (n.get() / 2).clamp(2, 10))
    } else { 2 };
    let cursor = AtomicUsize::new(0);
    let stop = catalog.stop;
    let read = || {
        let mut reader = BlockReader::default();
        let mut hits = Vec::new();
        while !stop.is_some_and(|s| s.load(Ordering::Relaxed)) {
            let index = cursor.fetch_add(1, Ordering::Relaxed);
            let Some(&block) = blocks.get(index) else { break };
            let parents = reader.parents(memory, block, pattern);
            if !parents.is_empty() { hits.push((index, parents)); }
        }
        (reader, hits)
    };
    thread::scope(|scope| {
        let mut workers = Vec::new();
        for _ in 0..lanes {
            workers.push(thread::Builder::new().name("popup-parade-scan".into())
                .spawn_scoped(scope, read)?);
        }
        stats.workers = lanes;
        let mut hits = Vec::new();
        let mut failed = false;
        for worker in workers {
            match worker.join() {
                Ok((reader, rows)) => { reader.account(stats); hits.extend(rows); }
                Err(_) => failed = true,
            }
        }
        if failed {
            return Err(ScanError::Message("popup parade scan worker failed".into()));
        }
        if catalog.interrupted() { return Err(ScanError::Cancelled) }
        // Preserve deterministic owner validation without buffering empty blocks.
        hits.sort_unstable_by_key(|(index, _)| *index);
        let mut parades = HashSet::new();
        for (_, parents) in hits {
            if catalog.interrupted() { return Err(ScanError::Cancelled) }
            verify_parents(catalog, parents, &mut parades, stats);
        }
        Ok(parades)
    })
}

type ChildStreams = Vec<(u64, [u8; 16])>;

fn verify_child(memory: &dyn ReadOnlyMemory, root: u64, address: u64, guid: [u8; 16]) -> Result<()> {
    if read_guid(memory, address.saturating_add(8))? != guid {
        return Err(ScanError::Message("参数归属 GUID 校验失败".into()));
    }
    if read_u64(memory, address.saturating_add(32))? != root {
        return Err(ScanError::Message("参数归属 parent 校验失败".into()));
    }
    Ok(())
}

fn child_streams(
    memory: &dyn ReadOnlyMemory, profile: &Profile, root: u64, adopted: bool,
) -> Result<(ChildStreams, bool)> {
    let container = root.saturating_add(profile.named_map);
    let children = if profile.named_tree {
        tree_children(memory, container)?
    } else if profile.named_vector {
        let data = vector(memory, root.saturating_add(profile.group_vector))?
            .ok_or_else(|| ScanError::Message("参数向量结构不符".into()))?;
        let mut out = Vec::with_capacity(data.len() / 8);
        for address in pointers(&data) {
            let guid = read_guid(memory, address.saturating_add(8))?;
            if read_u64(memory, address.saturating_add(32))? != root {
                return Err(ScanError::Message("参数归属 parent 校验失败".into()));
            }
            out.push((address, guid));
        }
        return Ok((out, false));
    } else if adopted {
        return fit_named_container(memory, root, container);
    } else {
        linked_children(memory, container)?
    };
    for &(address, guid) in &children {
        verify_child(memory, root, address, guid)?;
    }
    Ok((children, profile.named_tree))
}

fn linked_children(memory: &dyn ReadOnlyMemory, container: u64) -> Result<ChildStreams> {
    let head = read_u64(memory, container)?;
    let mut node = read_u64(memory, head)?;
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    while node != 0 && node != head {
        if !seen.insert(node) || seen.len() > MAX_STREAMS {
            return Err(ScanError::Message("参数列表循环或过大".into()));
        }
        let data = read_array::<40>(memory, node)?;
        let address = word(&data, 32);
        let guid: [u8; 16] = data[16..32].try_into().expect("16 bytes");
        if address != 0 {
            out.push((address, guid));
        }
        node = word(&data, 0);
    }
    Ok(out)
}

fn fit_named_container(
    memory: &dyn ReadOnlyMemory,
    root: u64,
    container: u64,
) -> Result<(ChildStreams, bool)> {
    // The same TDB count getter serves both MSVC containers. Distinguish them
    // by the complete node walk and every stream's GUID and owning root.
    let count = read_u64(memory, container.saturating_add(8))?;
    if count > MAX_STREAMS as u64 {
        return Err(ScanError::Message("适配参数容器数量超出范围".into()));
    }
    let verified = |children: Result<ChildStreams>| -> Option<ChildStreams> {
        children.ok().filter(|children| {
            children.len() as u64 == count
                && children.iter().all(|&(a, g)| verify_child(memory, root, a, g).is_ok())
        })
    };
    let linked = verified(linked_children(memory, container));
    let tree = verified(tree_children(memory, container));
    match (linked, tree) {
        (Some(linked), Some(tree)) if linked == tree => Ok((tree, true)),
        (Some(linked), None) => Ok((linked, false)),
        (None, Some(tree)) => Ok((tree, true)),
        _ => Err(ScanError::Message(format!(
            "适配参数容器未通过数量和归属校验（根节点 0x{root:X}，数量 {count}）"
        ))),
    }
}

// MSVC map iterators begin at the sentinel's leftmost node. Advance through
// the right subtree or climb parents until leaving a left child.
fn tree_children(memory: &dyn ReadOnlyMemory, container: u64) -> Result<ChildStreams> {
    let head = read_u64(memory, container)?;
    let size = read_u64(memory, container.saturating_add(8))?;
    let invalid = || ScanError::Message("参数树结构不符".into());
    if head == 0 || size > MAX_STREAMS as u64 { return Err(invalid()) }
    let header = read_array::<0x38>(memory, head)?;
    if header[0x19] != 1 { return Err(invalid()) }

    let mut steps = 0;
    let mut read_node = |at| {
        steps += 1;
        if steps > 65_536 { return Err(invalid()) }
        let node = read_array::<0x38>(memory, at)?;
        if node[0x19] != 0 { return Err(invalid()) }
        Ok(node)
    };
    let mut at = word(&header, 0);
    let mut seen = HashSet::new();
    let mut out = Vec::with_capacity(size as usize);
    while at != head {
        if !seen.insert(at) || seen.len() as u64 > size { return Err(invalid()) }
        let node = read_node(at)?;
        let address = word(&node, 0x30);
        if address != 0 {
            out.push((address, node[0x20..0x30].try_into().unwrap()));
        }
        let right = word(&node, 16);
        if right != head {
            at = right;
            loop {
                let left = word(&read_node(at)?, 0);
                if left == head { break }
                at = left;
            }
        } else {
            let mut child = at;
            at = word(&node, 8);
            while at != head {
                let parent = read_node(at)?;
                if word(&parent, 16) != child { break }
                child = at;
                at = word(&parent, 8);
            }
        }
    }
    if seen.len() as u64 != size { return Err(invalid()) }
    Ok(out)
}

// None marks a missing or invalid cache in ParameterEntry.display_cache_ok.
fn display_name(memory: &dyn ReadOnlyMemory, address: u64, offset: u64) -> Option<String> {
    if offset == 0 { return None }
    let cache = read_array::<DISPLAY_CACHE_SIZE>(memory, address.checked_add(offset)?).ok()?;
    let (len, cap) = (word(&cache, 16) as usize, word(&cache, 24) as usize);
    if len > cap || cap > MAX_PARAMETER_LABEL { return None }
    if len == 0 { return Some(String::new()) }
    let size = (len + 1) * 2;
    let heap;
    let data = if cap <= 7 {
        &cache[..size]
    } else {
        let ptr = word(&cache, 0);
        if ptr % 2 != 0 { return None }
        heap = read_bytes(memory, ptr, size).ok()?;
        &heap
    };
    let bytes = data.strip_suffix(&[0, 0])?;
    let units = bytes.as_chunks::<2>().0.iter().copied().map(u16::from_le_bytes);
    let mut text: String = char::decode_utf16(units).collect::<std::result::Result<_, _>>().ok()?;
    if let Some(end) = text.find('\0') { text.truncate(end) }
    Some(text)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::Region;
    use std::io;

    struct Memory(Vec<u8>);

    #[test]
    fn protected_gap_must_stay_outside_the_live_search_on_recheck() {
        use std::cell::Cell;
        struct Gap { stable: bool, calls: Cell<usize> }
        impl ReadOnlyMemory for Gap {
            fn read(&self, _: u64, _: usize) -> io::Result<Vec<u8>> {
                Err(io::ErrorKind::PermissionDenied.into())
            }
            fn region_at(&self, address: u64) -> Option<Region> {
                self.calls.set(self.calls.get() + 1);
                let protected = self.stable || self.calls.get() == 1;
                Some(Region {
                    base: address, size: 4096, kind: crate::read::MEM_PRIVATE,
                    state: crate::read::MEM_COMMIT, protect: if protected { 1 } else { 4 },
                })
            }
            fn regions(&self) -> Vec<Region> { Vec::new() }
        }
        for stable in [true, false] {
            let mut reader = BlockReader::default();
            let gap = Gap { stable, calls: Cell::new(0) };
            assert!(reader.parents(&gap, (4096, 4096), [1; 8]).is_empty());
            assert_eq!(gap.calls.get(), 2);
            assert_eq!(reader.failed_reads, usize::from(!stable));
            assert_eq!(reader.changed_blocks, usize::from(stable));
        }
    }

    #[test]
    fn split_block_keeps_readable_owners_and_rejects_unverified_gaps() {
        struct Split { gap: u32 }
        impl ReadOnlyMemory for Split {
            fn read(&self, address: u64, size: usize) -> io::Result<Vec<u8>> {
                if size != 64 || !matches!(address, 64 | 192) {
                    return Err(io::ErrorKind::UnexpectedEof.into());
                }
                let mut bytes = vec![0; 64];
                bytes[..8].copy_from_slice(&123u64.to_le_bytes());
                bytes[32..40].copy_from_slice(&(address + 8).to_le_bytes());
                Ok(bytes)
            }

            fn region_at(&self, address: u64) -> Option<Region> {
                Some(Region {
                    base: address, size: 64, kind: crate::read::MEM_PRIVATE, protect: 4,
                    state: if address == 128 { self.gap } else { crate::read::MEM_COMMIT },
                })
            }

            fn regions(&self) -> Vec<Region> { Vec::new() }
        }
        for released in [0x10000, 0x2000] {
            let mut reader = BlockReader::default();
            assert_eq!(reader.parents(&Split { gap: released }, (64, 192), 123u64.to_le_bytes()), vec![72, 200]);
            assert_eq!((reader.changed_blocks, reader.failed_reads), (1, 0));
        }
        let mut reader = BlockReader::default();
        reader.parents(&Split { gap: crate::read::MEM_COMMIT }, (64, 192), 123u64.to_le_bytes());
        assert_eq!((reader.changed_blocks, reader.failed_reads), (0, 1));
    }

    impl Memory {
        fn word(&mut self, address: usize, value: u64) {
            self.0[address..address + 8].copy_from_slice(&value.to_le_bytes());
        }
    }

    impl ReadOnlyMemory for Memory {
        fn read(&self, address: u64, size: usize) -> io::Result<Vec<u8>> {
            let at = address as usize;
            self.0
                .get(at..at.saturating_add(size))
                .map(<[u8]>::to_vec)
                .ok_or_else(|| io::ErrorKind::UnexpectedEof.into())
        }

        fn region_at(&self, _: u64) -> Option<Region> {
            None
        }

        fn regions(&self) -> Vec<Region> {
            Vec::new()
        }
    }

    #[test]
    fn cancelled_discovery_releases_both_readers_without_returning_a_partial_catalog() {
        struct Interrupt(AtomicBool);
        impl ReadOnlyMemory for Interrupt {
            fn read(&self, _: u64, size: usize) -> io::Result<Vec<u8>> {
                self.0.store(true, Ordering::Relaxed);
                Ok(vec![0; size])
            }

            fn region_at(&self, _: u64) -> Option<Region> { None }
            fn regions(&self) -> Vec<Region> { Vec::new() }
        }

        let memory = Interrupt(AtomicBool::new(false));
        let profile = serde_json::from_value(serde_json::json!({
            "version": "test", "flt_sha": "test"
        })).unwrap();
        let catalog = Catalog {
            memory: &memory, profile: &profile, tdb_base: 0, root_vtable: 123,
            names: HashMap::new(), match_pool_rva: 0, match_pool_discovered: false,
            adopted: false, stop: Some(&memory.0),
        };
        let result = scan_parade_blocks_concurrently(
            &memory, &catalog, &[(0, 512); 128], &mut ParadeSearchStats::default(),
        );
        assert!(matches!(result, Err(ScanError::Cancelled)));
        assert!(matches!(catalog.parades(), Err(ScanError::Cancelled)));
    }

    #[test]
    fn parallel_scan_keeps_block_overlap_owner_checks_and_failed_reads() {
        use crate::read::BLOCK;
        const ROOT_VTABLE: u64 = 0x0000_7ff0_f8c2_d260;
        let profile: Profile =
            serde_json::from_value(serde_json::json!({"version":"test","flt_sha":"test"})).unwrap();
        let mut memory = Memory(vec![0; BLOCK + 0x2000]);
        let valid = 0x300;
        let wrong = 0x400;
        let other = 0x500;
        let across_boundary = BLOCK - 8;
        memory.0[valid + 8..valid + 24].fill(7);
        memory.0[wrong + 8..wrong + 24].fill(8);
        memory.0[other + 8..other + 24].fill(7);
        memory.word(across_boundary, ROOT_VTABLE);
        memory.word(across_boundary + 32, valid as u64);
        memory.word(BLOCK + 0x200, ROOT_VTABLE);
        memory.word(BLOCK + 0x220, wrong as u64);
        memory.word(BLOCK + 0x1200, ROOT_VTABLE);
        memory.word(BLOCK + 0x1220, other as u64);
        let catalog = Catalog {
            memory: &memory,
            profile: &profile,
            tdb_base: 0,
            root_vtable: ROOT_VTABLE,
            names: HashMap::from([(vec![7; 16], PARADE_NAME.to_owned())]),
            match_pool_rva: 0,
            match_pool_discovered: false,
            adopted: false,
            stop: None,
        };
        let blocks = [
            (0, BLOCK + PARADE_SCAN_OVERLAP),
            ((BLOCK + 0x3000) as u64, 0x1000),
            (BLOCK as u64, 0x1000),
            ((BLOCK + 0x1000) as u64, 0x1000),
        ];
        let mut serial = ParadeSearchStats::default();
        let mut parallel = ParadeSearchStats::default();
        let expected = scan_parade_blocks(&memory, &catalog, &blocks, &mut serial);
        let actual =
            scan_parade_blocks_concurrently(&memory, &catalog, &blocks, &mut parallel).unwrap();
        assert_eq!(expected, HashSet::from([valid as u64, other as u64]));
        assert_eq!(actual, expected);
        assert_eq!(serial.failed_reads, 1);
        assert_eq!(parallel.failed_reads, 1);
        assert_eq!(parallel.workers, 2);

        struct WorkerFailure<'a>(&'a Memory, u64);

        impl ReadOnlyMemory for WorkerFailure<'_> {
            fn read(&self, address: u64, size: usize) -> io::Result<Vec<u8>> {
                assert_ne!(address, self.1, "interrupted test worker");
                self.0.read(address, size)
            }

            fn region_at(&self, address: u64) -> Option<Region> {
                self.0.region_at(address)
            }

            fn regions(&self) -> Vec<Region> {
                self.0.regions()
            }
        }

        let failure = scan_parade_blocks_concurrently(
            &WorkerFailure(&memory, blocks[1].0),
            &catalog,
            &blocks,
            &mut ParadeSearchStats::default(),
        )
        .unwrap_err();
        assert_eq!(failure.to_string(), "popup parade scan worker failed");
    }

    #[test]
    fn adopted_layout_identifies_the_container_and_requires_each_child_owner() {
        const ROOT: usize = 0x1000;
        const CONTAINER: usize = 0x1220;
        const HEAD: usize = 0x2000;
        const NODE: usize = 0x2100;
        const STREAM: usize = 0x3000;
        let guid = [0x4a; 16];
        for tree in [false, true] {
            let mut memory = Memory(vec![0; 0x4000]);
            memory.word(CONTAINER, HEAD as u64);
            memory.word(CONTAINER + 8, 1);
            memory.word(HEAD, NODE as u64);
            memory.word(NODE, HEAD as u64);
            memory.word(STREAM + 32, ROOT as u64);
            memory.0[STREAM + 8..STREAM + 24].copy_from_slice(&guid);
            if tree {
                memory.0[HEAD + 0x19] = 1;
                memory.word(NODE + 8, HEAD as u64);
                memory.word(NODE + 0x10, HEAD as u64);
                memory.0[NODE + 0x20..NODE + 0x30].copy_from_slice(&guid);
                memory.word(NODE + 0x30, STREAM as u64);
            } else {
                memory.0[NODE + 16..NODE + 32].copy_from_slice(&guid);
                memory.word(NODE + 32, STREAM as u64);
            }
            let walk = |memory: &Memory| fit_named_container(memory, ROOT as u64, CONTAINER as u64);
            assert_eq!(walk(&memory).unwrap(), (vec![(STREAM as u64, guid)], tree));
            memory.word(STREAM + 32, (ROOT + 8) as u64);
            assert!(walk(&memory).is_err());
        }
    }
}
