//! Incremental, read-only parameter discovery.
//!
//! The state owns only region cursors and target identity. It never owns a
//! process handle and exposes no write operation; callers pass the same
//! [`Catalog`] and a [`ReadOnlyMemory`] implementation used by the scanner.

use std::{
    collections::HashSet,
    sync::Arc,
    time::{Duration, Instant},
};

use windows_sys::Win32::System::Memory::{PAGE_NOCACHE, PAGE_WRITECOMBINE};

use crate::{
    Catalog, ParameterRow, Profile, ReadOnlyMemory, Region, Result,
    host::{Module, Process},
    read::{BLOCK, MEM_COMMIT, MEM_PRIVATE, PAGE_GUARD, PARADE_SCAN_OVERLAP, parade_parents},
};

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DiscoveryIdentity {
    pub pid: u32,
    pub creation_time: u64,
    pub image: String,
    pub flt_sha: String,
    pub tdb_sha: String,
    pub match_pool: u64,
}

impl DiscoveryIdentity {
    pub fn from_process(process: &Process, profile: &Profile, match_pool: u64) -> Self {
        Self {
            pid: process.pid(),
            creation_time: process.creation_time(),
            image: process.image().to_string_lossy().into_owned(),
            flt_sha: profile.flt_sha.clone(),
            tdb_sha: profile.tdb_sha.clone(),
            match_pool,
        }
    }

    pub fn key(&self) -> String {
        format!(
            "{}|{}|{}|{}|{}|{}",
            self.pid, self.creation_time, self.image, self.flt_sha, self.tdb_sha, self.match_pool
        )
    }
}

pub struct DiscoveryOptions {
    pub deadline: Option<Instant>,
    pub cancel: Option<Arc<dyn Fn() -> bool + Send + Sync>>,
    pub rescan_interval: Duration,
    pub visible_streams: Vec<u64>,
}

impl Default for DiscoveryOptions {
    fn default() -> Self {
        Self {
            deadline: None,
            cancel: None,
            rescan_interval: Duration::from_secs(5),
            visible_streams: Vec::new(),
        }
    }
}

#[derive(Clone, Debug)]
pub struct DiscoveryResult {
    pub identity: DiscoveryIdentity,
    pub identity_changed: bool,
    pub parades: HashSet<u64>,
    pub roots: Vec<u64>,
    pub visible_roots: HashSet<u64>,
    pub rows: Vec<ParameterRow>,
    pub pending: bool,
    pub rows_pending: bool,
    pub discovery_pending: bool,
    pub cache_hits: usize,
    pub regions_total: usize,
    pub regions_scanned: usize,
    pub parades_found: usize,
    pub roots_found: usize,
    pub rows_found: usize,
}

#[derive(Clone, Debug, Default)]
pub struct DiscoveryState {
    effect_index: Option<Arc<crate::EffectIndex>>,
    search_stats: Option<crate::ParadeSearchStats>,
    identity: Option<DiscoveryIdentity>,
    layout: Option<DiscoveryLayout>,
    regions: Arc<[Region]>,
    index: usize,
    offset: usize,
    parades: HashSet<u64>,
    done: bool,
    next_rescan: Option<Instant>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct DiscoveryLayout {
    pub flt: Module,
    pub tdb: Module,
    pub profile: Profile,
    pub root_vtable: u64,
}

impl DiscoveryState {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn with_effect_index(effect_index: Option<Arc<crate::EffectIndex>>) -> Self {
        Self { effect_index, ..Self::default() }
    }

    pub fn search_stats(&self) -> Option<&crate::ParadeSearchStats> {
        self.search_stats.as_ref()
    }

    pub(crate) fn coverage(
        &self, parades: &HashSet<u64>, roots: &[crate::effect_index::RootLink],
    ) -> Option<&crate::EffectIndex> {
        if !self.done || self.parades != *parades || !self.search_stats.as_ref()?.complete() { return None }
        self.effect_index.as_deref().filter(|map| map.matches(roots))
    }

    pub fn checked_map(&self) -> Option<Arc<crate::EffectIndex>> {
        if !self.done || !self.search_stats.as_ref()?.complete() { return None }
        self.effect_index.clone()
    }

    pub fn identity(&self) -> Option<&DiscoveryIdentity> {
        self.identity.as_ref()
    }

    pub(crate) fn parades_for(
        &self,
        identity: &DiscoveryIdentity,
        flt: &Module, tdb: &Module, profile: &Profile, root_vtable: u64,
    ) -> Option<&HashSet<u64>> {
        let current = self.layout.as_ref()?;
        (self.identity.as_ref() == Some(identity) && &current.flt == flt && &current.tdb == tdb
            && &current.profile == profile && current.root_vtable == root_vtable)
            .then_some(&self.parades)
    }

    pub(crate) fn scan_with_layout(
        &mut self,
        memory: &Process,
        catalog: &Catalog,
        identity: &DiscoveryIdentity,
        layout: DiscoveryLayout,
        options: &DiscoveryOptions,
    ) -> Result<DiscoveryResult> {
        let layout_changed = self
            .layout
            .as_ref()
            .is_some_and(|previous| previous != &layout);
        if layout_changed {
            self.reset();
        }
        // The background worker has no deadline. Keep its verified map so
        // the next edit compares against this pass, not the last button click.
        let fresh = options.deadline.is_none() && options.cancel.is_none() && self.identity.is_none();
        let mut directory = None;
        if fresh {
            let index = self.effect_index.as_deref().filter(|_| layout.profile.version == "25.5.0.4");
            let (parades, stats, map) = catalog.search_parades(memory, index.map(|i| (i, identity)), index.is_some())?;
            directory = map;
            if !stats.complete() {
                return Err(crate::ScanError::Message("后台菜单扫描未完整读取".into()));
            }
            self.search_stats = Some(stats);
            self.parades = parades;
            self.identity = Some(identity.clone());
            self.done = true;
            self.next_rescan = Some(Instant::now() + options.rescan_interval);
        }
        let mut result = self.scan_inner(memory, catalog, identity, options, fresh)?;
        if fresh && !result.pending && let Some(stats) = self.search_stats.as_mut() {
            let previous = self.effect_index.take();
            if let (Some(old), Some(map)) = (previous, directory) {
                let links = catalog.root_links(&self.parades)?;
                if !links.iter().map(|r| r.address).eq(result.roots.iter().copied()) {
                    return Err(crate::ScanError::Message("后台读取期间菜单归属发生变化".into()));
                }
                old.root_delta(&links, stats);
                if links.is_empty() && self.parades.is_empty() && stats.is_incremental() {
                    self.effect_index = old.without_roots(map).map(Arc::new);
                } else if !links.is_empty() {
                    if let Some(mut index) = crate::EffectIndex::from_verified(
                        map, identity, catalog.root_vtable(), &links, &self.parades,
                    ) {
                        index.image = old.image.clone();
                        self.effect_index = Some(Arc::new(index));
                    } else if stats.is_incremental() {
                        eprintln!("Background menu allocation changed, verifying the full catalog");
                        self.reset();
                        return self.scan_with_layout(memory, catalog, identity, layout, options);
                    }
                }
            }
        }
        self.layout = Some(layout);
        result.identity_changed |= layout_changed;
        Ok(result)
    }

    pub fn reset(&mut self) {
        *self = Self::default();
    }

    pub fn is_pending(&self) -> bool {
        !self.done
    }

    pub fn request_rescan(&mut self) {
        self.next_rescan = None;
    }

    /// Advance the read-only discovery state and return the current rows.
    ///
    /// A deadline or cancellation returns the rows known so far and keeps the
    /// cursor so the next call resumes. A changed target identity drops every
    /// cached address before scanning.
    pub fn scan(
        &mut self,
        memory: &dyn ReadOnlyMemory,
        catalog: &Catalog,
        identity: &DiscoveryIdentity,
        options: &DiscoveryOptions,
    ) -> Result<DiscoveryResult> {
        self.scan_inner(memory, catalog, identity, options, false)
    }

    fn scan_inner(
        &mut self,
        memory: &dyn ReadOnlyMemory,
        catalog: &Catalog,
        identity: &DiscoveryIdentity,
        options: &DiscoveryOptions,
        fresh: bool,
    ) -> Result<DiscoveryResult> {
        let now = Instant::now();
        let identity_changed = self
            .identity
            .as_ref()
            .is_some_and(|previous| previous != identity);
        if self.identity.as_ref() != Some(identity) {
            self.reset();
            self.identity = Some(identity.clone());
        }

        let (visible_parades, visible_roots) = catalog.visible_parades(&options.visible_streams)?;
        self.parades.extend(visible_parades);
        self.parades.retain(|parade| catalog.is_parade(*parade));

        // A project switch can replace all parades without changing the process identity.
        // An empty result from this very pass is already current. Do not
        // immediately run a second full scan of a newly opened blank project.
        if !fresh && ((self.regions.is_empty() && !self.done)
            || (self.done
                && (self.parades.is_empty()
                    || self.next_rescan.is_none_or(|deadline| now >= deadline))))
        {
            self.fill_regions(memory);
        }

        let cache_hits = usize::from(self.done);
        if !self.done {
            self.scan_regions(memory, catalog, options)?;
        }

        let mut roots = catalog.roots(&self.parades).inspect_err(|_| self.recover_scan())?;
        if !visible_roots.is_empty() {
            roots.extend(&visible_roots);
            roots.sort_unstable();
            roots.dedup();
        }
        let mut rows = catalog.popup_rows(&roots).inspect_err(|_| self.recover_scan())?;
        if !visible_roots.is_empty() {
            rows.sort_by_key(|row| !visible_roots.contains(&row.parent));
        }

        let pending = !self.done;
        let regions_scanned = self
            .index
            .saturating_add(usize::from(self.offset > 0))
            .min(self.regions.len());
        Ok(DiscoveryResult {
            identity: identity.clone(),
            identity_changed,
            parades_found: self.parades.len(),
            roots_found: roots.len(),
            rows_found: rows.len(),
            parades: self.parades.clone(),
            roots,
            visible_roots,
            rows,
            pending,
            rows_pending: false,
            discovery_pending: pending,
            cache_hits,
            regions_total: self.regions.len(),
            regions_scanned,
        })
    }

    /// Drop addresses that failed a structural check and rescan on the next
    /// call. A transient AE ownership change must not wedge discovery on a
    /// stale parade/root forever.
    fn recover_scan(&mut self) {
        self.search_stats = None;
        self.parades.clear();
        self.index = 0;
        self.offset = 0;
        self.done = false;
        self.next_rescan = None;
    }

    fn fill_regions(&mut self, memory: &dyn ReadOnlyMemory) {
        self.search_stats = None;
        let mut regions: Vec<Region> = memory
            .regions()
            .into_iter()
            .filter(eligible_region)
            .collect();
        regions.sort_by_key(|region| region.size);
        self.regions = regions.into();
        self.index = 0;
        self.offset = 0;
        self.done = self.regions.is_empty();
        self.next_rescan = None;
    }

    fn scan_regions(
        &mut self,
        memory: &dyn ReadOnlyMemory,
        catalog: &Catalog,
        options: &DiscoveryOptions,
    ) -> Result<()> {
        let pattern = catalog.root_vtable().to_le_bytes();
        let mut data = Vec::new();
        while self.index < self.regions.len() {
            let region = self.regions[self.index];
            let size = region.size;
            while self.offset < size {
                if stopped(options) {
                    return Ok(());
                }
                let offset = self.offset;
                let read_size = (BLOCK + PARADE_SCAN_OVERLAP).min(size - offset);
                let address = region.base + offset as u64;
                if data.len() < read_size {
                    data.resize(read_size, 0);
                }
                let chunk = &mut data[..read_size];
                if memory.read_into(address, chunk).is_ok() {
                    for parent in parade_parents(address, chunk, pattern) {
                        if parent != 0
                            && parent % 8 == 0
                            && !self.parades.contains(&parent)
                            && catalog.is_parade(parent)
                        {
                            self.parades.insert(parent);
                        }
                    }
                }
                self.offset = offset.saturating_add(BLOCK).min(size);
            }
            self.index += 1;
            self.offset = 0;
        }
        self.done = true;
        self.next_rescan = Some(Instant::now() + options.rescan_interval);
        Ok(())
    }
}

pub(crate) fn eligible_region(region: &Region) -> bool {
    // AE's typed effect groups live in ordinary heap storage. Reading the
    // write-combined buffers dominated discovery in the 25.5.0.4 timing trace.
    region.size > 0
        && region.state == MEM_COMMIT
        && region.kind == MEM_PRIVATE
        && region.protect & (PAGE_GUARD | PAGE_NOCACHE | PAGE_WRITECOMBINE) == 0
        && matches!(region.protect & 0xFF, 0x04 | 0x08)
}

fn stopped(options: &DiscoveryOptions) -> bool {
    options.cancel.as_ref().is_some_and(|cancel| cancel())
        || options
            .deadline
            .is_some_and(|deadline| Instant::now() >= deadline)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn excludes_device_buffers_even_if_the_low_byte_looks_writable() {
        let region = |protect| Region {
            base: 0x10000, size: 4096, state: MEM_COMMIT, kind: MEM_PRIVATE, protect,
        };
        for access in [0x04, 0x08] {
            assert!(eligible_region(&region(access)));
            for modifier in [PAGE_GUARD, PAGE_NOCACHE, PAGE_WRITECOMBINE] {
                assert!(!eligible_region(&region(access | modifier)));
            }
        }
    }
}
