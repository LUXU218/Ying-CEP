//! Discover and adopt a build using a read-only observation of the actual AE.

use std::{
    path::{Path, PathBuf},
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
        mpsc::{self, Receiver, TryRecvError},
    },
    thread,
    time::{Duration, Instant},
};

use aelocalizer_effect_owner::{fit_registry, read_effects};
use aelocalizer_frida_language::LanguageTarget;
use aelocalizer_guard_profile::{
    ProductionProfiles, ProfileError,
    adapt::{analyze_adapter_detailed, verify_popup_layout},
    derive_adopted_production, derive_production,
    pe::sha256_file,
    profile::AE_2020_DRAW_BUILD,
};
use aelocalizer_popup_scan::{
    AdoptedProfile, Module, Process, Profile, ScanError, adopted_profile_path, load_adopted_profile,
};
use serde_json::{Value, json};

use crate::{
    catalog_probe::{file_version, probe_catalog, verify_target},
    io::write_json,
};

const RETRY_INTERVAL: Duration = Duration::from_secs(30);
const CANDIDATE_PENDING: &str = "adapter-checking-current-ae";

pub(crate) struct AutoAdapter {
    data_root: PathBuf,
    on: bool,
    attempt: Option<Attempt>,
}

struct Attempt {
    target: LanguageTarget,
    draw_sha: String,
    work: Option<Work>,
}

enum Work {
    Pending {
        cancel: Arc<AtomicBool>,
        result: Receiver<Result<Prepared, String>>,
        worker: thread::JoinHandle<()>,
    },
    Ready(Box<Prepared>),
    Retry {
        error: String,
        after: Instant,
    },
}

impl Drop for Attempt {
    fn drop(&mut self) {
        if let Some(Work::Pending { cancel, worker, .. }) = self.work.take() {
            cancel.store(true, Ordering::Release);
            if worker.join().is_err() {
                eprintln!("AE adaptation worker panicked during cancellation");
            }
        }
    }
}

struct Prepared {
    profiles: ProductionProfiles,
    popup_verified: bool,
    new_profile: Option<(PathBuf, Value)>,
    version: String,
    catalog_count: usize,
    catalog_transport: Option<&'static str>,
    rejected_cache: Option<String>,
}

impl AutoAdapter {
    pub(crate) fn new(data_root: PathBuf) -> Self {
        Self {
            data_root,
            on: false,
            attempt: None,
        }
    }

    pub(crate) fn set_mode(&mut self, on: bool) {
        if self.on == on {
            return;
        }
        self.on = on;
        if !matches!(self.work(), Some(Work::Ready(_))) {
            self.attempt = None;
        }
    }

    pub(crate) fn cancel(&mut self) {
        self.attempt = None;
    }

    fn work(&self) -> Option<&Work> {
        self.attempt.as_ref()?.work.as_ref()
    }

    pub(crate) fn popup_verified(&self) -> bool {
        match self.work() {
            Some(Work::Ready(profile)) => profile.popup_verified,
            _ => true,
        }
    }

    pub(crate) fn diagnostics(&self) -> Value {
        match self.work() {
            Some(Work::Pending { .. }) => json!({"phase": "checking"}),
            Some(Work::Ready(profile)) => json!({
                "phase": "adopted",
                "ae_version": profile.version,
                "catalog_count": profile.catalog_count,
                "source": if profile.catalog_transport.is_some() { "probe" } else { "cache" },
                "catalog_transport": profile.catalog_transport,
                "popup_layout_verified": profile.popup_verified,
                "rejected_cache": profile.rejected_cache,
            }),
            Some(Work::Retry { error, .. }) => json!({"phase": "retry", "error": error}),
            None => json!({"phase": "idle"}),
        }
    }

    pub(crate) fn production(
        &mut self,
        target: &LanguageTarget,
        afterfxlib: &Path,
        dvaui: &Path,
    ) -> Result<ProductionProfiles, String> {
        if self.attempt.as_ref().is_some_and(|attempt| attempt.target != *target) {
            self.attempt = None;
        }
        if self.attempt.is_none() {
            match derive_production(afterfxlib, dvaui) {
                Ok(profiles) => return Ok(profiles),
                Err(ProfileError::Unverified { module, sha256 })
                    if module.eq_ignore_ascii_case("AfterFXLib.dll") =>
                {
                    verify_target(target)?;
                    self.attempt = Some(Attempt {
                        target: target.clone(),
                        draw_sha: sha256,
                        work: None,
                    });
                }
                Err(error) => return Err(error.to_string()),
            }
        }
        let attempt = self.attempt.as_mut().expect("adaptation attempt");
        if let Some(Work::Ready(prepared)) = &attempt.work {
            return Ok(prepared.profiles.clone());
        }
        if let Some(Work::Retry { error, after }) = &attempt.work
            && Instant::now() < *after
        {
            return Err(error.clone());
        }
        if let Some(Work::Pending { result, .. }) = &attempt.work {
            let prepared = match result.try_recv() {
                Ok(result) => result,
                Err(TryRecvError::Empty) => return Err(CANDIDATE_PENDING.into()),
                Err(TryRecvError::Disconnected) => Err("adapter-worker-ended".into()),
            };
            let prepared = prepared.and_then(|mut prepared| {
                verify_target(target)?;
                if let Some((path, value)) = prepared.new_profile.take() {
                    write_json(&path, &value).map_err(|error| format!("adapter-save:{error}"))?;
                }
                Ok(prepared)
            });
            return match prepared {
                Ok(prepared) => {
                    let profiles = prepared.profiles.clone();
                    attempt.work = Some(Work::Ready(Box::new(prepared)));
                    Ok(profiles)
                }
                Err(error) => {
                    attempt.work = Some(Work::Retry {
                        error: error.clone(),
                        after: Instant::now() + RETRY_INTERVAL,
                    });
                    Err(error)
                }
            };
        }

        let data_root = self.data_root.clone();
        let target = target.clone();
        let draw_sha = attempt.draw_sha.clone();
        let dvaui = dvaui.to_owned();
        let allow_probe = self.on;
        let cancel = Arc::new(AtomicBool::new(false));
        let worker_cancel = cancel.clone();
        let (send, result) = mpsc::channel();
        let worker = thread::Builder::new()
            .name("ae-adaptation".into())
            .spawn(move || {
                let prepared = prepare(
                    &data_root,
                    &target,
                    &draw_sha,
                    &dvaui,
                    allow_probe,
                    &worker_cancel,
                );
                let _ = send.send(prepared);
            })
            .map_err(|error| format!("adapter-worker-start:{error}"))?;
        attempt.work = Some(Work::Pending {
            cancel,
            result,
            worker,
        });
        Err(CANDIDATE_PENDING.into())
    }
}

#[derive(PartialEq, Eq)]
struct LoadedModule {
    path: PathBuf,
    base: u64,
    sha: String,
}

#[derive(PartialEq, Eq)]
struct LoadedBuild {
    version: String,
    draw: LoadedModule,
    flt: LoadedModule,
    tdb: LoadedModule,
    media: Option<LoadedModule>,
    dvaui: Option<LoadedModule>,
}

/// Validate against the handle used for all subsequent read-only catalog operations.
pub(crate) fn ae_process(pid: u32, ctime: u64, image: &str) -> Result<Process, String> {
    let process = Process::attach_ae(pid).map_err(|e| format!("adapter-read-ae:{e}"))?;
    if process.creation_time() != ctime || !process.image().to_string_lossy().eq_ignore_ascii_case(image) {
        return Err("adapter-ae-target-changed".into());
    }
    Ok(process)
}

pub(crate) fn ae_module<'a>(
    modules: &'a [Module], image: &Path, name: &str,
) -> Result<Option<&'a Module>, String> {
    let mut matches = modules.iter().filter(|module| module.name.eq_ignore_ascii_case(name));
    let Some(module) = matches.next() else { return Ok(None) };
    let same_dir = module.path.parent().zip(image.parent()).is_some_and(|(a, b)| {
        a.to_string_lossy().eq_ignore_ascii_case(&b.to_string_lossy())
    });
    if matches.next().is_some() || !same_dir {
        return Err(format!("adapter-module-identity:{name}"));
    }
    Ok(Some(module))
}

impl LoadedBuild {
    fn read(target: &LanguageTarget) -> Result<(Process, Self), String> {
        let process = ae_process(target.pid, target.ctime, &target.image)?;
        let modules = process.modules().map_err(|e| format!("adapter-list-modules:{e}"))?;
        let locate = |name: &str| -> Result<Option<LoadedModule>, String> {
            let Some(Module { path, base, .. }) = ae_module(&modules, process.image(), name)? else {
                return Ok(None);
            };
            let sha =
                sha256_file(path).map_err(|error| format!("adapter-digest:{name}:{error}"))?;
            Ok(Some(LoadedModule {
                path: path.clone(),
                base: *base,
                sha,
            }))
        };
        let required =
            |name| locate(name)?.ok_or_else(|| format!("adapter-module-not-loaded:{name}"));
        let result = Self {
            version: file_version(process.image())?,
            draw: required("AfterFXLib.dll")?,
            flt: required("FLT.dll")?,
            tdb: required("TDB.dll")?,
            media: locate("MediaFoundation.dll")?,
            dvaui: locate("dvaui.dll")?,
        };
        Ok((process, result))
    }
}

fn prepare(
    data_root: &Path,
    target: &LanguageTarget,
    expected_draw_sha: &str,
    dvaui: &Path,
    allow_probe: bool,
    cancel: &AtomicBool,
) -> Result<Prepared, String> {
    if cancel.load(Ordering::Acquire) {
        return Err("adapter-cancelled".into());
    }
    let (process, observed) = LoadedBuild::read(target)?;
    if !observed.draw.sha.eq_ignore_ascii_case(expected_draw_sha) {
        return Err("adapter-draw-module-changed".into());
    }
    let flt_sha = &observed.flt.sha;
    let tdb_sha = &observed.tdb.sha;
    let draw_sha = &observed.draw.sha;
    let (cached, rejected_cache) = match checked_cache(data_root, &process, &observed) {
        Ok(cached) => (cached, None),
        Err(ScanError::Message(reason)) if allow_probe => (None, Some(reason)),
        Err(error) => return Err(format!("adapter-cache:{error}")),
    };

    let (popup_verified, media_sha, catalog_count, new_profile, catalog_transport) =
        if let Some(cached) = cached {
            (
                cached.popup_layout_verified && observed.version != AE_2020_DRAW_BUILD,
                cached.popup_media_sha,
                cached.catalog_count,
                None,
                None,
            )
        } else {
            if !allow_probe {
                return Err("adapter-awaiting-on-request".into());
            }
            let (mut candidate, draw_error) = analyze_adapter_detailed(
                &observed.version,
                &observed.draw.path,
                &observed.flt.path,
                &observed.tdb.path,
                observed.media.as_ref().map(|module| module.path.as_path()),
            )
            .map_err(|error| format!("adapter-static:{error}"))?;
            if candidate["parameter_draw_sha"].as_str() != Some(draw_sha) {
                if let Some(error) = draw_error {
                    return Err(format!("adapter-static-draw:{error}"));
                }
                return Err("adapter-static-module-proofs-mismatch".into());
            }
            if candidate["flt_sha"].as_str() != Some(flt_sha)
                || candidate["tdb_sha"].as_str() != Some(tdb_sha)
            {
                return Err("adapter-static-module-proofs-mismatch".into());
            }
            let candidate_layout: Profile = serde_json::from_value(candidate.clone())
                .map_err(|error| format!("adapter-static-layout:{error}"))?;
            let host_catalog = probe_catalog(data_root, target, &observed.version, cancel)?;
            let fit = fit_registry(
                &process,
                &candidate_layout,
                observed.flt.base,
                &host_catalog.rows,
            )
            .map_err(|error| format!("adapter-registry-fit:{error}"))?;
            if fit.offset == 0 {
                return Err("adapter-registry-zero-offset-not-supported".into());
            }
            let count = host_catalog.rows.len();
            let popup = candidate["popup_layout_verified"]
                .as_bool()
                .unwrap_or(false);
            let media_sha = candidate["popup_media_sha"]
                .as_str()
                .unwrap_or_default()
                .to_owned();
            candidate["enabled"] = json!(true);
            candidate["registry_vector"] = json!(fit.offset);
            candidate["encoding"] = json!(fit.encoding);
            candidate["match_encoding"] = json!(fit.match_encoding);
            let path = adopted_profile_path(data_root, flt_sha, tdb_sha, draw_sha)
                .map_err(|error| format!("adapter-cache-path:{error}"))?;
            let document = json!({
                "schemaVersion": 1, "kind": "aeloc-rust-adapter",
                "catalogCount": count, "profile": candidate,
            });
            (
                popup,
                media_sha,
                count,
                Some((path, document)),
                Some(host_catalog.transport),
            )
        };
    if cancel.load(Ordering::Acquire) {
        return Err("adapter-cancelled".into());
    }
    if popup_verified {
        let media = if media_sha.is_empty() {
            None
        } else {
            let module = observed.media.as_ref().filter(|module| module.sha == media_sha)
                .ok_or("adapter-popup-media-mismatch")?;
            Some((module.path.as_path(), media_sha.as_str()))
        };
        verify_popup_layout(&observed.tdb.path, tdb_sha, media)
            .map_err(|error| format!("adapter-popup-layout:{error}"))?;
    }
    let dvaui = observed
        .dvaui
        .as_ref()
        .map_or(dvaui, |module| module.path.as_path());
    let profiles = derive_adopted_production(
        &observed.draw.path,
        dvaui,
        &observed.version,
        draw_sha,
        popup_verified,
    )
    .map_err(|error| format!("adapter-agent-profile:{error}"))?;
    let (_, rechecked) = LoadedBuild::read(target)?;
    if rechecked != observed || cancel.load(Ordering::Acquire) {
        return Err("adapter-build-changed-before-adoption".into());
    }
    Ok(Prepared {
        profiles,
        popup_verified,
        new_profile,
        version: observed.version,
        catalog_count,
        catalog_transport,
        rejected_cache,
    })
}

fn checked_cache(
    data_root: &Path,
    process: &Process,
    observed: &LoadedBuild,
) -> Result<Option<AdoptedProfile>, ScanError> {
    let cached = load_adopted_profile(
        data_root,
        &observed.flt.sha,
        &observed.tdb.sha,
        &observed.draw.sha,
    )?;
    let Some(cached) = cached else {
        return Ok(None);
    };
    if cached.layout.version != observed.version {
        return Err(ScanError::Message(
            "adapter-cache-executable-version-mismatch".into(),
        ));
    }
    let effects = read_effects(process, &cached.layout, observed.flt.base)
        .map_err(|error| ScanError::Message(format!("adapter-cache-registry:{error}")))?;
    if effects.is_empty() {
        return Err(ScanError::Message("adapter-cache-registry-empty".into()));
    }
    if cached.popup_layout_verified
        && !cached.popup_media_sha.is_empty()
        && !observed
            .media
            .as_ref()
            .is_some_and(|module| module.sha == cached.popup_media_sha)
    {
        return Err(ScanError::Message(
            "adapter-cache-popup-media-mismatch".into(),
        ));
    }
    Ok(Some(cached))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn unknown_draw_dll_reaches_the_runtime_identity_check() {
        let data = tempfile::tempdir().unwrap();
        let draw = data.path().join("AfterFXLib.dll");
        std::fs::write(&draw, b"unknown AfterFXLib digest").unwrap();
        let target = LanguageTarget {
            pid: 0,
            ctime: 1,
            image: "AfterFX.exe".into(),
        };
        let mut adapter = AutoAdapter::new(data.path().to_owned());
        adapter.set_mode(true);
        let result = adapter.production(&target, &draw, &data.path().join("dvaui.dll"));
        assert!(matches!(result, Err(error) if error == "adapter-ae-target-exited"));
    }

    #[test]
    fn off_cancels_and_joins_the_pending_probe() {
        let cancel = Arc::new(AtomicBool::new(false));
        let worker_cancel = cancel.clone();
        let (send, result) = mpsc::channel();
        let worker = thread::spawn(move || {
            while !worker_cancel.load(Ordering::Acquire) {
                thread::yield_now();
            }
            let _ = send.send(Err("adapter-cancelled".into()));
        });
        let mut adapter = AutoAdapter::new(PathBuf::new());
        adapter.set_mode(true);
        adapter.attempt = Some(Attempt {
            target: LanguageTarget {
                pid: 42,
                ctime: 1,
                image: "AfterFX.exe".into(),
            },
            draw_sha: String::new(),
            work: Some(Work::Pending {
                cancel: cancel.clone(),
                result,
                worker,
            }),
        });
        adapter.set_mode(false);
        assert!(cancel.load(Ordering::Acquire));
        assert!(adapter.attempt.is_none());
    }
}
