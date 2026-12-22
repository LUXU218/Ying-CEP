//! The Windows heap used for AE 25.5 effect groups is process-local. A
//! duplicate can occupy a free slot in an old segment, including a segment
//! that previously contained no effects. Never infer coverage from allocation
//! growth alone. A different layout uses the ordinary read-only search.

use std::collections::{BTreeMap, BTreeSet, HashSet};

use crate::{DiscoveryIdentity, ReadOnlyMemory, Region, discovery::eligible_region, read::PARADE_SCAN_OVERLAP};

const PAGE: u64 = 4096;
const RESERVED: u32 = 0x2000;

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub(crate) struct RootLink {
    pub address: u64,
    pub parent: u64,
    pub guid: [u8; 16],
}

#[derive(Clone, Debug)]
pub struct EffectIndex {
    pub(crate) image: Option<std::sync::Arc<crate::host::ModuleImage>>,
    identity: DiscoveryIdentity,
    table: u64,
    heap: Option<u64>,
    segments: BTreeSet<u64>,
    ranges: BTreeMap<u64, (u64, u64)>,
    roots: Vec<RootLink>,
}

pub(crate) struct ChangeSet {
    pub regions: Vec<Region>,
    pub heap_bytes: u64,
    pub new_bytes: u64,
    pub metadata_bytes: u64,
    pub segments: usize,
}

pub(crate) struct Directory {
    segments: BTreeMap<u64, u64>,
    ranges: BTreeMap<u64, (u64, u64)>,
    pub metadata_bytes: u64,
}

// The x64 segment descriptor is only usable when its own base and page
// count agree with VirtualQueryEx. Some segments end with a reserved page
// outside the declared extent. No allocation contents or heap keys are kept.
fn segment_owner(memory: &dyn ReadOnlyMemory, parts: &[(Region, u64)]) -> Option<u64> {
    let (first, base) = *parts.first()?;
    let last = parts.last()?.0;
    if base == 0 || first.base != base || !first.is_popup_storage() || first.size < 60 {
        return None;
    }
    let mut fields = [0; 20];
    memory.read_into(base.checked_add(40)?, &mut fields)
        .inspect_err(|error| eprintln!("Menu allocation header became unavailable: {error}")).ok()?;
    let owner = u64::from_le_bytes(fields[..8].try_into().unwrap());
    let own_base = u64::from_le_bytes(fields[8..16].try_into().unwrap());
    let pages = u64::from(u32::from_le_bytes(fields[16..].try_into().unwrap()));
    let end = base.checked_add(pages * PAGE)?;
    let reserved = last.state == RESERVED && last.end() == end.checked_add(PAGE)?;
    (own_base == base && owner != 0 && owner % PAGE == 0 && pages > 0
        && (last.end() == end || reserved)).then_some(owner)
}

impl Directory {
    pub(crate) fn from_map(memory: &dyn ReadOnlyMemory, map: &[(Region, u64)]) -> Option<Self> {
        let mut segments = BTreeMap::new();
        let mut ranges = BTreeMap::new();
        let mut metadata_bytes = 0;
        let mut cursor = 0;
        for parts in map.chunk_by(|a, b| a.1 == b.1) {
            let (first, base) = parts[0];
            if first.base != cursor { return None }
            for &(region, allocation) in parts {
                if region.base != cursor || region.end() <= cursor { return None }
                cursor = region.end();
                if eligible_region(&region) {
                    ranges.insert(region.base, (region.end(), allocation));
                }
            }
            if first.is_popup_storage() && first.base == base {
                metadata_bytes += 20;
                if let Some(owner) = segment_owner(memory, parts) {
                    segments.insert(base, owner);
                }
            }
        }
        // An interrupted query cannot prove old owners have disappeared.
        if cursor < 0x7fff_ffff_0000 { return None }
        Some(Self { segments, ranges, metadata_bytes })
    }

    fn owner_of(&self, address: u64) -> Option<u64> {
        let (_, &(end, allocation)) = self.ranges.range(..=address).next_back()?;
        if address >= end { return None }
        self.segments.get(&allocation).copied()
    }

    fn family(&self, heap: u64) -> BTreeSet<u64> {
        self.segments.iter().filter_map(|(&base, &owner)| (owner == heap).then_some(base)).collect()
    }

    fn current_family(&self, old: &EffectIndex) -> Option<BTreeSet<u64>> {
        let family = match old.heap {
            Some(heap) => {
                let family = self.family(heap);
                if !family.contains(&heap) { return None }
                family
            }
            // A cold, empty project establishes no preferred heap. Consider
            // every identified segment until live roots prove a single owner.
            None => self.segments.keys().copied().collect(),
        };
        if family.is_empty() { return None }
        // A completely released segment cannot hold a live menu. Only a
        // still-committed segment with an unconfirmed owner needs a new pass.
        for base in old.segments.difference(&family) {
            if self.ranges.values().any(|&(_, allocation)| allocation == *base) { return None }
        }
        Some(family)
    }
}

impl EffectIndex {
    // Only a complete empty search can seed this directory. It contains no
    // menu addresses and cannot prove coverage of a live tree by itself.
    pub(crate) fn from_empty(directory: Directory, identity: &DiscoveryIdentity, table: u64) -> Option<Self> {
        if directory.segments.is_empty() { return None }
        Some(Self {
            identity: identity.clone(), table, heap: None, image: None,
            segments: directory.segments.into_keys().collect(), ranges: directory.ranges, roots: Vec::new(),
        })
    }

    pub(crate) fn matches(&self, roots: &[RootLink]) -> bool {
        !roots.is_empty() && self.roots == roots
    }

    // An empty project has no live roots to retain. Keep only the allocation
    // family that was just verified so the next effect can reuse old storage.
    pub(crate) fn without_roots(&self, directory: Directory) -> Option<Self> {
        let segments = directory.current_family(self)?;
        Some(Self {
            identity: self.identity.clone(), table: self.table, heap: self.heap,
            image: self.image.clone(), segments, ranges: directory.ranges, roots: Vec::new(),
        })
    }

    pub(crate) fn from_verified(
        directory: Directory, identity: &DiscoveryIdentity, table: u64,
        roots: &[RootLink], parades: &HashSet<u64>,
    ) -> Option<Self> {
        let heap = directory.owner_of(roots.first()?.address)?;
        if directory.segments.get(&heap) != Some(&heap) || parades.is_empty()
            || !roots.iter().all(|r| parades.contains(&r.parent) && directory.owner_of(r.address) == Some(heap))
            || !parades.iter().all(|&p| directory.owner_of(p) == Some(heap))
        {
            return None;
        }
        Some(Self {
            identity: identity.clone(), table, heap: Some(heap), image: None,
            segments: directory.family(heap), ranges: directory.ranges, roots: roots.to_vec(),
        })
    }

    pub(crate) fn changes(
        &self, directory: &Directory, layout: &[(Region, u64)], identity: &DiscoveryIdentity, table: u64,
    ) -> Option<ChangeSet> {
        if identity != &self.identity || table != self.table { return None }
        let family = directory.current_family(self)?;
        let mut changes = ChangeSet {
            regions: Vec::new(), heap_bytes: 0, new_bytes: 0,
            metadata_bytes: directory.metadata_bytes, segments: family.len(),
        };
        for &(region, allocation) in layout {
            if !eligible_region(&region) { continue }
            if family.contains(&allocation) {
                changes.heap_bytes += region.size as u64;
                changes.regions.push(region);
            } else {
                self.add_commits(&mut changes, region, allocation);
            }
        }
        Some(changes)
    }

    // VirtualQueryEx can merge a newly committed page with an existing
    // multi-megabyte range. Subtract only spans of the very same allocation
    // and include headers straddling either edge of a new span.
    fn add_commits(&self, changes: &mut ChangeSet, region: Region, allocation: u64) {
        let mut cursor = region.base;
        let end = region.end();
        let mut append = |start: u64, stop: u64| {
            let overlap = PARADE_SCAN_OVERLAP as u64;
            let base = start.saturating_sub(overlap).max(region.base);
            let size = (stop.saturating_add(overlap).min(end) - base) as usize;
            changes.new_bytes += size as u64;
            changes.regions.push(Region { base, size, ..region });
        };
        let lower = self.ranges.range(..=cursor).next_back().map_or(cursor, |(&base, _)| base);
        for (&start, &(stop, owner)) in self.ranges.range(lower..end) {
            if owner != allocation || stop <= cursor { continue }
            if start > cursor { append(cursor, start); }
            cursor = stop;
            if cursor >= end { return }
        }
        if cursor < end { append(cursor, end); }
    }

    // Addresses alone cannot distinguish a freed slot from its replacement.
    // Count pages containing changed effect headers, never arbitrary AE writes.
    pub(crate) fn root_delta(&self, roots: &[RootLink], stats: &mut crate::ParadeSearchStats) {
        let mut dirty = BTreeSet::new();
        for root in roots {
            if self.roots.binary_search(root).is_ok() { continue }
            dirty.insert(root.address / PAGE);
            stats.added_roots += 1;
            if self.roots.binary_search_by_key(&root.address, |r| r.address).is_ok() {
                stats.reused_root_slots += 1;
            }
        }
        for root in &self.roots {
            if roots.binary_search(root).is_err() {
                dirty.insert(root.address / PAGE);
                stats.removed_roots += 1;
            }
        }
        stats.changed_root_pages = dirty.len();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{MEM_COMMIT, MEM_PRIVATE, PAGE_READWRITE};
    use std::io;

    const HEAP: u64 = 0x10000;
    const SIBLING: u64 = 0x20000;
    const OTHER: u64 = 0x30000;

    fn region(base: u64, size: u64) -> Region {
        Region { base, size: size as usize, protect: PAGE_READWRITE, kind: MEM_PRIVATE, state: MEM_COMMIT }
    }

    fn identity() -> DiscoveryIdentity {
        DiscoveryIdentity {
            pid: 7, creation_time: 123, image: "AfterFX.exe".into(), flt_sha: "A".into(),
            tdb_sha: "B".into(), match_pool: 0x4200,
        }
    }

    fn directory() -> Directory {
        Directory {
            segments: BTreeMap::from([(HEAP, HEAP), (SIBLING, HEAP), (OTHER, OTHER)]),
            ranges: BTreeMap::from([
                (HEAP, (HEAP + PAGE, HEAP)), (SIBLING, (SIBLING + PAGE, SIBLING)),
                (OTHER, (OTHER + PAGE, OTHER)), (OTHER + PAGE * 2, (OTHER + PAGE * 3, OTHER)),
            ]),
            metadata_bytes: 60,
        }
    }

    fn index() -> EffectIndex {
        EffectIndex::from_verified(directory(), &identity(), 42, &[link(HEAP + 128), link(HEAP + 512)],
            &HashSet::from([HEAP + 64])).unwrap()
    }

    fn link(address: u64) -> RootLink {
        RootLink { address, parent: HEAP + 64, guid: [1; 16] }
    }

    #[test]
    fn an_empty_first_pass_tracks_all_heaps_until_the_first_effect_has_an_owner() {
        let cold = EffectIndex::from_empty(directory(), &identity(), 42).unwrap();
        assert!(cold.heap.is_none());
        assert!(!cold.matches(&[]));
        let map = [(region(HEAP, PAGE), HEAP), (region(SIBLING, PAGE), SIBLING),
            (region(OTHER, PAGE), OTHER)];
        let changes = cold.changes(&directory(), &map, &identity(), 42).unwrap();
        assert_eq!(changes.regions, map.map(|(r, _)| r));
        assert_eq!(changes.new_bytes, 0);
        let link = RootLink { address: OTHER + 256, parent: OTHER + 64, guid: [7; 16] };
        let live = EffectIndex::from_verified(directory(), &identity(), 42, &[link],
            &HashSet::from([link.parent])).unwrap();
        assert_eq!(live.heap, Some(OTHER));
        assert_eq!(live.changes(&directory(), &map, &identity(), 42).unwrap().regions, [map[2].0]);
        let mut invalid = directory();
        invalid.segments.remove(&OTHER);
        assert!(cold.changes(&invalid, &map, &identity(), 42).is_none());
        invalid.segments.clear();
        assert!(EffectIndex::from_empty(invalid, &identity(), 42).is_none());
    }

    #[test]
    fn old_empty_segments_are_checked_even_when_no_allocation_grew() {
        let index = index();
        let map = [(region(HEAP, PAGE), HEAP), (region(SIBLING, PAGE), SIBLING),
            (region(OTHER, PAGE), OTHER)];
        let plan = index.changes(&directory(), &map, &identity(), 42).unwrap();
        assert_eq!(plan.regions, vec![map[0].0, map[1].0]);
        assert_eq!(plan.new_bytes, 0);
        let mut stats = crate::ParadeSearchStats::default();
        index.root_delta(&[link(HEAP + 512), link(SIBLING + 64)], &mut stats);
        assert_eq!((stats.added_roots, stats.removed_roots), (1, 1));
        assert_eq!(stats.changed_root_pages, 2);
    }

    #[test]
    fn two_replacements_without_a_new_commit_dirty_only_the_original_page() {
        let index = index();
        let mut stats = crate::ParadeSearchStats::default();
        let mut current = index.roots.clone();
        current[0].guid = [2; 16];
        current[1].parent = SIBLING + 8;
        index.root_delta(&current, &mut stats);
        assert_eq!((stats.added_roots, stats.removed_roots), (2, 2));
        assert_eq!(stats.reused_root_slots, 2);
        assert_eq!(stats.changed_root_pages, 1);
    }

    #[test]
    fn merged_commits_read_only_the_gap_and_headers_crossing_its_edges() {
        let index = index();
        let destination = region(OTHER, PAGE * 3);
        let changes = index.changes(&directory(), &[(destination, OTHER)], &identity(), 42).unwrap();
        let overlap = PARADE_SCAN_OVERLAP as u64;
        assert_eq!(changes.regions, [region(OTHER + PAGE - overlap, PAGE + 2 * overlap)]);
        let replaced = index.changes(&directory(), &[(destination, OTHER - PAGE)], &identity(), 42).unwrap();
        assert_eq!(replaced.regions, [destination]);
        let split = region(OTHER + 128, PAGE - 128);
        assert!(index.changes(&directory(), &[(split, OTHER)], &identity(), 42).unwrap().regions.is_empty());
    }

    #[test]
    fn returning_from_an_empty_project_keeps_the_family_but_no_live_objects() {
        let empty = index().without_roots(directory()).unwrap();
        assert!(empty.roots.is_empty());
        let map = [(region(SIBLING, PAGE), SIBLING)];
        assert_eq!(empty.changes(&directory(), &map, &identity(), 42).unwrap().heap_bytes, PAGE);
        let mut changed = directory();
        changed.segments.remove(&HEAP);
        assert!(empty.without_roots(changed).is_none());
    }

    #[test]
    fn fully_released_segment_does_not_invalidate_surviving_storage() {
        let mut dir = directory();
        dir.segments.remove(&SIBLING);
        assert!(dir.current_family(&index()).is_none());
        dir.ranges.remove(&SIBLING);
        assert_eq!(dir.current_family(&index()), Some(BTreeSet::from([HEAP])));
    }

    #[test]
    fn stale_segments_mixed_owners_and_process_reuse_reject_the_index() {
        let index = index();
        let mut changed = identity();
        changed.creation_time += 1;
        assert!(index.changes(&directory(), &[], &changed, 42).is_none());
        assert!(index.changes(&directory(), &[], &identity(), 55).is_none());
        let mut dir = directory();
        dir.segments.insert(SIBLING, OTHER);
        assert!(index.changes(&dir, &[], &identity(), 42).is_none());
        assert!(EffectIndex::from_verified(dir, &identity(), 42, &[link(HEAP + 128)],
            &HashSet::from([HEAP + 64, OTHER + 64])).is_none());
    }

    struct Header { base: u64, pages: u32 }

    impl ReadOnlyMemory for Header {
        fn read(&self, address: u64, size: usize) -> io::Result<Vec<u8>> {
            assert_eq!((address, size), (HEAP + 40, 20));
            let mut fields = HEAP.to_le_bytes().to_vec();
            fields.extend(self.base.to_le_bytes());
            fields.extend(self.pages.to_le_bytes());
            Ok(fields)
        }
        fn region_at(&self, _: u64) -> Option<Region> { None }
        fn regions(&self) -> Vec<Region> { Vec::new() }
    }

    #[test]
    fn header_must_describe_the_observed_reservation_and_map_must_be_complete() {
        let memory = Header { base: HEAP, pages: 1 };
        let first = (region(HEAP, PAGE), HEAP);
        let tail = (Region { state: RESERVED, ..region(HEAP + PAGE, PAGE) }, HEAP);
        assert_eq!(segment_owner(&memory, &[first, tail]), Some(HEAP));
        assert_eq!(segment_owner(&Header { base: OTHER, pages: 1 }, &[first]), None);
        assert_eq!(segment_owner(&Header { base: HEAP, pages: 3 }, &[first]), None);
        let zero = (Region { state: 0, ..region(0, HEAP) }, 0);
        assert!(Directory::from_map(&memory, &[zero, first, tail]).is_none());
        assert!(Directory::from_map(&memory, &[zero, tail]).is_none());
    }
}
