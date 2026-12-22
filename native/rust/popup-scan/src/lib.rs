//! Read-only discovery of AE popup definitions. Cached addresses must still
//! pass the current module, owner, vtable and alias checks.

#![cfg(windows)]

use std::{
    collections::{HashMap, HashSet},
    path::Path,
    sync::atomic::AtomicBool,
    time::Instant,
};

use aelocalizer_guard_profile::{
    adapt::verify_popup_layout, known_version, parade_vtable, popup_profile,
};

use crate::catalog::validate_tdb_layout;
use crate::host::digest_file;
use crate::read::{decode_text, read_array, read_cstring, read_u64};

pub mod catalog;
pub mod discovery;
mod effect_index;
mod host;
pub mod profile;
mod read;

pub use catalog::{Catalog, ParadeSearchStats, ParameterEntry, ParameterRow};
pub use discovery::{DiscoveryIdentity, DiscoveryOptions, DiscoveryResult, DiscoveryState};
pub use effect_index::EffectIndex;
pub use host::{Module, Process, Region, MAX_USER_ADDRESS};
pub use profile::{AdoptedProfile, Profile, adopted_profile_path, load_adopted_profile};
pub use read::{ReadOnlyMemory, MEM_COMMIT, MEM_PRIVATE, PAGE_READWRITE, PAGE_GUARD};

use serde::{Deserialize, Serialize};
use thiserror::Error;

pub use aelocalizer_guard_profile::profile::POPUP_FIELD_OFFSET;
pub const POPUP_RECORD_MAX_BYTES: usize = 65536;

#[derive(Debug, Error)]
pub enum ScanError {
    #[error("后台菜单扫描已取消")]
    Cancelled,
    #[error("{0}")]
    Message(String),
    #[error(transparent)]
    Profile(#[from] aelocalizer_guard_profile::pe::ProfileError),
    #[error(transparent)]
    Io(#[from] std::io::Error),
}

pub type Result<T> = std::result::Result<T, ScanError>;

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PopupRecord {
    pub effect_match_name: String,
    pub match_name: String,
    pub address: u64,
    pub guid: String,
    pub parent: u64,
    pub pointer: u64,
    pub offset: u64,
    pub raw: String,
    pub original: String,
    pub text: String,
    pub capacity: u64,
}

#[derive(Clone, Debug, Serialize)]
pub struct ScanTimings {
    pub profile_us: u128,
    pub modules_us: u128,
    pub image_us: u128,
    pub image_identical: bool,
    pub match_pool_us: u128,
    pub parade_search_us: u128,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub parade_search: Option<ParadeSearchStats>,
    pub root_walk_us: u128,
    pub parameter_walk_us: u128,
    pub named_tree_us: Option<u128>,
    pub popup_record_parse_us: u128,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ScanDiagnostics {
    pub read_only: bool,
    pub process_writable: bool,
    pub parades: usize,
    pub roots: usize,
    pub rows: usize,
    pub records: usize,
    pub vt_mismatch: usize,
    pub ptr_invalid: usize,
    pub alias_conflicts: usize,
    pub scan_millis: u128,
    pub timings: ScanTimings,
    pub popup_vt_rva: u64,
    pub root_vtable_rva: u64,
    pub match_pool_rva: u64,
    pub match_pool_discovered: bool,
    pub encoding: String,
    pub profile_version: String,
    pub profile_flt_sha: String,
    pub profile_tdb_sha: String,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ScanResult {
    pub schema: &'static str,
    pub pid: u32,
    pub creation_time: u64,
    pub image: String,
    pub ae_version: String,
    pub afterfxlib_sha256: String,
    pub flt_sha256: String,
    pub tdb_sha256: String,
    pub popup_vt: u64,
    pub root_vtable: u64,
    pub match_pool: u64,
    pub diagnostics: ScanDiagnostics,
    pub records: Vec<PopupRecord>,
    #[serde(skip)]
    pub parameter_rows: Vec<ParameterRow>,
    #[serde(skip)]
    pub parade_cache: ParadeCache,
    #[serde(skip)]
    pub reused_parades: bool,
    #[serde(skip)]
    pub visible_roots: usize,
    #[serde(skip)]
    pub conflicting_pointers: HashSet<u64>,
    #[serde(skip)]
    pub effect_index: Option<EffectIndex>,
}

/// Process-local search hints. A cached address never bypasses root, owner,
/// alias or byte validation in the scanner and writer.
#[derive(Clone, Debug)]
pub struct ParadeCache {
    identity: DiscoveryIdentity,
    image: Option<std::sync::Arc<host::ModuleImage>>,
    modules: Vec<Module>,
    afterfxlib_sha: String,
    profile: Profile,
    adopted: Option<AdoptedProfile>,
    popup_vt: u64,
    root_vtable: u64,
    parades: HashSet<u64>,
    roots: Vec<u64>,
    complete_index: bool,
    excluded: HashSet<u64>,
}

struct ScanHints<'a> {
    cache: &'a ParadeCache,
    discovery: &'a DiscoveryState,
    visible_streams: &'a [u64],
}

/// One-shot CEP discovery hints. No text, pointers to strings, writable
/// descriptions or profiles cross the service boundary.
#[derive(Serialize, Deserialize)]
pub struct MenuIndex {
    pid: u32,
    created: u64,
    table: u64,
    parades: HashSet<u64>,
    roots: Vec<u64>,
    excluded: HashSet<u64>,
}

impl ScanResult {
    // Only the compact in-process map is needed while the connected panel
    // waits for its first click. Do not retain the module image in the service.
    pub fn take_effect_map(&mut self) -> Option<EffectIndex> {
        let mut map = self.effect_index.take()?;
        map.image = None;
        Some(map)
    }

    pub fn menu_index(self) -> Option<MenuIndex> {
        let cache = self.parade_cache;
        (self.ae_version == "25.5.0.4" && cache.complete_index && cache.adopted.is_none()
            && self.diagnostics.timings.parade_search.as_ref().is_some_and(ParadeSearchStats::complete)
            && !cache.roots.is_empty()).then_some(MenuIndex {
            pid: self.pid, created: self.creation_time, table: cache.root_vtable,
            parades: cache.parades, roots: cache.roots, excluded: cache.excluded,
        })
    }
}

pub fn scan_prepared(pid: u32, data_root: &Path, index: &MenuIndex) -> Result<Option<ScanResult>> {
    scan_impl(pid, data_root, false, None, Some(index), None, None)
}

pub fn scan(pid: u32, data_root: &Path) -> Result<ScanResult> {
    scan_changes(pid, data_root, None)
}

/// Inspect the current allocation directory, including previously empty
/// space in old effect segments. An unusable index triggers a fresh search.
pub fn scan_changes(pid: u32, data_root: &Path, previous: Option<&EffectIndex>) -> Result<ScanResult> {
    scan_impl(pid, data_root, true, None, None, None, previous).map(|scan| scan.expect("discovery requested"))
}

/// Start scanning a built-in layout while the independently verified agent attaches.
/// An adapted build must wait until the agent has verified and adopted its profile.
pub fn scan_builtin(pid: u32, data_root: &Path) -> Result<ScanResult> {
    scan_builtin_until(pid, data_root, None)
}

pub fn scan_builtin_until(pid: u32, data_root: &Path, stop: Option<&AtomicBool>) -> Result<ScanResult> {
    scan_builtin_changes_until(pid, data_root, stop, None)
}

pub fn scan_builtin_changes_until(
    pid: u32, data_root: &Path, stop: Option<&AtomicBool>, previous: Option<&EffectIndex>,
) -> Result<ScanResult> {
    scan_impl(pid, data_root, false, None, None, stop, previous)
        .map(|scan| scan.expect("built-in discovery requested"))
}

pub fn scan_cached(
    pid: u32,
    data_root: &Path,
    cache: &ParadeCache,
    discovery: &DiscoveryState,
    visible_streams: &[u64],
) -> Result<Option<ScanResult>> {
    scan_impl(pid, data_root, true, Some(ScanHints { cache, discovery, visible_streams }), None, None, None)
}

fn load_layout(
    process: &Process, modules: &[Module], data_root: &Path,
    [flt, tdb]: [&Module; 2], draw_sha: Option<&str>, allow_adopted: bool,
) -> Result<(Profile, Option<AdoptedProfile>)> {
    let flt_sha = digest_file(&flt.path)?;
    let version = known_version("flt", &flt_sha);
    if !version.is_empty() {
        if draw_sha.is_some_and(|sha| known_version("afterfxlib", sha) != version) {
            return Err(ScanError::Message("AfterFXLib.dll 与 FLT.dll 构建不匹配".into()));
        }
        let profile = Profile::load(data_root, &flt_sha)?;
        let tdb_sha = digest_file(&tdb.path)?;
        if !profile.tdb_sha.eq_ignore_ascii_case(&tdb_sha) {
            return Err(ScanError::Message(format!(
                "TDB.dll 构建不匹配：profile={} actual={tdb_sha}", profile.tdb_sha
            )));
        }
        return Ok((profile, None));
    }
    if !allow_adopted {
        return Err(ScanError::Message("popup scan requires an adopted profile".into()));
    }
    let draw = module(modules, "afterfxlib.dll")?;
    for item in [flt, tdb, draw] { verify_loaded_module(process.image(), modules, item)?; }
    let tdb_sha = digest_file(&tdb.path)?;
    let discovered;
    let draw_sha = match draw_sha {
        Some(sha) => sha,
        None => {
            discovered = digest_file(&draw.path)?;
            &discovered
        }
    };
    let adopted = load_adopted_profile(data_root, &flt_sha, &tdb_sha, draw_sha)?
        .ok_or_else(|| ScanError::Message("当前 AE 模块没有已验证的 Rust 适配".into()))?;
    Ok((adopted.layout.clone(), Some(adopted)))
}

fn scan_impl(
    pid: u32,
    data_root: &Path,
    allow_adopted: bool,
    hints: Option<ScanHints<'_>>,
    prepared: Option<&MenuIndex>,
    stop: Option<&AtomicBool>,
    previous: Option<&EffectIndex>,
) -> Result<Option<ScanResult>> {
    let started = Instant::now();
    let process = Process::attach_ae(pid)?;
    let modules = process.modules()?;
    let flt = module(&modules, "flt.dll")?;
    let tdb = module(&modules, "tdb.dll")?;
    let afterfxlib = module(&modules, "afterfxlib.dll")?;
    let modules_us = started.elapsed().as_micros();
    let stage = Instant::now();
    let prior_image = hints.as_ref().and_then(|h| h.cache.image.as_ref())
        .or_else(|| previous.and_then(|i| i.image.as_ref()));
    let (afterfxlib_sha, image) = host::ModuleImage::verified(&afterfxlib.path, prior_image)?;
    let image_identical = image.as_ref().zip(prior_image).is_some_and(|(a, b)| std::sync::Arc::ptr_eq(a, b));
    let image_us = stage.elapsed().as_micros();
    let (profile, adopted) = load_layout(
        &process, &modules, data_root, [flt, tdb], Some(&afterfxlib_sha), allow_adopted,
    )?;
    let (popup_vt_rva, root_vtable_rva) = derive_vtables(
        &process,
        tdb.base,
        &profile,
        || {
            if let Some(adopted) = &adopted {
                verify_adopted_popup(&process, &modules, tdb, adopted)?;
            }
            let popup = popup_profile(&flt.path, Some(&profile.flt_sha), adopted.is_some())?;
            value_u64(&popup, "vt_rva")
        },
        || root_vtable_rva(flt, &profile.flt_sha, adopted.as_ref()),
    )?;
    let popup_vt = flt.base.saturating_add(popup_vt_rva);
    let root_vtable = flt.base.saturating_add(root_vtable_rva);

    let profile_us = started.elapsed().as_micros();
    let stage = Instant::now();
    let mut catalog = Catalog::new_validated(&process, &profile, tdb.base, &tdb.path, root_vtable, adopted.is_some())?;
    catalog.stop = stop;
    let match_pool_us = stage.elapsed().as_micros();

    let identity = DiscoveryIdentity::from_process(&process, &profile, catalog.match_pool_rva());
    let mut relevant_modules = vec![flt.clone(), tdb.clone(), afterfxlib.clone()];
    if let Some(adopted) = &adopted
        && !adopted.popup_media_sha.is_empty()
    {
        relevant_modules.push(module(&modules, "mediafoundation.dll")?.clone());
    }
    let mut parade_cache = ParadeCache {
        identity,
        image,
        modules: relevant_modules,
        afterfxlib_sha: afterfxlib_sha.clone(),
        profile: profile.clone(),
        adopted,
        popup_vt,
        root_vtable,
        parades: HashSet::new(),
        roots: Vec::new(),
        complete_index: false,
        excluded: HashSet::new(),
    };
    let stage = Instant::now();
    let mut visible_roots = HashSet::new();
    let mut observed = None;
    let trackable = profile.version == "25.5.0.4" && parade_cache.adopted.is_none();
    let previous = previous.filter(|_| trackable);
    let mut directory = None;
    let mut parade_search = if let Some(index) = prepared {
        if profile.version != "25.5.0.4" || index.pid != pid || index.created != process.creation_time()
            || index.table != root_vtable || index.roots.is_empty() || index.parades.is_empty()
            || !index.parades.iter().all(|&p| catalog.is_parade(p)) {
            return Ok(None);
        }
        parade_cache.parades.clone_from(&index.parades);
        None
    } else if let Some(hints) = &hints {
        if !parade_cache.same_layout(hints.cache) { return Ok(None) }
        let (mut parades, roots) = catalog.visible_parades(hints.visible_streams)?;
        if !hints.visible_streams.is_empty() && roots.is_empty() { return Ok(None) }
        visible_roots = roots;
        parades.extend(&hints.cache.parades);
        if let Some(discovered) = hints.discovery.parades_for(&parade_cache.identity, flt, tdb, &profile, root_vtable) {
            parades.extend(discovered);
            observed = Some(hints.discovery);
        }
        parades.retain(|&parade| catalog.is_parade(parade));
        parade_cache.parades = parades;
        None
    } else {
        let (parades, stats, map) = catalog.search_parades(
            &process, previous.map(|p| (p, &parade_cache.identity)), trackable,
        )?;
        directory = map;
        parade_cache.parades = parades;
        Some(stats)
    };
    let parade_search_us = stage.elapsed().as_micros();
    let stage = Instant::now();
    let links = catalog.root_links(&parade_cache.parades)?;
    parade_cache.roots = links.iter().map(|root| root.address).collect();
    if let (Some(index), Some(stats)) = (previous, &mut parade_search) {
        index.root_delta(&links, stats);
    }
    let latest = observed.and_then(|d| d.coverage(&parade_cache.parades, &links));
    // Coverage belongs to a complete pass over exactly the same live
    // trees, either from the last click or from a finished discovery.
    parade_cache.complete_index = match &hints {
        Some(hints) => (hints.cache.complete_index
            && hints.cache.parades == parade_cache.parades
            && hints.cache.roots == parade_cache.roots)
            || (trackable && latest.is_some()),
        None => prepared.map_or_else(|| parade_search.as_ref().is_some_and(|stats| stats.complete()),
            |index| index.roots == parade_cache.roots),
    };
    if let Some(hints) = &hints {
        let roots = &parade_cache.roots;
        if roots.is_empty() || (visible_roots.is_empty()
            && !roots.iter().any(|root| hints.cache.roots.binary_search(root).is_ok())) {
            return Ok(None);
        }
    }
    let root_walk_us = stage.elapsed().as_micros();
    let stage = Instant::now();
    let (rows, named_tree_us) = catalog.timed_popup_rows(&parade_cache.roots)?;
    let parameter_walk_us = stage.elapsed().as_micros();
    let stage = Instant::now();
    let (mut records, vt_mismatch, ptr_invalid, conflicting_pointers) =
        collect_popup_records(&process, &rows, popup_vt, &profile.encoding)?;
    // Shared definitions stay excluded from writes. Their set must also
    // remain identical before reusing the previous index for restoration.
    parade_cache.complete_index &= ptr_invalid == 0
        && hints.as_ref().is_none_or(|h| h.cache.excluded == conflicting_pointers);
    if let Some(h) = &hints && h.cache.complete_index && !parade_cache.complete_index {
        eprintln!("Menu cache needs recheck: group change={}, root change={}, alias change={}, invalid pointers={ptr_invalid}",
            h.cache.parades != parade_cache.parades, h.cache.roots != parade_cache.roots,
            h.cache.excluded != conflicting_pointers);
    }
    parade_cache.excluded.clone_from(&conflicting_pointers);
    if prepared.is_some_and(|index| !parade_cache.complete_index || index.excluded != conflicting_pointers) {
        return Ok(None);
    }
    let mut effect_index = latest.filter(|_| trackable && parade_cache.complete_index).cloned();
    if trackable && hints.is_none() && parade_cache.complete_index && links.is_empty()
        && parade_cache.parades.is_empty() && let Some(stats) = parade_search.as_ref()
    {
        effect_index = directory.and_then(|map| {
            if stats.is_incremental() {
                previous?.without_roots(map)
            } else {
                EffectIndex::from_empty(map, &parade_cache.identity, root_vtable)
            }
        });
        if let Some(index) = &mut effect_index {
            index.image = parade_cache.image.clone();
        }
    } else if trackable && hints.is_none() && parade_cache.complete_index && !links.is_empty() {
        if prepared.is_some() {
            directory = effect_index::Directory::from_map(&process, &process.allocated_regions());
        }
        effect_index = directory.and_then(|map| EffectIndex::from_verified(
            map, &parade_cache.identity, root_vtable, &links, &parade_cache.parades,
        ));
        if let Some(index) = &mut effect_index {
            index.image = parade_cache.image.clone();
        } else {
            eprintln!("Menu discovery has no confirmed allocation family, keeping a full search");
            if parade_search.as_ref().is_some_and(ParadeSearchStats::is_incremental) {
                return scan_impl(pid, data_root, allow_adopted, None, None, stop, None);
            }
        }
    }
    // Keep the alias prepass over every known owner, then apply visible owners first.
    if !visible_roots.is_empty() {
        records.sort_by_key(|record| !visible_roots.contains(&record.parent));
    }
    let popup_record_parse_us = stage.elapsed().as_micros();

    let scan_millis = started.elapsed().as_millis();
    Ok(Some(ScanResult {
        schema: "aeloc-e37a-rust-popup-scan/1",
        pid: process.pid(),
        creation_time: process.creation_time(),
        image: process.image().display().to_string(),
        ae_version: profile.version.clone(),
        afterfxlib_sha256: afterfxlib_sha,
        flt_sha256: profile.flt_sha.to_ascii_lowercase(),
        tdb_sha256: profile.tdb_sha.to_ascii_lowercase(),
        popup_vt,
        root_vtable,
        match_pool: catalog.match_pool_address(),
        diagnostics: ScanDiagnostics {
            read_only: true,
            process_writable: false,
            parades: parade_cache.parades.len(),
            roots: parade_cache.roots.len(),
            rows: rows.len(),
            records: records.len(),
            vt_mismatch,
            ptr_invalid,
            alias_conflicts: conflicting_pointers.len(),
            scan_millis,
            timings: ScanTimings {
                modules_us, image_us, image_identical,
                profile_us, match_pool_us, parade_search_us, parade_search,
                root_walk_us, parameter_walk_us, named_tree_us, popup_record_parse_us,
            },
            popup_vt_rva,
            root_vtable_rva,
            match_pool_rva: catalog.match_pool_rva(),
            match_pool_discovered: catalog.match_pool_discovered(),
            encoding: profile.encoding.clone(),
            profile_version: profile.version.clone(),
            profile_flt_sha: profile.flt_sha.clone(),
            profile_tdb_sha: profile.tdb_sha.clone(),
        },
        records,
        parameter_rows: rows,
        parade_cache,
        effect_index,
        reused_parades: hints.is_some() || prepared.is_some(),
        visible_roots: visible_roots.len(),
        conflicting_pointers,
    }))
}

impl ParadeCache {
    pub fn complete_index(&self) -> bool { self.complete_index }

    fn same_layout(&self, previous: &Self) -> bool {
        self.identity == previous.identity
            && self.modules == previous.modules
            && self.afterfxlib_sha == previous.afterfxlib_sha
            && self.profile == previous.profile
            && self.adopted == previous.adopted
            && self.popup_vt == previous.popup_vt
            && self.root_vtable == previous.root_vtable
    }
}

/// Advance incremental discovery after rechecking the current target.
pub fn discover(
    pid: u32,
    data_root: &Path,
    state: &mut DiscoveryState,
    options: &DiscoveryOptions,
) -> Result<DiscoveryResult> {
    discover_until(pid, data_root, state, options, None)
}

/// Interrupt a background full pass without publishing a partial catalog.
/// Activation and restoration use their own non-interruptible scans.
pub fn discover_until(
    pid: u32,
    data_root: &Path,
    state: &mut DiscoveryState,
    options: &DiscoveryOptions,
    stop: Option<&AtomicBool>,
) -> Result<DiscoveryResult> {
    let process = Process::attach_ae(pid)?;
    let modules = process.modules()?;
    let flt = module(&modules, "flt.dll")?;
    let tdb = module(&modules, "tdb.dll")?;
    let (profile, adopted) = load_layout(&process, &modules, data_root, [flt, tdb], None, true)?;
    validate_tdb_layout(&process, tdb.base, &profile)?;
    let root_vtable = flt
        .base
        .saturating_add(root_vtable_rva(flt, &profile.flt_sha, adopted.as_ref())?);
    let mut catalog = Catalog::new_validated(&process, &profile, tdb.base, &tdb.path, root_vtable, adopted.is_some())?;
    catalog.stop = stop;
    let identity = DiscoveryIdentity::from_process(&process, &profile, catalog.match_pool_rva());
    let layout = discovery::DiscoveryLayout {
        flt: flt.clone(),
        tdb: tdb.clone(),
        profile: profile.clone(),
        root_vtable,
    };
    state.scan_with_layout(&process, &catalog, &identity, layout, options)
}

fn verify_loaded_module(ae: &Path, loaded_modules: &[Module], module: &Module) -> Result<()> {
    let same_directory = ae.parent().zip(module.path.parent())
        .is_some_and(|(a, b)| a.to_string_lossy().eq_ignore_ascii_case(&b.to_string_lossy()));
    let unique = loaded_modules.iter().filter(|m| m.name.eq_ignore_ascii_case(&module.name)).count() == 1;
    if !same_directory || !unique || module.base == 0 {
        return Err(ScanError::Message(format!(
            "AE 的 {} 模块来源不唯一或不在安装目录",
            module.name
        )));
    }
    Ok(())
}

fn root_vtable_rva(flt: &Module, flt_sha: &str, adopted: Option<&AdoptedProfile>) -> Result<u64> {
    let parade = parade_vtable(&flt.path, Some(flt_sha), adopted.is_some())?;
    let rva = value_u64(&parade, "vt_rva")?;
    if adopted.is_some_and(|adopted| adopted.root_vtable == 0 || adopted.root_vtable != rva) {
        return Err(ScanError::Message(
            "已采用的 Rust 配置与当前 parade vtable 不匹配".into(),
        ));
    }
    Ok(rva)
}

fn verify_adopted_popup(
    process: &Process,
    modules: &[Module],
    tdb: &Module,
    adopted: &AdoptedProfile,
) -> Result<()> {
    if !adopted.popup_layout_verified {
        return Err(ScanError::Message("Rust 适配未验证下拉参数布局".into()));
    }
    let media = if adopted.popup_media_sha.is_empty() {
        None
    } else {
        let media = module(modules, "mediafoundation.dll")?;
        verify_loaded_module(process.image(), modules, media)?;
        Some((media.path.as_path(), adopted.popup_media_sha.as_str()))
    };
    verify_popup_layout(&tdb.path, &adopted.layout.tdb_sha, media)?;
    Ok(())
}

fn module<'a>(modules: &'a [Module], name: &str) -> Result<&'a Module> {
    modules
        .iter()
        .find(|module| module.name.eq_ignore_ascii_case(name))
        .ok_or_else(|| ScanError::Message(format!("AE 尚未加载 {name}")))
}

fn value_u64(value: &serde_json::Value, key: &str) -> Result<u64> {
    value
        .get(key)
        .and_then(serde_json::Value::as_u64)
        .ok_or_else(|| ScanError::Message(format!("profile 缺少 {key}")))
}

fn derive_vtables<F, G>(
    memory: &dyn ReadOnlyMemory,
    tdb_base: u64,
    profile: &Profile,
    popup: F,
    parade: G,
) -> Result<(u64, u64)>
where
    F: FnOnce() -> Result<u64>,
    G: FnOnce() -> Result<u64>,
{
    validate_tdb_layout(memory, tdb_base, profile)?;
    Ok((popup()?, parade()?))
}

fn collect_popup_records(
    memory: &dyn ReadOnlyMemory,
    rows: &[ParameterRow],
    popup_vt: u64,
    encoding: &str,
) -> Result<(Vec<PopupRecord>, usize, usize, HashSet<u64>)> {
    // Collect all owners, including unnamed rows. Recheck the pointer together
    // with the owner header before reading a definition from a live process.
    let mut owners = HashMap::with_capacity(rows.len());
    let mut blocked = HashSet::new();
    for row in rows.iter().filter(|row| row.address != 0) {
        let pointer = read_u64(memory, row.address.saturating_add(POPUP_FIELD_OFFSET))?;
        if pointer != 0 && owners.insert(pointer, row).is_some_and(|old| old != row) {
            blocked.insert(pointer);
        }
    }
    let (mut vt_mismatch, mut ptr_invalid) = (0, 0);
    let mut records = Vec::new();
    let mut raw = Vec::new();
    for (pointer, row) in owners {
        if blocked.contains(&pointer) || row.effect_match_name.is_empty() || row.match_name.is_empty() {
            continue;
        }
        let head = read_array::<{ POPUP_FIELD_OFFSET as usize + 8 }>(memory, row.address)?;
        if head[8..24] != row.guid || head[32..40] != row.parent.to_le_bytes() { continue }
        if head[..8] != popup_vt.to_le_bytes() {
            vt_mismatch += 1;
            continue;
        }
        if head[POPUP_FIELD_OFFSET as usize..] != pointer.to_le_bytes()
            || !read_cstring(memory, pointer, POPUP_RECORD_MAX_BYTES, &mut raw)? {
            ptr_invalid += 1;
            continue;
        }
        if !raw.contains(&b'|') { continue }
        let original = hex::encode(&raw);
        records.push(PopupRecord {
            effect_match_name: row.effect_match_name.clone(), match_name: row.match_name.clone(),
            address: row.address, guid: hex::encode(row.guid), parent: row.parent,
            pointer, offset: POPUP_FIELD_OFFSET, raw: original.clone(), original,
            text: decode_text(&raw, encoding), capacity: raw.len() as u64 + 1,
        });
    }
    // Each pointer occurs at most once.
    records.sort_unstable_by_key(|r| (r.address, r.pointer));
    Ok((records, vt_mismatch, ptr_invalid, blocked))
}

fn record_key(r: &PopupRecord) -> (u64, &str, u64, u64, &str, &str) {
    (r.address, &r.guid, r.parent, r.pointer, &r.effect_match_name, &r.match_name)
}

pub fn compare_records(python: &[PopupRecord], rust: &[PopupRecord]) -> RecordComparison {
    let by_key: HashMap<_, _> = python.iter().map(|r| (record_key(r), r)).collect();
    let mut rust_keys = HashSet::with_capacity(rust.len());
    let mut matched = 0;
    let mut mismatched = Vec::new();
    for record in rust {
        let key = record_key(record);
        rust_keys.insert(key);
        let expected = by_key.get(&key).copied();
        if expected.is_some_and(|r| r.raw == record.raw && r.original == record.original
            && r.capacity == record.capacity && r.offset == record.offset) {
            matched += 1;
        } else {
            mismatched.push(ComparisonMismatch {
                key: format!("{:X}/{}@{}", record.address, record.effect_match_name, record.match_name),
                expected: expected.cloned().unwrap_or_default(),
                actual: record.clone(),
            });
        }
    }
    mismatched.sort_by(|a, b| record_key(&a.actual).cmp(&record_key(&b.actual)));
    let mut missing_in_rust: Vec<_> = python.iter()
        .filter(|r| !rust_keys.contains(&record_key(r))).cloned().collect();
    missing_in_rust.sort_by(|a, b| record_key(a).cmp(&record_key(b)));
    RecordComparison {
        python_records: python.len(),
        rust_records: rust.len(),
        matched,
        only_in_python: missing_in_rust,
        mismatched,
    }
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RecordComparison {
    pub python_records: usize,
    pub rust_records: usize,
    pub matched: usize,
    pub only_in_python: Vec<PopupRecord>,
    pub mismatched: Vec<ComparisonMismatch>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ComparisonMismatch {
    pub key: String,
    pub expected: PopupRecord,
    pub actual: PopupRecord,
}

#[cfg(test)]
mod tests {
    use std::{collections::BTreeMap, io};

    use super::*;

    const RECORD_BASE: u64 = 0x2000_0000;
    const RECORD_SIZE: usize = 0x4000;

    #[test]
    fn adopted_modules_must_come_from_one_loaded_image_in_the_ae_directory() {
        let ae = Path::new(r"E:\Adobe\AfterFX.exe");
        let flt = Module {
            base: 0x1000,
            name: "FLT.dll".into(),
            path: r"E:\ADOBE\FLT.dll".into(),
        };
        assert!(verify_loaded_module(ae, std::slice::from_ref(&flt), &flt).is_ok());
        let other = Module {
            name: "flt.DLL".into(),
            path: r"E:\Other\flt.dll".into(),
            ..flt.clone()
        };
        assert!(verify_loaded_module(ae, std::slice::from_ref(&other), &other).is_err());
        assert!(verify_loaded_module(ae, &[flt.clone(), other], &flt).is_err());
    }

    struct ZeroMemory;

    struct RecordMemory {
        bytes: BTreeMap<u64, u8>,
    }

    impl RecordMemory {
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

    fn record_region() -> Region {
        Region {
            base: RECORD_BASE,
            size: RECORD_SIZE,
            state: 0x1000,
            protect: 0x04,
            kind: 0x20000,
        }
    }

    impl ReadOnlyMemory for RecordMemory {
        fn read(&self, address: u64, size: usize) -> io::Result<Vec<u8>> {
            let end = address.saturating_add(size as u64);
            if address < RECORD_BASE || end > RECORD_BASE + RECORD_SIZE as u64 {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidInput,
                    "read outside region",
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
            (address >= RECORD_BASE && address < RECORD_BASE + RECORD_SIZE as u64)
                .then_some(record_region())
        }

        fn regions(&self) -> Vec<Region> {
            vec![record_region()]
        }
    }

    fn write_row(
        memory: &mut RecordMemory,
        address: u64,
        guid: [u8; 16],
        parent: u64,
        pointer: u64,
        popup_vt: u64,
    ) {
        memory.write_u64(address, popup_vt);
        memory.write(address + 8, &guid);
        memory.write_u64(address + 32, parent);
        memory.write_u64(address + POPUP_FIELD_OFFSET, pointer);
    }

    fn row(address: u64, guid: [u8; 16], parent: u64, effect: &str, param: &str) -> ParameterRow {
        ParameterRow {
            effect_match_name: effect.into(),
            match_name: param.into(),
            address,
            guid,
            parent,
        }
    }

    impl ReadOnlyMemory for ZeroMemory {
        fn read(&self, _address: u64, size: usize) -> io::Result<Vec<u8>> {
            Ok(vec![0u8; size])
        }

        fn region_at(&self, _address: u64) -> Option<Region> {
            Some(Region {
                base: 0x1000_0000,
                size: 0x1000,
                state: 0x1000,
                protect: 0x04,
                kind: 0x20000,
            })
        }

        fn regions(&self) -> Vec<Region> {
            Vec::new()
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

    #[test]
    fn scan_preflight_keeps_tdb_errors_before_profile_derivation() {
        let popup_called = std::cell::Cell::new(false);
        let parade_called = std::cell::Cell::new(false);
        let error = derive_vtables(
            &ZeroMemory,
            0x1000_0000,
            &profile(),
            || {
                popup_called.set(true);
                Ok(1u64)
            },
            || {
                parade_called.set(true);
                Ok(2u64)
            },
        )
        .expect_err("invalid TDB layout must fail closed");
        assert!(error.to_string().contains("TDB parent getter"));
        assert!(!popup_called.get());
        assert!(!parade_called.get());
    }

    #[test]
    fn popup_records_block_shared_pointer_alias_before_records() {
        let mut memory = RecordMemory::new();
        let popup_vt = RECORD_BASE + 0x400;
        let parent = RECORD_BASE + 0x300;
        let pointer = RECORD_BASE + 0x2000;
        let named = RECORD_BASE + 0x100;
        let unnamed = RECORD_BASE + 0x200;
        memory.write(pointer, b"A|B\0");
        write_row(&mut memory, named, [0x11; 16], parent, pointer, popup_vt);
        write_row(&mut memory, unnamed, [0x22; 16], parent, pointer, popup_vt);
        let rows = [
            row(named, [0x11; 16], parent, "Effect", "Param"),
            row(unnamed, [0x22; 16], parent, "", ""),
        ];

        let (records, vt_mismatch, ptr_invalid, alias_conflicts) =
            collect_popup_records(&memory, &rows, popup_vt, "utf8").expect("records");

        assert!(records.is_empty(), "{records:?}");
        assert_eq!(vt_mismatch, 0);
        assert_eq!(ptr_invalid, 0);
        assert_eq!(alias_conflicts.len(), 1);
    }

    #[test]
    fn popup_records_reject_pointer_outside_private_region() {
        let mut memory = RecordMemory::new();
        let popup_vt = RECORD_BASE + 0x400;
        let parent = RECORD_BASE + 0x300;
        let address = RECORD_BASE + 0x100;
        write_row(
            &mut memory,
            address,
            [0x11; 16],
            parent,
            0xDEAD_0000,
            popup_vt,
        );
        let rows = [row(address, [0x11; 16], parent, "Effect", "Param")];

        let (records, vt_mismatch, ptr_invalid, alias_conflicts) =
            collect_popup_records(&memory, &rows, popup_vt, "utf8").expect("records");

        assert!(records.is_empty());
        assert_eq!(vt_mismatch, 0);
        assert_eq!(ptr_invalid, 1);
        assert!(alias_conflicts.is_empty());
    }
}
