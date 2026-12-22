//! Real-AE read-only D3 discovery timing and lifecycle probe.
//!
//! This test only runs when `AELOC_AE_PID` and `AELOC_DATA_ROOT` point at the
//! disposable acceptance target. It never writes to AE and only requests the
//! read-only discovery path.

use std::{
    collections::HashSet,
    env, fs,
    path::PathBuf,
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
    thread,
    time::{Duration, Instant},
};

use aelocalizer_popup_scan::{
    DiscoveryOptions, DiscoveryResult, DiscoveryState, ParameterRow, discover,
};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

fn row_key(row: &ParameterRow) -> String {
    format!(
        "{:x}|{}|{:x}|{}|{}",
        row.address,
        hex::encode(row.guid),
        row.parent,
        row.effect_match_name,
        row.match_name
    )
}

fn row_keys(rows: &[ParameterRow]) -> HashSet<String> {
    rows.iter().map(row_key).collect()
}

fn row_digest(rows: &[ParameterRow]) -> String {
    let mut keys: Vec<String> = rows.iter().map(row_key).collect();
    keys.sort();
    let mut hasher = Sha256::new();
    for key in keys {
        hasher.update(key.as_bytes());
        hasher.update(b"\n");
    }
    hex::encode(hasher.finalize())
}

#[derive(Default)]
struct Delta {
    previous: Option<HashSet<String>>,
}

impl Delta {
    fn observe(&mut self, rows: &[ParameterRow]) -> Value {
        let current = row_keys(rows);
        let (discovered, changed, repeated) = match self.previous.as_ref() {
            None => (current.len(), current.len(), 0),
            Some(previous) => (
                current.difference(previous).count(),
                current.symmetric_difference(previous).count(),
                current.intersection(previous).count(),
            ),
        };
        self.previous = Some(current);
        json!({
            "discovered": discovered,
            "changedSincePrevious": changed,
            "repeated": repeated,
        })
    }
}

fn pass_json(result: &DiscoveryResult, elapsed: Duration, delta: &mut Delta) -> Value {
    json!({
        "elapsedMillis": elapsed.as_millis(),
        "identity": result.identity.key(),
        "identityChanged": result.identity_changed,
        "pending": result.pending,
        "rowsPending": result.rows_pending,
        "discoveryPending": result.discovery_pending,
        "cacheHits": result.cache_hits,
        "regionsTotal": result.regions_total,
        "regionsScanned": result.regions_scanned,
        "parades": result.parades_found,
        "roots": result.roots_found,
        "rows": result.rows_found,
        "visibleRoots": result.visible_roots.len(),
        "rowSetSha256": row_digest(&result.rows),
        "delta": delta.observe(&result.rows),
    })
}

fn options(
    deadline: Option<Instant>,
    cancel: Option<Arc<dyn Fn() -> bool + Send + Sync>>,
    rescan: Duration,
    visible_streams: Vec<u64>,
) -> DiscoveryOptions {
    DiscoveryOptions {
        deadline,
        cancel,
        rescan_interval: rescan,
        visible_streams,
    }
}

fn live_target() -> Option<(u32, PathBuf)> {
    let pid = env::var("AELOC_AE_PID")
        .ok()
        .and_then(|value| value.parse::<u32>().ok())?;
    let root = env::var("AELOC_DATA_ROOT").ok().map(PathBuf::from)?;
    Some((pid, root))
}

fn scan_counts() -> Option<Value> {
    let path = env::var("AELOC_D3_SCAN_JSON").ok()?;
    let value: Value = serde_json::from_str(&fs::read_to_string(path).ok()?).ok()?;
    let diagnostics = value.get("diagnostics")?.clone();
    Some(json!({
        "records": value.get("records")?.as_array()?.len(),
        "parades": diagnostics.get("parades")?.as_u64()?,
        "roots": diagnostics.get("roots")?.as_u64()?,
        "rows": diagnostics.get("rows")?.as_u64()?,
    }))
}

#[test]
fn live_discovery_full_cached_rescan_deadline_cancel_and_hints() {
    let Some((pid, data_root)) = live_target() else {
        eprintln!("skip: set AELOC_AE_PID and AELOC_DATA_ROOT");
        return;
    };
    let started = Instant::now();
    let mut full = DiscoveryState::new();
    let mut full_delta = Delta::default();
    let first_started = Instant::now();
    let first = discover(
        pid,
        &data_root,
        &mut full,
        &options(None, None, Duration::from_secs(1), Vec::new()),
    )
    .expect("first real-AE discovery");
    let first_json = pass_json(&first, first_started.elapsed(), &mut full_delta);
    assert!(!first.pending, "first full scan should complete");
    assert!(first.parades_found > 0, "no real parades discovered");
    assert!(first.rows_found > 0, "no real ownership rows discovered");
    assert_eq!(first.identity.pid, pid);
    assert_ne!(first.identity.creation_time, 0, "missing target ctime");

    let mut cached = Vec::new();
    for index in 0..3 {
        thread::sleep(Duration::from_millis(120));
        let pass_started = Instant::now();
        let result = discover(
            pid,
            &data_root,
            &mut full,
            &options(None, None, Duration::from_secs(1), Vec::new()),
        )
        .expect("cached real-AE discovery");
        assert!(!result.pending, "cached pass {index} must not be pending");
        assert_eq!(result.cache_hits, 1, "cached pass {index} missed cache");
        cached.push(pass_json(&result, pass_started.elapsed(), &mut full_delta));
    }

    thread::sleep(Duration::from_millis(1300));
    let rescan_started = Instant::now();
    let rescanned = discover(
        pid,
        &data_root,
        &mut full,
        &options(None, None, Duration::from_secs(1), Vec::new()),
    )
    .expect("real-AE interval rescan");
    let rescan_json = pass_json(&rescanned, rescan_started.elapsed(), &mut full_delta);
    assert!(!rescanned.pending, "interval rescan should complete");
    assert_eq!(rescanned.cache_hits, 0, "interval rescan reused a cache");
    assert_eq!(
        rescanned.rows_found, first.rows_found,
        "interval rescan row count differs"
    );

    let mut partial_state = DiscoveryState::new();
    let mut partial_delta = Delta::default();
    let partial_started = Instant::now();
    let partial = discover(
        pid,
        &data_root,
        &mut partial_state,
        &options(
            Some(Instant::now() + Duration::from_millis(250)),
            None,
            Duration::from_secs(5),
            Vec::new(),
        ),
    )
    .expect("bounded real-AE discovery");
    let partial_json = pass_json(&partial, partial_started.elapsed(), &mut partial_delta);
    assert!(partial.pending, "bounded discovery unexpectedly completed");
    assert!(
        partial.regions_scanned < partial.regions_total,
        "bounded discovery scanned every region"
    );
    let resumed_started = Instant::now();
    let resumed = discover(
        pid,
        &data_root,
        &mut partial_state,
        &options(None, None, Duration::from_secs(5), Vec::new()),
    )
    .expect("resume bounded real-AE discovery");
    let resumed_json = pass_json(&resumed, resumed_started.elapsed(), &mut partial_delta);
    assert!(!resumed.pending, "resumed discovery did not finish");
    assert_eq!(
        resumed.rows_found, first.rows_found,
        "resumed discovery row count differs"
    );

    let cancel_flag = Arc::new(AtomicBool::new(false));
    let cancel = Arc::clone(&cancel_flag);
    let canceller = thread::spawn(move || {
        thread::sleep(Duration::from_millis(180));
        cancel.store(true, Ordering::SeqCst);
    });
    let mut cancel_state = DiscoveryState::new();
    let mut cancel_delta = Delta::default();
    let cancel_started = Instant::now();
    let cancelled = discover(
        pid,
        &data_root,
        &mut cancel_state,
        &options(
            None,
            Some(Arc::new({
                let flag = Arc::clone(&cancel_flag);
                move || flag.load(Ordering::SeqCst)
            })),
            Duration::from_secs(5),
            Vec::new(),
        ),
    )
    .expect("cancelled real-AE discovery");
    let cancel_json = pass_json(&cancelled, cancel_started.elapsed(), &mut cancel_delta);
    assert!(
        cancelled.pending,
        "cancelled discovery unexpectedly completed"
    );
    let _ = canceller.join();
    cancel_flag.store(false, Ordering::SeqCst);
    let cancel_resume_started = Instant::now();
    let cancel_resumed = discover(
        pid,
        &data_root,
        &mut cancel_state,
        &options(None, None, Duration::from_secs(5), Vec::new()),
    )
    .expect("resume cancelled real-AE discovery");
    let cancel_resume_json = pass_json(
        &cancel_resumed,
        cancel_resume_started.elapsed(),
        &mut cancel_delta,
    );
    assert!(
        !cancel_resumed.pending,
        "cancelled discovery did not finish"
    );
    assert_eq!(
        cancel_resumed.rows_found, first.rows_found,
        "cancelled/resumed discovery row count differs"
    );

    let mut hints: Vec<u64> = first
        .rows
        .iter()
        .map(|row| row.address)
        .filter(|address| *address != 0)
        .collect();
    hints.sort_unstable();
    hints.dedup();
    hints.truncate(64);
    let mut hint_state = DiscoveryState::new();
    let mut hint_delta = Delta::default();
    let hint_started = Instant::now();
    let hinted = discover(
        pid,
        &data_root,
        &mut hint_state,
        &options(None, None, Duration::from_secs(5), hints.clone()),
    )
    .expect("visible-hint real-AE discovery");
    let hint_json = pass_json(&hinted, hint_started.elapsed(), &mut hint_delta);
    assert!(!hinted.pending, "visible-hint discovery did not finish");
    assert_eq!(
        hinted.rows_found, first.rows_found,
        "visible-hint discovery row count differs"
    );

    let counts = scan_counts();
    if let Some(counts) = &counts {
        assert_eq!(
            first.parades_found as u64,
            counts["parades"].as_u64().unwrap()
        );
        assert_eq!(first.roots_found as u64, counts["roots"].as_u64().unwrap());
        assert_eq!(first.rows_found as u64, counts["rows"].as_u64().unwrap());
        assert_eq!(counts["records"].as_u64(), Some(270));
    }

    let report = json!({
        "schema": "aeloc-e3.7d-d3-live-discovery/1",
        "pid": pid,
        "dataRoot": data_root.display().to_string(),
        "totalElapsedMillis": started.elapsed().as_millis(),
        "firstFull": first_json,
        "cachedRepeats": cached,
        "intervalRescan": rescan_json,
        "boundedFirst": partial_json,
        "boundedResume": resumed_json,
        "cancelFirst": cancel_json,
        "cancelResume": cancel_resume_json,
        "visibleHint": {
            "pass": hint_json,
            "candidateAddresses": hints.len(),
            "visibleRoots": hinted.visible_roots.len(),
            "rowsWithVisibleParent": hinted
                .rows
                .iter()
                .filter(|row| hinted.visible_roots.contains(&row.parent))
                .count(),
        },
        "oneShotConsistency": counts,
    });
    if let Ok(path) = env::var("AELOC_D3_DISCOVERY_OUT") {
        let path = PathBuf::from(path);
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent).expect("create discovery evidence directory");
        }
        fs::write(&path, serde_json::to_string_pretty(&report).unwrap())
            .expect("write discovery evidence");
    }
    println!("{}", serde_json::to_string_pretty(&report).unwrap());
}
