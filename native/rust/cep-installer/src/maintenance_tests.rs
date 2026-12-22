use crate::catalog::InstallerCatalog;
use crate::downloader::{TransferControl, download_with_resume, hash_matches, sha256_file};
use crate::operations::{
    InstallRequest, clear_cache, compute_storage_breakdown, execute_install, migrate_data_root,
    remove_dir_robust, uninstall_package,
};
use crate::paths::{
    InstallPathsConfig, InstalledPackageRecord, read_install_paths, save_installed_record,
    up_to_date_package_ids, write_install_paths,
};
use std::fs;
use std::path::{Path, PathBuf};
use tempfile::TempDir;

fn create(root: &Path, name: &str, data: &[u8]) -> PathBuf {
    let path = root.join(name);
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    fs::write(&path, data).unwrap();
    path
}

mod round3;
mod model_storage;

fn released_record(cfg: &InstallPathsConfig, file: &Path) -> PathBuf {
    let directory = file.parent().unwrap();
    let name = directory.file_name().unwrap().to_str().unwrap();
    let record = serde_json::json!({
        "version": 1, "session": "s1", "directoryId": crate::render::directory_id(directory).unwrap(),
        "expected": ["input-1.avi"], "active": [],
        "released": [{"name": file.file_name().unwrap().to_str().unwrap(), "version": crate::render::file_version(file).unwrap()}]
    });
    create(&cfg.workspace_root_path().join("render-reservations"), &format!("{name}.json"), record.to_string().as_bytes())
}

fn initial_paths(root: &Path) -> (InstallPathsConfig, PathBuf) {
    let cfg = InstallPathsConfig::from_data_root(&root.join("old"), None);
    let file = root.join("prefs/install-paths.json");
    write_install_paths(&file, &cfg).unwrap();
    (cfg, file)
}

#[test]
fn equal_length_conflict_preserves_both_copies_and_old_configuration() {
    let tmp = TempDir::new().unwrap();
    let root = tmp.path();
    let (cfg, config) = initial_paths(root);
    let src = create(root, "old/workspace/prefs.json", b"left");
    let dst = create(root, "new/workspace/prefs.json", b"diff");
    let err = migrate_data_root(
        &cfg,
        &root.join("new"),
        &root.join("cep/extension"),
        &config,
        true,
        true, None,
        &TransferControl::new(),
        |_| {},
    )
    .unwrap_err();
    assert!(err.contains("内容不同"), "{err}");
    assert_eq!(fs::read(src).unwrap(), b"left");
    assert_eq!(fs::read(dst).unwrap(), b"diff");
    assert_eq!(read_install_paths(&config), Some(cfg));
}

#[test]
fn cancel_then_resume_keeps_downloads_and_files_created_mid_migration() {
    let tmp = TempDir::new().unwrap();
    let root = tmp.path();
    let (cfg, config) = initial_paths(root);
    let src = create(root, "old/workspace/library.json", b"binding");
    let download = create(root, "old/.downloads/model.part", b"part");
    let dst = root.join("new");
    let cep = root.join("cep/extension");
    let control = TransferControl::new();
    let first = migrate_data_root(&cfg, &dst, &cep, &config, true, true, None, &control, |_| {
        control.cancel()
    });
    assert!(first.is_err());
    assert_eq!(read_install_paths(&config), Some(cfg.clone()));
    assert_eq!(fs::read(&src).unwrap(), b"binding");
    let mut added = None;
    let out = migrate_data_root(
        &cfg,
        &dst,
        &cep,
        &config,
        true,
        true, None,
        &TransferControl::new(),
        |_| {
            added.get_or_insert_with(|| create(root, "old/workspace/late.json", b"new"));
        },
    )
    .unwrap();
    assert_eq!(read_install_paths(&config).unwrap().data_root_path(), dst);
    assert_eq!(
        fs::read(dst.join("workspace/library.json")).unwrap(),
        b"binding"
    );
    assert!(!out.removed_old);
    assert!(!src.exists());
    assert_eq!(fs::read(added.unwrap()).unwrap(), b"new");
    assert_eq!(fs::read(download).unwrap(), b"part");
}

#[test]
fn changed_source_stops_migration_before_switch() {
    let tmp = TempDir::new().unwrap();
    let root = tmp.path();
    let (cfg, config) = initial_paths(root);
    let src = create(root, "old/models/model.bin", b"first");
    let outcome = migrate_data_root(
        &cfg,
        &root.join("new"),
        &root.join("cep/extension"),
        &config,
        true,
        true, None,
        &TransferControl::new(),
        |_| fs::write(&src, b"updated").unwrap(),
    );
    assert!(outcome.is_err());
    assert_eq!(read_install_paths(&config), Some(cfg));
    assert_eq!(fs::read(src).unwrap(), b"updated");
}

#[test]
fn malformed_records_and_unrecognized_directories_are_never_cache_jobs() {
    let tmp = TempDir::new().unwrap();
    let cfg = InstallPathsConfig::from_data_root(tmp.path(), None);
    let jobs = cfg.media_cache_root_path().join("jobs");
    let unknown = create(&jobs, "manual/job.json", br#"{"state":"completed"}"#);
    let orphan = create(&jobs, &format!("{}/data", "1".repeat(32)), b"unfinished");
    let invalid = create(&jobs, &format!("{}/job.json", "2".repeat(32)), b"{");
    let state = create(
        &jobs,
        &format!("{}/job.json", "3".repeat(32)),
        br#"{"state":"writing"}"#,
    );
    let wrong = create(
        &jobs,
        &format!("{}/job.json", "4".repeat(32)),
        br#"{"id":"x","state":"failed"}"#,
    );
    let active = create(
        &jobs,
        &format!("{}/job.json", "5".repeat(32)),
        br#"{"state":"queued"}"#,
    );
    let done = create(
        &jobs,
        &format!("{}/job.json", "6".repeat(32)),
        br#"{"state":"canceled"}"#,
    );
    let result = clear_cache(&cfg).unwrap();
    assert_eq!(
        (
            result.removed_items,
            result.skipped_items,
            result.skipped_active_jobs
        ),
        (1, 5, 1)
    );
    for path in [unknown, orphan, invalid, state, wrong, active] {
        assert!(path.is_file(), "{}", path.display());
    }
    assert!(!done.exists());
}

#[test]
fn storage_charges_only_top_level_previews_and_thumbnails_to_cache() {
    let tmp = TempDir::new().unwrap();
    let cfg = InstallPathsConfig::from_data_root(tmp.path(), None);
    for (path, n) in [
        ("workspace/previews/c/clip.mp4", 1),
        ("workspace/thumbnails/image.png", 2),
        ("workspace/draft/previews/note", 4),
        ("workspace/library.json", 8),
        ("models/a", 16),
        ("media-models/b", 32),
        ("cache/jobs/out", 64),
        (".downloads/partial", 128),
    ] {
        create(tmp.path(), path, &vec![0; n]);
    }
    let sizes = compute_storage_breakdown(&cfg);
    assert!(!sizes.partial);
    assert_eq!(sizes.workspace_bytes, 12);
    assert_eq!(sizes.cache_bytes, 67);
    assert_eq!(sizes.total_bytes, 255);
}

#[test]
fn preview_digests_never_authorize_installation_or_reuse() {
    let tmp = TempDir::new().unwrap();
    let file = create(tmp.path(), "archive.zip", b"content");
    let digest = sha256_file(&file).unwrap();
    assert!(hash_matches(&file, &digest.to_ascii_uppercase()).unwrap());
    for hash in ["", "dry-run", "0123", &"Z".repeat(64)] {
        assert!(hash_matches(&file, hash).is_err());
        assert!(
            download_with_resume(&[], &file, 7, hash, &TransferControl::new(), |_| {}).is_err()
        );
        assert_eq!(fs::read(&file).unwrap(), b"content");
    }
    let mut catalog = InstallerCatalog::builtin_default();
    let cep = tmp.path().join("cep/extension");
    create(&cep, "CSXS/manifest.xml", include_bytes!("../../../../cep/CSXS/manifest.xml"));
    let core = catalog.package("core-cep").unwrap();
    let record = InstalledPackageRecord {
        schema_version: 1,
        id: core.id.clone(),
        version: catalog.version.clone(),
        target: core.target,
        sha256: digest.clone(),
        installed_bytes: 7,
        installed_at: String::new(),
        file_info: Default::default(), cep_directory: None,
        cep_manifest_sha256: Some(sha256_file(&cep.join("CSXS/manifest.xml")).unwrap()),
        files: vec!["CSXS/manifest.xml".to_owned()],
    };
    save_installed_record(tmp.path(), &record).unwrap();
    assert!(
        !up_to_date_package_ids(tmp.path(), &cep, &catalog)
            .unwrap()
            .contains("core-cep")
    );
    catalog
        .packages
        .iter_mut()
        .find(|p| p.id == "core-cep")
        .unwrap()
        .sha256 = digest;
    assert!(
        up_to_date_package_ids(tmp.path(), &cep, &catalog)
            .unwrap()
            .contains("core-cep")
    );
}

#[test]
fn failed_install_never_publishes_new_configuration() {
    let tmp = TempDir::new().unwrap();
    let root = tmp.path();
    let (cfg, config) = initial_paths(root);
    let mut req = InstallRequest {
        catalog: InstallerCatalog::builtin_default(),
        selected_package_ids: vec!["core-cep".to_owned()],
        enable_cuda: false,
        include_required: true,
        data_root: root.join("new"),
        cep_dir: root.join("cep/extension"),
        config_file: config.clone(),
        offline_sources: vec![root.join("offline")],
        keep_archives: false,
        skip_vc_redist: true,
        skip_registry: true,
        skip_ae_running_check: true,
    };
    let err = execute_install(&req, &TransferControl::new(), |_| {}).unwrap_err();
    assert!(err.contains("SHA-256"), "{err}");
    assert!(!req.data_root.exists());
    for pkg in &mut req.catalog.packages {
        pkg.sha256 = "a".repeat(64);
        create(&root.join("offline"), &pkg.filename, b"corrupt");
    }
    let err = execute_install(&req, &TransferControl::new(), |_| {}).unwrap_err();
    assert!(err.contains("SHA-256"), "{err}");
    assert_eq!(read_install_paths(&config), Some(cfg));
}

#[test]
fn invalid_owned_path_preserves_files_and_installed_record() {
    let tmp = TempDir::new().unwrap();
    let catalog = InstallerCatalog::builtin_default();
    let spec = catalog.package("pack-asr").unwrap();
    let outside = create(tmp.path(), "notes.txt", b"mine");
    let owned = create(tmp.path(), "media-models/models/data.bin", b"model");
    let record = InstalledPackageRecord {
        schema_version: 1,
        id: spec.id.clone(),
        version: catalog.version.clone(),
        target: spec.target,
        sha256: "a".repeat(64),
        installed_bytes: 5,
        installed_at: String::new(),
        file_info: Default::default(), cep_directory: None,
        cep_manifest_sha256: None,
        files: vec!["models/data.bin".to_owned(), "../notes.txt".to_owned()],
    };
    save_installed_record(tmp.path(), &record).unwrap();
    assert!(
        uninstall_package(
            tmp.path(),
            &tmp.path().join("cep"),
            &tmp.path().join("prefs/install-paths.json"),
            &record.id,
            &catalog,
            true
        )
        .is_err()
    );
    assert!(outside.is_file());
    assert!(owned.is_file());
    assert!(tmp.path().join(".installed/pack-asr.json").is_file());
}

#[cfg(windows)]
#[test]
fn open_config_cannot_be_replaced_or_lost() {
    use std::os::windows::fs::OpenOptionsExt;
    let tmp = TempDir::new().unwrap();
    let (cfg, config) = initial_paths(tmp.path());
    let held = fs::OpenOptions::new()
        .read(true)
        .share_mode(1)
        .open(&config)
        .unwrap();
    let next = InstallPathsConfig::from_data_root(&tmp.path().join("new"), None);
    assert!(write_install_paths(&config, &next).is_err());
    drop(held);
    assert_eq!(read_install_paths(&config), Some(cfg));
    assert_eq!(fs::read_dir(config.parent().unwrap()).unwrap().count(), 1);
    write_install_paths(&config, &next).unwrap();
    assert_eq!(read_install_paths(&config), Some(next));
}

#[test]
fn directory_cleanup_handles_readonly_files() {
    let tmp = TempDir::new().unwrap();
    let file = create(tmp.path(), "test/sub/file", b"archive");
    let mut permissions = fs::metadata(&file).unwrap().permissions();
    permissions.set_readonly(true);
    fs::set_permissions(&file, permissions).unwrap();
    remove_dir_robust(&tmp.path().join("test")).unwrap();
    assert!(!file.exists());
}

#[test]
fn protected_directories_reject_overlapping_targets_in_both_directions() {
    use crate::validator::require_disjoint_paths;
    let tmp = TempDir::new().unwrap();
    let active = tmp.path().join("application/models");
    let paths = [active.clone()];
    fs::create_dir_all(&active).unwrap();
    for dir in [
        active.clone(),
        active.join("pack/a"),
        tmp.path().join("application"),
    ] {
        assert!(require_disjoint_paths(&[&dir], &paths).is_err());
    }
    let separate = tmp.path().join("application/models-copy");
    assert!(require_disjoint_paths(&[&separate], &paths).is_ok());
    assert!(require_disjoint_paths(&[&separate, &active], &paths).is_err());
    assert!(require_disjoint_paths(&[&separate.join("../models")], &paths).is_err());
}

#[test]
fn local_catalog_resolves_its_own_files_or_an_explicit_offline_source() {
    use crate::downloader::resolve_catalog;
    let tmp = TempDir::new().unwrap();
    let preview = InstallerCatalog::builtin_default();
    let file = create(
        tmp.path(),
        "bundle/installer-catalog.json",
        &serde_json::to_vec(&preview).unwrap(),
    );
    let dir = file.parent().unwrap();
    let other = tmp.path().join("offline");
    for (source, offline, expected) in [
        (file.to_str(), None, dir),
        (file.to_str(), Some(other.as_path()), other.as_path()),
        (None, Some(dir), dir),
    ] {
        let (catalog, _, path) = resolve_catalog(source, offline).unwrap();
        assert_eq!(path.as_deref(), Some(expected));
        assert_eq!(catalog.version, preview.version);
    }
    fs::write(&file, b"incomplete").unwrap();
    assert!(resolve_catalog(None, Some(dir)).is_err());
}

#[test]
fn long_workspace_paths_keep_preview_and_data_counters_separate() {
    let tmp = TempDir::new().unwrap();
    let root = tmp.path().join("model-archive".repeat(15));
    let cfg = InstallPathsConfig::from_data_root(&root, None);
    let workspace = cfg.workspace_root_path();
    create(&workspace, "previews/movie.mp4", b"preview");
    create(&workspace, "library.json", b"data");
    let stats = compute_storage_breakdown(&cfg);
    assert!(!stats.partial);
    assert_eq!((stats.workspace_bytes, stats.cache_bytes), (4, 7));
}

#[test]
fn a_different_cep_extension_is_never_replaced_or_removed() {
    use crate::operations::uninstall_all;
    use crate::paths::{check_cep_destination, installed_package_ids};
    let tmp = TempDir::new().unwrap();
    let (cfg, config) = initial_paths(tmp.path());
    let dest = tmp.path().join("extensions/foreign");
    assert!(!check_cep_destination(&dest, &[]).unwrap());
    let keep = create(&dest, "project.txt", b"personal");
    assert!(check_cep_destination(&dest, &[]).is_err());
    let manifest = create(&dest, "CSXS/manifest.xml", br#"<ExtensionManifest ExtensionBundleId="com.example.other"><!-- com.aelocalizer.cep --></ExtensionManifest>"#);
    assert!(check_cep_destination(&dest, &[]).is_err());
    assert!(!installed_package_ids(&cfg.data_root_path(), &dest).contains("core-cep"));
    assert!(uninstall_all(&dest, &config, false, false, true, true).is_err());
    assert_eq!(fs::read(&keep).unwrap(), b"personal");
    fs::write(
        &manifest,
        include_bytes!("../../../../cep/CSXS/manifest.xml"),
    )
    .unwrap();
    assert!(check_cep_destination(&dest, &[]).unwrap());
    fs::write(&manifest, b"invalid").unwrap();
    assert!(check_cep_destination(&dest, &[]).is_err());
    assert_eq!(fs::read(&keep).unwrap(), b"personal");
}

#[test]
fn a_changed_manifest_cannot_authorize_deletion_through_an_old_receipt() {
    let tmp = TempDir::new().unwrap();
    let (cfg, config) = initial_paths(tmp.path());
    let dest = tmp.path().join("extensions/active");
    let manifest = create(
        &dest,
        "CSXS/manifest.xml",
        include_bytes!("../../../../cep/CSXS/manifest.xml"),
    );
    let record = InstalledPackageRecord {
        schema_version: 1,
        id: "core-cep".into(),
        version: "1".into(),
        target: crate::catalog::PackageTarget::CepExtension,
        sha256: "f".repeat(64),
        installed_bytes: 1,
        installed_at: String::new(),
        file_info: Default::default(), cep_directory: None,
        cep_manifest_sha256: Some(sha256_file(&manifest).unwrap()),
        files: vec!["CSXS/manifest.xml".to_owned()],
    };
    save_installed_record(&cfg.data_root_path(), &record).unwrap();
    fs::write(
        &manifest,
        br#"<ExtensionManifest ExtensionBundleId="com.aelocalizer.cep"/>"#,
    )
    .unwrap();
    assert!(crate::operations::uninstall_all(&dest, &config, false, false, true, true).is_err());
    assert!(manifest.exists());
}

#[test]
fn migration_does_not_overwrite_an_unregistered_setup_executable() {
    let tmp = TempDir::new().unwrap();
    let root = tmp.path();
    let (cfg, config) = initial_paths(root);
    let source = create(root, "old/workspace/index.json", b"original");
    let existing = create(root, "new/AeLocalizerSetup.exe", b"other program");
    let result = migrate_data_root(
        &cfg,
        &root.join("new"),
        &root.join("extensions/cep"),
        &config,
        true,
        true, None,
        &TransferControl::new(),
        |_| {},
    );
    assert!(result.unwrap_err().contains("未登记"));
    assert_eq!(fs::read(existing).unwrap(), b"other program");
    assert_eq!(fs::read(source).unwrap(), b"original");
    assert_eq!(read_install_paths(&config), Some(cfg));
}

#[test]
fn migration_retains_originals_when_destination_changes_during_verification() {
    let tmp = TempDir::new().unwrap();
    let root = tmp.path();
    let (cfg, config) = initial_paths(root);
    for n in 0..31 {
        create(root, &format!("old/workspace/{n}.json"), b"original");
    }
    let mut checks = 0;
    let result = migrate_data_root(
        &cfg,
        &root.join("new"),
        &root.join("extensions/cep"),
        &config,
        true,
        true, None,
        &TransferControl::new(),
        |progress| {
            if progress.stage_title.contains("核对") {
                checks += 1;
                if checks == 2 {
                    fs::remove_file(root.join("new/workspace/0.json")).unwrap();
                }
            }
        },
    );
    assert_eq!(checks, 2);
    assert!(result.is_err());
    assert_eq!(
        fs::read_dir(root.join("old/workspace")).unwrap().count(),
        31
    );
    assert_eq!(read_install_paths(&config), Some(cfg));
}

#[test]
fn migration_cannot_discard_a_newer_install_path_selection() {
    let tmp = TempDir::new().unwrap();
    let root = tmp.path();
    let (cfg, config) = initial_paths(root);
    let source = create(root, "old/workspace/index.json", b"original");
    let newer = InstallPathsConfig::from_data_root(&root.join("another"), None);
    let result = migrate_data_root(
        &cfg,
        &root.join("new"),
        &root.join("extensions/cep"),
        &config,
        true,
        true, None,
        &TransferControl::new(),
        |_| write_install_paths(&config, &newer).unwrap(),
    );
    assert!(result.unwrap_err().contains("路径配置"));
    assert_eq!(fs::read(source).unwrap(), b"original");
    assert_eq!(read_install_paths(&config), Some(newer));
}

#[test]
fn migration_into_the_cep_extensions_folder_never_starts_copying() {
    let tmp = TempDir::new().unwrap();
    let root = tmp.path();
    let (cfg, config) = initial_paths(root);
    let source = create(root, "old/workspace/index.json", b"original");
    let result = migrate_data_root(
        &cfg,
        &root.join("new"),
        &root.join("cep"),
        &config,
        true,
        true, None,
        &TransferControl::new(),
        |_| panic!("copy must not start"),
    );
    assert!(result.unwrap_err().contains("CEP"));
    assert!(source.exists());
    assert!(!root.join("new").exists());
    assert_eq!(read_install_paths(&config), Some(cfg));
}

#[test]
fn range_must_match_the_local_offset_declared_size_and_response_length() {
    use crate::downloader::checked_range_total;
    assert_eq!(
        checked_range_total(Some("bytes 5-8/9"), 5, 9, Some(4)).unwrap(),
        9
    );
    assert_eq!(
        checked_range_total(Some("bytes 5-8/*"), 5, 9, None).unwrap(),
        9
    );
    for header in [
        None,
        Some("bytes 0-3/9"),
        Some("bytes 5-8/11"),
        Some("bytes 5-7/9"),
        Some("bytes 5-9/9"),
        Some("items 5-8/9"),
        Some("bytes */9"),
    ] {
        assert!(
            checked_range_total(header, 5, 9, Some(4)).is_err(),
            "{header:?}"
        );
    }
}

#[test]
fn non_file_download_checkpoints_are_preserved_before_the_request() {
    let tmp = TempDir::new().unwrap();
    let keep = create(tmp.path(), "model.zip.part/keep.txt", b"mine");
    let err = download_with_resume(
        &["http://127.0.0.1:1/model".into()],
        &tmp.path().join("model.zip"),
        9,
        &"f".repeat(64),
        &TransferControl::new(),
        |_| {},
    )
    .unwrap_err();
    assert!(err.contains("普通文件"));
    assert_eq!(fs::read(keep).unwrap(), b"mine");
}

#[cfg(windows)]
#[test]
fn a_locked_model_rolls_back_the_earlier_files_and_preserves_other_components() {
    use crate::package::{PublishMode, Snapshot, publish_files};
    use std::os::windows::fs::OpenOptionsExt;
    let tmp = TempDir::new().unwrap();
    let stage = tmp.path().join("stage");
    let target = tmp.path().join("models");
    let first = create(&target, "first", b"old");
    let locked = create(&target, "locked", b"busy");
    let unrelated = create(&target, "keep", b"keep me");
    let names = vec!["first".to_owned(), "extra".to_owned(), "locked".to_owned()];
    let managed = names.iter().cloned().collect();
    for name in &names {
        create(&stage, name, b"new");
    }
    let held = fs::OpenOptions::new()
        .read(true)
        .share_mode(1)
        .open(&locked)
        .unwrap();
    let result = publish_files(&stage, &target, PublishMode::Merge(&names, &managed), Snapshot::read(&stage).unwrap(), |_| {
        panic!("must not record a partial install")
    });
    assert!(result.is_err());
    drop(held);
    assert_eq!(fs::read(&first).unwrap(), b"old");
    assert_eq!(fs::read(&locked).unwrap(), b"busy");
    assert_eq!(fs::read(&unrelated).unwrap(), b"keep me");
    assert!(!target.join("extra").exists());
    publish_files(&stage, &target, PublishMode::Merge(&names, &managed), Snapshot::read(&stage).unwrap(), |_| Ok(())).unwrap();
    assert_eq!(fs::read(first).unwrap(), b"new");
    assert_eq!(fs::read(locked).unwrap(), b"new");
    assert_eq!(fs::read(unrelated).unwrap(), b"keep me");
}

#[test]
fn a_record_error_restores_the_previous_cep_and_new_install_retains_late_files() {
    use crate::package::{PublishMode, Snapshot, publish_files};
    let tmp = TempDir::new().unwrap();
    let stage = tmp.path().join("stage");
    let target = tmp.path().join("cep");
    let old = create(&target, "index.html", b"keep");
    let new = create(&stage, "index.html", b"new");
    let result = publish_files(&stage, &target, PublishMode::ReplaceExtension, Snapshot::read(&stage).unwrap(), |_| {
        assert_eq!(fs::read(&old).unwrap(), b"new");
        Err("record unavailable".into())
    });
    assert_eq!(result.unwrap_err(), "record unavailable");
    assert_eq!(fs::read(&old).unwrap(), b"keep");
    assert_eq!(fs::read(&new).unwrap(), b"new");
    assert!(publish_files(&stage, &target, PublishMode::Empty, Snapshot::read(&stage).unwrap(), |_| Ok(())).is_err());
    assert_eq!(fs::read(old).unwrap(), b"keep");
    assert_eq!(fs::read(new).unwrap(), b"new");
}

#[test]
fn reinstall_keeps_custom_workspace_and_cache_locations() {
    use std::io::Write;
    use zip::{ZipWriter, write::SimpleFileOptions};
    let tmp = TempDir::new().unwrap();
    let root = tmp.path();
    let (mut cfg, config_file) = initial_paths(root);
    cfg.workspace_root = root
        .join("independent/workspace")
        .to_string_lossy()
        .into_owned();
    cfg.media_cache_root = root
        .join("independent/cache")
        .to_string_lossy()
        .into_owned();
    let prefs = create(&cfg.workspace_root_path(), "prefs.json", b"keep");
    write_install_paths(&config_file, &cfg).unwrap();

    let offline = root.join("offline");
    fs::create_dir(&offline).unwrap();
    let mut catalog = InstallerCatalog::builtin_default();
    let core = catalog
        .packages
        .iter_mut()
        .find(|p| p.id == "core-cep")
        .unwrap();
    let archive = offline.join(&core.filename);
    let mut zip = ZipWriter::new(fs::File::create(&archive).unwrap());
    let manifest = include_bytes!("../../../../cep/CSXS/manifest.xml");
    zip.start_file("CSXS/manifest.xml", SimpleFileOptions::default())
        .unwrap();
    zip.write_all(manifest).unwrap();
    drop(zip.finish().unwrap());
    core.archive_bytes = fs::metadata(&archive).unwrap().len();
    core.installed_bytes = manifest.len() as u64;
    core.sha256 = sha256_file(&archive).unwrap();
    let req = InstallRequest {
        catalog,
        selected_package_ids: vec!["core-cep".into()],
        enable_cuda: false,
        include_required: true,
        data_root: cfg.data_root_path(),
        cep_dir: root.join("extensions/panel"),
        config_file,
        offline_sources: vec![offline],
        keep_archives: false,
        skip_vc_redist: true,
        skip_registry: true,
        skip_ae_running_check: true,
    };
    let install = || execute_install(&req, &TransferControl::new(), |_| {}).unwrap();
    assert_eq!(install().installed_ids, ["core-cep"]);
    assert_eq!(install().skipped_ids, ["core-cep"]);
    let updated = read_install_paths(&req.config_file).unwrap();
    assert_eq!(updated.workspace_root, cfg.workspace_root);
    assert_eq!(updated.media_cache_root, cfg.media_cache_root);
    assert_eq!(fs::read(prefs).unwrap(), b"keep");
    assert!(!cfg.data_root_path().join("workspace").exists());
    assert!(!cfg.data_root_path().join("cache").exists());
    assert!(!cfg.media_cache_root_path().exists());
    assert!(archive.is_file());
}

#[test]
fn invalid_or_external_roots_cannot_direct_maintenance_to_the_wrong_folder() {
    use crate::paths::load_install_paths;
    let tmp = TempDir::new().unwrap();
    let (mut cfg, file) = initial_paths(tmp.path());
    cfg.media_models_root = tmp.path().join("separate").to_string_lossy().into_owned();
    write_install_paths(&file, &cfg).unwrap();
    let restored = load_install_paths(&file).unwrap().unwrap();
    assert_eq!(restored, cfg);
    assert!(restored.managed_model_root().is_err());
    for invalid in [
        String::new(),
        "relative".into(),
        tmp.path()
            .join("../elsewhere")
            .to_string_lossy()
            .into_owned(),
    ] {
        cfg.workspace_root = invalid;
        write_install_paths(&file, &cfg).unwrap();
        assert!(load_install_paths(&file).is_err());
    }
}

#[cfg(windows)]
#[test]
fn locked_rollback_reports_the_backup_index_and_keeps_the_original() {
    use crate::package::{PublishMode, Snapshot, publish_files};
    use std::os::windows::fs::OpenOptionsExt;
    let tmp = TempDir::new().unwrap();
    let stage = tmp.path().join("stage");
    let target = tmp.path().join("models");
    let file = create(&target, "second", b"old");
    create(&stage, "first", b"new");
    create(&stage, "second", b"new");
    let names = vec!["first".into(), "second".into()];
    let managed = names.iter().cloned().collect();
    let mut lock = None;
    let error = publish_files(&stage, &target, PublishMode::Merge(&names, &managed), Snapshot::read(&stage).unwrap(), |_| {
        lock = Some(
            fs::OpenOptions::new()
                .read(true)
                .share_mode(1)
                .open(&file)
                .unwrap(),
        );
        Err("cannot save".into())
    })
    .unwrap_err();
    drop(lock);
    let backup = fs::read_dir(tmp.path())
        .unwrap()
        .map(|e| e.unwrap().path())
        .find(|p| {
            p.file_name()
                .unwrap()
                .to_string_lossy()
                .starts_with(".rollback-")
        })
        .unwrap();
    assert!(error.contains(&file.display().to_string()));
    assert!(error.contains(&backup.display().to_string()));
    assert!(error.contains("备份目录的 1"));
    assert_eq!(fs::read(backup.join("1")).unwrap(), b"old");
    assert!(!target.join("first").exists());
}

#[test]
fn reinstall_repairs_same_size_corruption_and_missing_non_key_files() {
    use crate::catalog::VerifyFileSpec;
    use std::io::Write;
    use zip::{ZipWriter, write::SimpleFileOptions};

    let tmp = TempDir::new().unwrap();
    let root = tmp.path();
    let (cfg, config_file) = initial_paths(root);
    let offline = root.join("offline");
    fs::create_dir(&offline).unwrap();
    let mut catalog = InstallerCatalog::builtin_default();
    let pkg = catalog
        .packages
        .iter_mut()
        .find(|p| p.id == "runtime-media-locks")
        .unwrap();
    let archive = offline.join(&pkg.filename);
    let mut zip = ZipWriter::new(fs::File::create(&archive).unwrap());
    for name in ["models.lock.json", "models.asr.lock.json"] {
        zip.start_file(name, SimpleFileOptions::default()).unwrap();
        zip.write_all(b"{}").unwrap();
    }
    drop(zip.finish().unwrap());
    pkg.archive_bytes = archive.metadata().unwrap().len();
    pkg.installed_bytes = 4;
    pkg.file_count = 2;
    pkg.sha256 = sha256_file(&archive).unwrap();
    pkg.verify_files = vec![VerifyFileSpec {
        path: "models.lock.json".into(),
        sha256: Some(sha256_file(&create(&offline, "key", b"{}")).unwrap()),
    }];
    let req = InstallRequest {
        selected_package_ids: vec![pkg.id.clone()],
        catalog,
        enable_cuda: false,
        include_required: false,
        data_root: cfg.data_root_path(),
        cep_dir: root.join("extensions/panel"),
        config_file,
        offline_sources: vec![offline],
        keep_archives: false,
        skip_vc_redist: true,
        skip_registry: true,
        skip_ae_running_check: true,
    };
    let install = || execute_install(&req, &TransferControl::new(), |_| {}).unwrap();
    assert_eq!(install().installed_ids, req.selected_package_ids);
    assert_eq!(install().skipped_ids, req.selected_package_ids);
    let key = cfg.media_models_root_path().join("models.lock.json");
    let other = cfg.media_models_root_path().join("models.asr.lock.json");
    let prefs = create(&cfg.workspace_root_path(), "prefs.json", b"keep");
    fs::write(&key, b"[]").unwrap();
    assert_eq!(install().installed_ids, req.selected_package_ids);
    assert_eq!(fs::read(&key).unwrap(), b"{}");
    fs::remove_file(&other).unwrap();
    assert_eq!(install().installed_ids, req.selected_package_ids);
    assert_eq!(fs::read(&other).unwrap(), b"{}");
    let control = TransferControl::new();
    let cancelled = execute_install(&req, &control, |_| control.cancel());
    assert!(cancelled.unwrap_err().contains("取消"));
    assert_eq!(fs::read(&prefs).unwrap(), b"keep");
    assert!(archive.is_file());
}

#[test]
fn cache_preserves_delivered_and_final_media_but_reclaims_review_outputs() {
    use serde_json::json;
    let tmp = TempDir::new().unwrap();
    let cfg = InstallPathsConfig::from_data_root(tmp.path(), None);
    let jobs = cfg.media_cache_root_path().join("jobs");
    let mut expected_bytes = 0;
    let mut outputs = Vec::new();
    for (n, (kind, state, delivered, options, media, keep)) in [
        ("matte", "completed", false, json!({}), "video", true),
        ("enhance", "completed", false, json!({}), "image", true),
        ("audio", "completed", false, json!({}), "audio", true),
        ("quickExport", "completed", false, json!({}), "video", true),
        ("subtitles", "completed", true, json!({"preview": true}), "srt", true),
        ("matte", "completed", false, json!({"preview": true}), "video", false),
        ("enhance", "completed", false, json!({"pickFrame": true}), "video", false),
        ("audio", "completed", false, json!({"deduplicate": "review"}), "audio", false),
        ("quickExport", "completed", false, json!({}), "srt", false),
        ("audio", "failed", true, json!({}), "audio", false),
        ("subtitles", "completed", false, json!({}), "video", false),
    ].into_iter().enumerate() {
        let id = format!("{n:032x}");
        let body = serde_json::to_vec(&json!({
            "id": id, "state": state, "kind": kind, "options": options, "deliveredToAe": delivered,
            "results": [{}, {"artifacts": [null, "x", {"mediaType": "srt"}, {"mediaType": media}]}]
        })).unwrap();
        create(&jobs.join(&id), "job.json", &body);
        let output = create(&jobs.join(&id), "out/result", b"media");
        if !keep {
            expected_bytes += body.len() as u64 + 5;
        }
        outputs.push((output, keep));
    }
    let scene = jobs.join("f".repeat(32));
    create(&scene, "job.json", br#"{"kind":"sceneExport","state":"completed","results":[{"artifacts":[{"mediaType":"video"}]}]}"#);
    outputs.push((create(&scene, "out/result", b"media"), true));
    let outcome = clear_cache(&cfg).unwrap();
    assert_eq!(outcome.preserved_output_jobs, 6);
    assert_eq!((outcome.skipped_items, outcome.removed_items, outcome.skipped_active_jobs), (0, 6, 0));
    assert_eq!(outcome.freed_bytes, expected_bytes);
    for (file, keep) in outputs {
        assert_eq!(file.is_file(), keep,"{}", file.display());
        if keep {
            assert_eq!(fs::read(file).unwrap(), b"media");
        }
    }
}

#[test]
fn renders_only_reclaims_exact_ae_names_and_counts_the_top_level_cache() {
    use serde_json::json;
    let tmp = TempDir::new().unwrap();
    let cfg = InstallPathsConfig::from_data_root(tmp.path(), None);
    let renders = cfg.workspace_root_path().join("renders");
    let file = create(&renders,"ae-12ABcd",b"123");
    let folder = create(&renders,"ae-aZ09ef/input-1.avi",b"4567");
    let user = create(&cfg.workspace_root_path(),"project/renders/ae-abcdef",b"nested");
    let keep = ["ae-12345","ae-1234567","ae-abc_12","ae-123456.mov","mine/clip"];
    for name in keep {
        create(&renders, name,b"x");
    }
    let sizes = compute_storage_breakdown(&cfg);
    assert_eq!((sizes.workspace_bytes, sizes.cache_bytes, sizes.total_bytes), (6, 12, 18));
    let jobs = cfg.media_cache_root_path().join("jobs");
    released_record(&cfg, &folder);
    let queued = create(&renders, "ae-Q123ab/input.avi", b"queued");
    let running = create(&renders, "ae-R456cd/nested/input.avi", b"running");
    for (n, (state, input)) in [("queued", &queued), ("running", &running)].into_iter().enumerate() {
        let id = format!("{n:032x}");
        let job = json!({
            "id": id, "state": state, "inputs": [
                {"path": tmp.path().join("elsewhere/ae-aZ09ef/input-1.avi")},
                {"path": input.to_str().unwrap().to_uppercase()}
            ]
        });
        create(&jobs.join(id), "job.json", &serde_json::to_vec(&job).unwrap());
    }
    let result = clear_cache(&cfg).unwrap();
    assert_eq!((result.freed_bytes, result.removed_items, result.skipped_items), (4, 1, 8));
    assert_eq!(result.skipped_active_jobs, 2);
    assert_eq!(fs::read(file).unwrap(), b"123");
    assert_eq!(fs::read(queued).unwrap(), b"queued");
    assert_eq!(fs::read(running).unwrap(), b"running");
    assert!(!folder.parent().unwrap().exists());
    assert_eq!(fs::read(user).unwrap(),b"nested");
    for name in keep {
        assert_eq!(fs::read(renders.join(name)).unwrap(),b"x");
    }
}

#[test]
fn full_uninstall_removes_installed_files_and_keeps_preexisting_user_data() {
    use crate::catalog::{PackageTarget, VerifyFileSpec};
    use crate::operations::uninstall_all;
    use std::io::Write;
    use zip::{ZipWriter, write::SimpleFileOptions};
    let tmp = TempDir::new().unwrap();
    let root = tmp.path().join("创作");
    let model = create(&root.join("models").join("自建模型"), "keep.bin", b"custom");
    let project = create(&root.join("workspace"), "user_project.aep", b"project");
    let private = create(&root.join("media-models").join("voice"), "other.bin", b"private");
    let offline = tmp.path().join("offline");
    fs::create_dir(&offline).unwrap();
    let mut catalog = InstallerCatalog::builtin_default();
    let pkg = catalog.packages.iter_mut().find(|p| p.id=="runtime-media-locks").unwrap();
    pkg.target = PackageTarget::ModelsRoot;
    let archive = offline.join(&pkg.filename);
    let mut zip = ZipWriter::new(fs::File::create(&archive).unwrap());
    zip.start_file("owned/model.bin", SimpleFileOptions::default()).unwrap();
    zip.write_all(b"weights").unwrap();
    drop(zip.finish().unwrap());
    pkg.archive_bytes = archive.metadata().unwrap().len();
    pkg.installed_bytes = 7;
    pkg.file_count = 1;
    pkg.sha256 = sha256_file(&archive).unwrap();
    pkg.verify_files = vec![VerifyFileSpec {
        path: "owned/model.bin".into(),
        sha256: None
    }];
    let req = InstallRequest {
        selected_package_ids: vec![pkg.id.clone()],
        catalog,
        enable_cuda: false,
        include_required: false,
        data_root: root.clone(),
        cep_dir: tmp.path().join("extensions/panel"),
        config_file: tmp.path().join("prefs/install-paths.json"),
        offline_sources: vec![offline],
        keep_archives: false,
        skip_vc_redist: true,
        skip_registry: true,
        skip_ae_running_check: true,
    };
    execute_install(&req, &TransferControl::new(), |_| {}).unwrap();
    assert_eq!(fs::read(root.join("models/owned/model.bin")).unwrap(),b"weights");
    assert!(root.join(crate::paths::SETUP_EXE_NAME).is_file());
    let job = format!("cache/jobs/{}/job.json","a".repeat(32));
    create(&root, &job,br#"{"state":"completed"}"#);
    create(&root,"workspace/workspace.json",b"{}");
    create(&root,"workspace/renders/ae-123abc/input-1.avi",b"clip");
    create(&root,".downloads/aeloc-cep-12.16.0-core-cep.zip.part",b"part");
    let zxp = create(&root, ".downloads/aeloc-cep-12.16.0-core-cep.zxp", b"core");
    let partial = create(&root, ".downloads/aeloc-cep-12.16.0-core-cep.zxp.part", b"part");
    let result = uninstall_all(&req.cep_dir, &req.config_file, true, true, true, true).unwrap();
    assert!(result.removed_models && result.removed_user_data);
    assert!(!zxp.exists() && !partial.exists());
    for name in ["models/owned",".installed",".downloads","cache","workspace/workspace.json","workspace/renders"] {
        assert!(!root.join(name).exists(),"{name}");
    }
    assert!(!req.config_file.exists());
    assert!(!root.join(crate::paths::SETUP_EXE_NAME).exists());
    assert!(archive.is_file());
    let notes = result.preserved_notes.join("\n");
    for (path, contents) in [(model,"custom"), (project,"project"), (private,"private")] {
        assert_eq!(fs::read_to_string(&path).unwrap(), contents);
        assert!(notes.contains(path.to_str().unwrap()),"{notes}");
    }
}

#[test]
fn uninstall_preserves_active_jobs_project_outputs_and_personal_presets() {
    use serde_json::json;
    let tmp = TempDir::new().unwrap();
    let (cfg, config) = initial_paths(tmp.path());
    let jobs = cfg.media_cache_root_path().join("jobs");
    let mut protected = Vec::new();
    for (index, (state, kind, delivered)) in [
        ("queued", "audio", false),
        ("running", "matte", false),
        ("completed", "subtitles", true),
        ("completed", "matte", false),
        ("completed", "enhance", false),
        ("completed", "audio", false),
        ("completed", "quickExport", false),
        ("completed", "sceneExport", false),
    ].into_iter().enumerate() {
        let id = format!("{index:032x}");
        let dir = jobs.join(&id);
        let body = json!({
            "id": id, "state": state, "kind": kind, "deliveredToAe": delivered,
            "results": [{"artifacts": [{"mediaType": "video"}]}]
        }).to_string();
        create(&dir, "job.json", body.as_bytes());
        create(&dir, "out/result", b"media");
        protected.push((dir, body, state));
    }
    let preview = jobs.join("f".repeat(32));
    create(&preview, "job.json", br#"{"state":"completed","kind":"matte","options":{"preview":true},"results":[{"artifacts":[{"mediaType":"video"}]}]}"#);
    let presets = cfg.workspace_root_path().join("presets");
    let first = create(&presets, "demo.aelocpreset", b"mine");
    let nested = create(&presets, "custom/Only.FFX", b"ffx");
    let workspace = create(&cfg.workspace_root_path(), "workspace.json", b"{}");

    let result = crate::operations::uninstall_all(&tmp.path().join("cep"), &config, true, true, true, true).unwrap();
    assert!(!workspace.exists() && !preview.exists());
    assert_eq!(fs::read(first).unwrap(), b"mine");
    assert_eq!(fs::read(nested).unwrap(), b"ffx");
    let notes = result.preserved_notes;
    assert!(notes.iter().any(|s| s.contains("个人预设") && s.contains(presets.to_str().unwrap())), "{notes:?}");
    for (dir, body, state) in protected {
        assert_eq!(fs::read_to_string(dir.join("job.json")).unwrap(), body);
        assert_eq!(fs::read(dir.join("out/result")).unwrap(), b"media");
        let reason = if state == "completed" { "AE 工程引用" } else { "排队或运行" };
        assert!(notes.iter().any(|s| s.contains(dir.to_str().unwrap()) && s.contains(reason)), "{notes:?}");
    }
}

#[test]
fn uninstall_removes_empty_preset_directory_and_only_recognized_render_inputs() {
    let tmp = TempDir::new().unwrap();
    let (cfg, config) = initial_paths(tmp.path());
    let workspace = cfg.workspace_root_path();
    let presets = workspace.join("presets");
    fs::create_dir_all(&presets).unwrap();
    let renders = workspace.join("renders").join("ae-123abc");
    let generated = [
        "input-1.avi", "input-2.mov", "input-3.wav", "input-4.aif", "INPUT-5.AIFF",
        "input-6.png", "input-7.mp4", "input-8.mxf", "input-0-still-00.png",
        "input-12-still-345.tif", "Input-01-STILL-7.TIFF",
    ];
    let unknown = [
        "user_note.txt", "input-1-still-.png", "input-1-still-2.mov", "input-1.tiff",
        "input-+1.aif", "input-x-still-1.tif", "input-1-still-2.png.bak",
    ];
    for name in generated.into_iter().chain(unknown) {
        create(&renders, name, b"file");
    }
    let result = crate::operations::uninstall_all(&tmp.path().join("cep"), &config, true, true, true, true).unwrap();
    assert!(!presets.exists());
    for name in generated {
        assert!(!renders.join(name).exists(), "{name}");
    }
    for name in unknown {
        let path = renders.join(name);
        assert_eq!(fs::read(&path).unwrap(), b"file");
        assert!(result.preserved_notes.iter().any(|s| s.contains(path.to_str().unwrap())), "{name}");
    }
}

#[test]
fn uninstall_without_receipts_preserves_unknown_and_malformed_entries() {
    let tmp = TempDir::new().unwrap();
    let (cfg, config) = initial_paths(tmp.path());
    let root = cfg.data_root_path();
    let mut keep = Vec::new();
    for path in ["models/custom.bin","media-models/model.bin",".downloads/notes.zip",".downloads/folder/user",
        ".downloads/notes.zxp", ".downloads/aeloc-cep-12.16.0-pack-user.zxp",
        ".installed/info.json","workspace/other/user.aep","workspace/presets/notes.txt","cache/private",
        "cache/jobs/unknown/keep","cache/registry/notes"] {
        keep.push(create(&root, &path.replace('/', std::path::MAIN_SEPARATOR_STR),b"mine"));
    }
    let bad = format!("cache/jobs/{}/job.json","b".repeat(32));
    let malformed = create(&root, &bad.replace('/', std::path::MAIN_SEPARATOR_STR), b"{");
    let result = crate::operations::uninstall_all(&tmp.path().join("cep"), &config, true, true, true, true).unwrap();
    let notes = result.preserved_notes.join("\n");
    assert_eq!(fs::read(&malformed).unwrap(), b"{");
    assert!(notes.contains(malformed.parent().unwrap().to_str().unwrap()), "{notes}");
    for file in keep {
        assert_eq!(fs::read(&file).unwrap(), b"mine");
        assert!(notes.contains(file.to_str().unwrap()) || notes.contains(file.parent().unwrap().to_str().unwrap()),"{notes}");
    }
}

fn node_path_id(path: &Path) -> String {
    use sha2::{Digest, Sha256};
    let value = path.to_str().unwrap();
    let normalized = if cfg!(windows) { value.to_lowercase() } else { value.to_owned() };
    format!("{:x}", Sha256::digest(normalized.as_bytes()))
}

#[test]
fn migration_remaps_registered_and_scanned_presets_and_preserves_external_metadata() {
    use serde_json::{Value, json};
    let tmp = TempDir::new().unwrap();
    let root = tmp.path();
    let (cfg, config) = initial_paths(root);
    let old = cfg.workspace_root_path();
    let new_root = root.join("NewData");
    let new = new_root.join("workspace");
    let preset = create(&old.join("presets"),"demo.aelocpreset",b"preset");
    let scanned = create(&old.join("presets").join("Nested"),"Only.FFX",b"scanned");
    let auto = create(&old.join("presets"),"auto.aelocpreset",b"auto");
    let clip = create(&cfg.media_cache_root_path(),"clip.mp4",b"clip");
    let old_id = node_path_id(&preset);
    let video_name = format!("previews/preset-{old_id}-a1b2c3d4e5f6.webm");
    let image_name = format!("previews/preset-img-{old_id}-a1b2c3d4e5f6.png");
    let video = create(&old, &video_name,b"video");
    let image = create(&old, &image_name,b"image");
    let external = Path::new(r"Z:\External\clip.mp4");
    let external_id = node_path_id(external);
    let sibling = root.join("old2").join("outside.mp4");
    let preview = if cfg!(windows) {video.to_str().unwrap().to_uppercase().replace('\\',"/")}
                else {video.display().to_string()};
    let state = json!({
        "paths": [preset, clip, external, sibling],
        "directory": old,
        "directories": {"preset": old.join("presets"),"all": sibling},
        "folderLists": {"preset": [old.join("presets"), sibling],"all": [cfg.data_root_path()]},
        "metadata": {
            (old_id.clone()): {"favorite": true,"tags": ["常用","Demo"],"presetVideoPath": preview,
                "presetImagePath": image,"presetPreviewKind": "video"},
            (node_path_id(&scanned)): {"favorite": true,"presetImagePath": image},
            (node_path_id(&auto)): {"tags": ["auto"]},
            (node_path_id(&clip)): {"tags": ["media"]},
            (external_id.clone()): {"favorite": false,"tags": ["external"],"presetVideoPath": external},
            "other": {"presetVideoPath": video}
        }
    });
    create(&old,"workspace.json", &serde_json::to_vec(&state).unwrap());
    let mirror=br#"{"version":2,"ui":{"theme":"dark"}}"#;
    create(&old,"ui-snapshot.json", mirror);
    let result = migrate_data_root(&cfg, &new_root, &root.join("cep/extension"), &config, true, true, None,
        &TransferControl::new(), |_| {}).unwrap();
    assert!(result.removed_old);
    assert!(!old.exists() && !clip.exists());
    assert_eq!(read_install_paths(&config).unwrap().workspace_root_path(), new);
    let saved: Value = serde_json::from_slice(&fs::read(new.join("workspace.json")).unwrap()).unwrap();
    let new_preset = new.join("presets").join("demo.aelocpreset");
    let new_scanned = new.join("presets").join("Nested").join("Only.FFX");
    let new_auto = new.join("presets").join("auto.aelocpreset");
    let new_clip = new_root.join("cache").join("clip.mp4");
    let new_video = new.join("previews").join(video.file_name().unwrap());
    let new_image = new.join("previews").join(image.file_name().unwrap());
    assert_eq!(saved["paths"], json!([new_preset, new_clip, external, sibling]));
    assert_eq!(saved["directory"], json!(new));
    assert_eq!(saved["directories"], json!({"preset": new.join("presets"),"all": sibling}));
    assert_eq!(saved["folderLists"], json!({"preset": [new.join("presets"), sibling],"all": [new_root]}));
    let md = &saved["metadata"];
    for id in [old_id, node_path_id(&scanned), node_path_id(&auto), node_path_id(&clip)] {
        assert!(md.get(id).is_none());
    }
    assert_eq!(md[node_path_id(&new_preset)], json!({"favorite": true,"tags": ["常用","Demo"],
        "presetVideoPath": new_video,"presetImagePath": new_image,"presetPreviewKind": "video"}));
    assert_eq!(md[node_path_id(&new_scanned)], json!({"favorite": true,"presetImagePath": new_image}));
    assert_eq!(md[node_path_id(&new_auto)], json!({"tags": ["auto"]}));
    assert_eq!(md[node_path_id(&new_clip)], json!({"tags": ["media"]}));
    assert_eq!(md[&external_id], state["metadata"][&external_id]);
    assert_eq!(md["other"]["presetVideoPath"], json!(new_video));
    for file in [new_preset, new_scanned, new_auto, new_clip, new_video, new_image] {
        assert!(file.is_file(),"{}", file.display());
    }
    assert_eq!(fs::read(new.join("ui-snapshot.json")).unwrap(), mirror);
}

#[test]
fn migration_remaps_only_managed_job_paths_without_workspace_json() {
    use serde_json::{Value, json};
    let tmp = TempDir::new().unwrap();
    let root = tmp.path();
    let (cfg, config) = initial_paths(root);
    let id = "a1".repeat(16);
    let cache = cfg.media_cache_root_path();
    let job = cache.join("jobs").join(&id);
    let input = create(&cfg.workspace_root_path().join("renders"), "input-1.avi", b"input");
    let artifact = create(&job.join("out"), "Result.mp4", b"output");
    let preview = if cfg!(windows) {
        format!("{}/preview.png", cache.to_str().unwrap().to_uppercase().replace('\\', "/"))
    } else {
        cache.join("preview.png").display().to_string()
    };
    let external = r"Z:\Source\clip.mp4";
    let sibling = cfg.data_root_path().join("cache-backup").join("keep.mp4");
    let download = cfg.downloads_dir().join("pack.zip");
    let escape = cache.join("..").join("private").join("keep.mov");
    let unchanged = json!([external, sibling, download, escape, "relative/path", 17, false, null]);
    let body = json!({
        "id": id, "state": "completed",
        "inputs": [{"path": input}, {"path": external}],
        "results": [{
            "artifacts": [{"path": artifact}], "previewPath": preview,
            "outputPath": cfg.models_root_path().join("model.bin"),
            "path": cfg.media_models_root_path().join("voice.bin")
        }],
        "history": [[cache, {"files": unchanged}]]
    }).to_string();
    let source = create(&job, "job.json", body.as_bytes());
    create(&cache.join("jobs").join("manual"), "job.json", body.as_bytes());
    create(&job.join("nested"), "job.json", body.as_bytes());
    let new = root.join("NewData");
    let jobs = new.join("cache").join("jobs");
    let unrelated = create(&jobs.join("b".repeat(32)), "job.json", body.as_bytes());
    let result = migrate_data_root(&cfg, &new, &root.join("cep/extension"), &config, true, true, None,
        &TransferControl::new(), |_| {}).unwrap();
    assert!(result.removed_old);
    assert!(!source.exists() && !job.exists());
    assert_eq!(read_install_paths(&config).unwrap().data_root_path(), new);
    let moved = jobs.join(&id);
    let saved: Value = serde_json::from_slice(&fs::read(moved.join("job.json")).unwrap()).unwrap();
    let new_input = new.join("workspace").join("renders").join("input-1.avi");
    let new_artifact = moved.join("out").join("Result.mp4");
    assert_eq!(saved, json!({
        "id": id, "state": "completed",
        "inputs": [{"path": new_input}, {"path": external}],
        "results": [{
            "artifacts": [{"path": new_artifact}], "previewPath": new.join("cache").join("preview.png"),
            "outputPath": new.join("models").join("model.bin"),
            "path": new.join("media-models").join("voice.bin")
        }],
        "history": [[new.join("cache"), {"files": unchanged}]]
    }));
    assert_eq!(fs::read(new_input).unwrap(), b"input");
    assert_eq!(fs::read(new_artifact).unwrap(), b"output");
    for file in [jobs.join("manual/job.json"), moved.join("nested/job.json"), unrelated] {
        assert_eq!(fs::read_to_string(file).unwrap(), body);
    }
}

#[test]
fn failed_configuration_switch_restores_job_and_workspace_copies() {
    use serde_json::json;
    let tmp = TempDir::new().unwrap();
    let root = tmp.path();
    let (cfg, config) = initial_paths(root);
    let new = root.join("new");
    let newer = InstallPathsConfig::from_data_root(&root.join("another"), None);
    let job = format!("cache/jobs/{}/job.json", "c".repeat(32));
    let body = json!({"inputs": [{"path": cfg.media_cache_root_path().join("clip.mov")}]}).to_string();
    let state = json!({"directory": cfg.workspace_root_path()}).to_string();
    create(&cfg.data_root_path(), &job, body.as_bytes());
    create(&cfg.workspace_root_path(), "workspace.json", state.as_bytes());
    let error = migrate_data_root(&cfg, &new, &root.join("cep/extension"), &config, true, true, None,
        &TransferControl::new(), |progress| {
            if progress.stage_title.contains("核对") {
                write_install_paths(&config, &newer).unwrap();
            }
        }).unwrap_err();
    assert!(error.contains("路径配置"), "{error}");
    assert_eq!(read_install_paths(&config), Some(newer));
    for dir in [cfg.data_root_path(), new] {
        assert_eq!(fs::read_to_string(dir.join(&job)).unwrap(), body);
        assert_eq!(fs::read_to_string(dir.join("workspace/workspace.json")).unwrap(), state);
    }
}

#[test]
fn preview_cleanup_keeps_linked_files_and_respects_workspace_lock() {
    use serde_json::{Value, json};
    let tmp = TempDir::new().unwrap();
    let cfg = InstallPathsConfig::from_data_root(tmp.path(), None);
    let workspace = cfg.workspace_root_path();
    let lock = workspace.join("workspace.json.lock");
    let marker = create(&lock, "123-0123456789abcdef", b"CEP");
    let preview = create(&workspace.join("previews"), "demo.png", b"image");
    let temporary = create(&workspace.join("previews"), "tmp/video.webm", b"cache");
    let body = json!({"metadata": {"preset": {
        "presetImagePath": preview, "presetPreviewKind": "image", "favorite": true
    }}}).to_string();
    let file = create(&workspace, "workspace.json", body.as_bytes());
    let outcome = clear_cache(&cfg).unwrap();
    assert_eq!((outcome.removed_items, outcome.skipped_items), (0, 1));
    assert_eq!(fs::read(&preview).unwrap(), b"image");
    assert_eq!(fs::read(&temporary).unwrap(), b"cache");
    assert_eq!(fs::read_to_string(&file).unwrap(), body);
    assert!(lock.is_dir());
    assert_eq!(fs::read(&marker).unwrap(), b"CEP");
    fs::remove_file(marker).unwrap();
    fs::remove_dir(&lock).unwrap();

    let outcome = clear_cache(&cfg).unwrap();
    assert_eq!((outcome.removed_items, outcome.freed_bytes), (1, 5));
    assert!(!temporary.exists());
    assert_eq!(fs::read(&preview).unwrap(), b"image");
    let saved: Value = serde_json::from_slice(&fs::read(&file).unwrap()).unwrap();
    assert_eq!(saved, serde_json::from_str::<Value>(&body).unwrap());
    assert!(!lock.exists());
    fs::write(&file, b"{").unwrap();
    assert!(clear_cache(&cfg).unwrap_err().contains("无法解析"));
    assert_eq!(fs::read(file).unwrap(), b"{");
    assert!(!lock.exists());
}

#[test]
fn cache_clear_and_migration_keep_shared_legacy_and_persistent_preset_media() {
    use serde_json::{Value, json};
    let tmp = TempDir::new().unwrap();
    let root = tmp.path();
    let (cfg, config) = initial_paths(root);
    let old = cfg.workspace_root_path();
    let preset = create(&old.join("presets"), "demo.aelocpreset", b"preset");
    let id = node_path_id(&preset);
    let video = create(&old, &format!("previews/preset-{id}-a1b2c3d4e5f6.webm"), b"video");
    let image = create(&old, &format!("previews/preset-img-{id}-a1b2c3d4e5f6.png"), b"image");
    let cover = create(&old, "preset-media/cover.png", b"cover");
    let motion = create(&old, "preset-media/motion.webm", b"motion");
    let cached = create(&old, "previews/transcode/video.webm", b"cache");
    let thumb = create(&old, "thumbnails/thumb.jpg", b"thumb");
    let external_image = root.join("external/still.png");
    let external_video = root.join("external/clip.webm");
    let state = json!({
        "paths": [preset],
        "metadata": {
            (id.clone()): {"favorite": true, "presetVideoPath": video, "presetImagePath": image, "presetPreviewKind": "video"},
            "new": {"presetImagePath": cover, "presetVideoPath": motion, "presetPreviewKind": "image"},
            "still": {"presetVideoPath": video, "presetImagePath": external_image, "presetPreviewKind": "video"},
            "clip": {"presetVideoPath": external_video, "presetImagePath": image, "presetPreviewKind": "image"}
        }
    });
    let file = create(&old, "workspace.json", &serde_json::to_vec(&state).unwrap());
    assert_eq!(compute_storage_breakdown(&cfg).cache_bytes, 10);
    let outcome = clear_cache(&cfg).unwrap();
    assert_eq!((outcome.removed_items, outcome.freed_bytes), (2, 10));
    assert!(!cached.exists() && !thumb.exists());
    assert_eq!(fs::read(&video).unwrap(), b"video");
    assert_eq!(fs::read(&image).unwrap(), b"image");
    let cleaned: Value = serde_json::from_slice(&fs::read(file).unwrap()).unwrap();
    assert_eq!(cleaned, state);

    let new_root = root.join("new");
    migrate_data_root(&cfg, &new_root, &root.join("cep/extension"), &config, true, true, None,
        &TransferControl::new(), |_| {}).unwrap();
    let new = new_root.join("workspace");
    assert_eq!(read_install_paths(&config).unwrap().workspace_root_path(), new);
    let saved: Value = serde_json::from_slice(&fs::read(new.join("workspace.json")).unwrap()).unwrap();
    let moved = new.join("presets").join("demo.aelocpreset");
    assert_eq!(fs::read(&moved).unwrap(), b"preset");
    let video = new.join("previews").join(video.file_name().unwrap());
    let image = new.join("previews").join(image.file_name().unwrap());
    let motion = new.join("preset-media").join("motion.webm");
    let cover = new.join("preset-media").join("cover.png");
    assert_eq!(saved["metadata"], json!({
        (node_path_id(&moved)): {"favorite": true, "presetVideoPath": video, "presetImagePath": image, "presetPreviewKind": "video"},
        "new": {"presetImagePath": cover, "presetVideoPath": motion, "presetPreviewKind": "image"},
        "still": {"presetVideoPath": video, "presetImagePath": external_image, "presetPreviewKind": "video"},
        "clip": {"presetVideoPath": external_video, "presetImagePath": image, "presetPreviewKind": "image"}
    }));
    assert_eq!(clear_cache(&read_install_paths(&config).unwrap()).unwrap().removed_items, 0);
    assert_eq!(fs::read(&video).unwrap(), b"video");
    assert_eq!(fs::read(&image).unwrap(), b"image");
    assert_eq!(fs::read(&motion).unwrap(), b"motion");
    assert_eq!(fs::read(&cover).unwrap(), b"cover");
}

#[test]
fn invalid_workspace_missing_preview_and_id_conflict_never_switch_or_remove_sources() {
    use serde_json::json;
    for case in ["invalid","missing","conflict"] {
        let tmp = TempDir::new().unwrap();
        let root = tmp.path();
        let (cfg, config) = initial_paths(root);
        let old = cfg.workspace_root_path();
        let new = root.join("new");
        let preset = create(&old.join("presets"),"demo.ffx",b"preset");
        let body = match case {
            "invalid"=>"{".into(),
            "missing" => json!({"metadata": {"a": {"presetImagePath": old.join("previews/missing.png")}}}).to_string(),
            _ => json!({"metadata": {
                (node_path_id(&preset)): {"favorite": true},
                (node_path_id(&new.join("workspace").join("presets").join("demo.ffx"))): {"favorite": false}
            }}).to_string(),
        };
        let state = create(&old,"workspace.json", body.as_bytes());
        let error = migrate_data_root(&cfg, &new, &root.join("cep/extension"), &config, true, true, None,
            &TransferControl::new(), |_| {}).unwrap_err();
        assert!(error.contains("workspace.json"),"{error}");
        assert_eq!(read_install_paths(&config), Some(cfg));
        assert_eq!(fs::read_to_string(state).unwrap(), body);
        assert_eq!(fs::read(preset).unwrap(),b"preset");
    }
}

#[test]
fn full_uninstall_rejects_a_traversing_receipt_before_removing_data() {
    let tmp = TempDir::new().unwrap();
    let (cfg, config) = initial_paths(tmp.path());
    let root = cfg.data_root_path();
    let file = create(&root, "models/owned.bin", b"owned");
    let external = create(&root, "keep.bin", b"personal");
    let record = InstalledPackageRecord {
        schema_version: 1,
        id: "model".into(),
        version: "1".into(),
        target: crate::catalog::PackageTarget::ModelsRoot,
        sha256: "a".repeat(64),
        installed_bytes: 5,
        installed_at: String::new(),
        file_info: Default::default(), cep_directory: None,
        cep_manifest_sha256: None,
        files: vec!["owned.bin".into(), r"..\keep.bin".into()],
    };
    save_installed_record(&root, &record).unwrap();
    let error = crate::operations::uninstall_all(
        &tmp.path().join("cep"), &config, true, true, true, true,
    ).unwrap_err();
    assert!(error.contains("安装记录"), "{error}");
    assert_eq!(fs::read(file).unwrap(), b"owned");
    assert_eq!(fs::read(external).unwrap(), b"personal");
    assert!(root.join(".installed/model.json").is_file());
    assert_eq!(read_install_paths(&config), Some(cfg));
}

#[cfg(windows)]
#[test]
fn junctions_survive_cache_cleanup_and_full_uninstall() {
    use std::os::windows::process::CommandExt;
    let tmp = TempDir::new().unwrap();
    let (cfg, config) = initial_paths(tmp.path());
    let root = cfg.data_root_path();
    cfg.initialize_data_dirs().unwrap();
    let outside = create(tmp.path(), "outside/keep.bin", b"personal");
    let links = [
        "workspace/renders/ae-ABC123", "models/linked", "workspace/previews",
        ".downloads/linked", ".installed/linked.json", "cache/jobs",
    ];
    for link in links {
        fs::create_dir_all(root.join(link).parent().unwrap()).unwrap();
        let result = std::process::Command::new("cmd.exe")
            .current_dir(tmp.path())
            .creation_flags(0x08000000)
            .args(["/D", "/C", "mklink", "/J", &format!("old\\{}", link.replace('/', "\\")), "outside"])
            .output().unwrap();
        assert!(result.status.success(), "{result:?}");
        if link == links[0] {
            let outcome = clear_cache(&cfg).unwrap();
            assert_eq!((outcome.removed_items, outcome.skipped_items), (0, 1));
        }
    }
    // 缓存根本身是联接时整次清理必须中止，子项联接则单独计为跳过。
    assert!(clear_cache(&cfg).is_err());
    let result = crate::operations::uninstall_all(
        &tmp.path().join("cep"), &config, true, true, true, true,
    ).unwrap();
    for link in links {
        let path = root.join(link.replace('/', "\\"));
        assert!(crate::paths::is_link(&fs::symlink_metadata(&path).unwrap()));
        assert!(result.preserved_notes.iter().any(|s| s.contains(path.to_str().unwrap())));
    }
    assert_eq!(fs::read(outside).unwrap(), b"personal");
}

#[test]
fn review_r1_installer_safety_and_catalog_regressions() {
    use crate::catalog::{FeatureSelection, InstallerCatalog, PackageTarget};
    use crate::downloader::validate_download_url;
    use crate::operations::verify_installation;
    use crate::paths::{InstalledPackageRecord, save_installed_record};
    use serde_json::json;
    use std::collections::BTreeSet;

    // P1-07: HTTPS 放行、本地回环放行、公网明文 HTTP 拒绝
    assert!(validate_download_url("https://example.com/catalog.json").is_ok());
    assert!(validate_download_url("http://127.0.0.1:8080/pkg.zip").is_ok());
    assert!(validate_download_url("http://localhost:9000/pkg.zip").is_ok());
    assert!(validate_download_url("http://example.com/catalog.json").is_err());

    // P2-03 & P2-13: 增强功能组包含 pack-transitions，且保留压缩包增大数据盘空间预估
    let catalog = InstallerCatalog::builtin_default();
    let sel = FeatureSelection { asr: true, translate: true, separation: true, matte: true, mam2: true, enhance: true, enable_cuda: true };
    let req_ids = sel.requested_feature_ids(&catalog);
    assert!(req_ids.iter().any(|id| id == "pack-transitions"), "增强组应包含 pack-transitions: {req_ids:?}");
    let plan = catalog.resolve_plan(&req_ids, true, true, &BTreeSet::new()).unwrap();
    assert!(plan.ordered_packages.iter().any(|p| p.id == "pack-transitions"));
    assert!(plan.required_data_bytes(true) > plan.required_data_bytes(false));
    assert!(plan.required_data_bytes(true) >= plan.total_installed_bytes + plan.total_download_bytes - plan.cep_required_bytes);

    // P1-01 & P1-02: 活动渲染预留目录 & job_store_failed 成品必须被保留
    let tmp = TempDir::new().unwrap();
    let cfg = InstallPathsConfig::from_data_root(tmp.path(), None);
    let renders = cfg.workspace_root_path().join("renders");
    let reservations = cfg.workspace_root_path().join("render-reservations");
    let active_render = create(&renders, "ae-ACT123/input-1.avi", b"rendering");
    create(&reservations, "ae-ACT123.json", &serde_json::to_vec(&json!({
        "version": 1, "session": "s1", "directoryId": crate::render::directory_id(active_render.parent().unwrap()).unwrap(),
        "expected": ["input-1.avi"], "active": ["input-1.avi"], "released": []
    })).unwrap());
    let released_render = create(&renders, "ae-REL456/input-1.avi", b"done");
    let released_rec = released_record(&cfg, &released_render);
    let jobs = cfg.media_cache_root_path().join("jobs");
    let store_failed_id = "e".repeat(32);
    create(&jobs.join(&store_failed_id), "job.json", &serde_json::to_vec(&json!({
        "id": store_failed_id, "state": "failed", "kind": "enhance",
        "error": { "code": "job_store_failed", "message": "ENOSPC" },
        "results": [{ "artifacts": [{ "mediaType": "video" }] }]
    })).unwrap());
    let store_failed_out = create(&jobs.join(&store_failed_id), "enhanced.mp4", b"video-bytes");
    let cleared = clear_cache(&cfg).unwrap();
    assert!(active_render.is_file(), "活跃渲染预留必须保留");
    assert!(!released_render.exists() && !released_rec.exists(), "已释放渲染预留与记录应清理");
    assert!(store_failed_out.is_file(), "job_store_failed 唯一成品必须保留");
    assert_eq!(cleared.preserved_output_jobs, 1);

    // P2-14: 体检遇到旧版本组件应报 outdated_packages 而非 corrupted_files
    let cep = tmp.path().join("cep");
    create(&cep, "CSXS/manifest.xml", include_bytes!("../../../../cep/CSXS/manifest.xml"));
    create(&cfg.media_models_root_path(), "transitions/transnetv2.onnx", b"old-model");
    let core_manifest_hash = crate::downloader::sha256_file(&cep.join("CSXS/manifest.xml")).unwrap();
    save_installed_record(tmp.path(), &InstalledPackageRecord {
        schema_version: 1, id: "core-cep".into(), version: "0.9.0".into(), target: PackageTarget::CepExtension,
        sha256: "a".repeat(64), installed_bytes: 10, installed_at: "2026-01-01T00:00:00Z".into(),
        file_info: Default::default(), cep_directory: None,
        cep_manifest_sha256: Some(core_manifest_hash), files: vec!["CSXS/manifest.xml".into()],
    }).unwrap();
    save_installed_record(tmp.path(), &InstalledPackageRecord {
        schema_version: 1, id: "pack-transitions".into(), version: "0.9.0".into(), target: PackageTarget::MediaModelsRoot,
        sha256: "b".repeat(64), installed_bytes: 9, installed_at: "2026-01-01T00:00:00Z".into(),
        file_info: Default::default(), cep_directory: None,
        cep_manifest_sha256: None, files: vec!["transitions/transnetv2.onnx".into()],
    }).unwrap();
    let health = verify_installation(&cfg, &cep, &catalog);
    assert!(health.ok, "旧版本文件完整时体检不应误报损坏: {health:?}");
    assert!(health.corrupted_files.is_empty());
    assert_eq!(health.outdated_packages.len(), 2);

    // P1-03 & P2-16 & P2-17: 换盘迁移保留已交付 AE 的旧成品、迁移扫描素材元数据、刷新渲染预留身份
    let mig_tmp = TempDir::new().unwrap();
    let old_root = mig_tmp.path().join("old");
    let new_root = mig_tmp.path().join("new");
    let config = mig_tmp.path().join("install-paths.json");
    let old_cfg = InstallPathsConfig::from_data_root(&old_root, None);
    let delivered_id = "d".repeat(32);
    create(&old_cfg.media_cache_root_path().join("jobs").join(&delivered_id), "job.json", &serde_json::to_vec(&json!({
        "id": delivered_id, "state": "completed", "kind": "matte", "deliveredToAe": true,
        "results": [{ "artifacts": [{ "mediaType": "video" }] }]
    })).unwrap());
    let old_delivered = create(&old_cfg.media_cache_root_path().join("jobs").join(&delivered_id), "out.mp4", b"ae-ref");
    let old_img = create(&old_cfg.workspace_root_path(), "media/photo.png", b"pngdata");
    let old_img_id = hex::encode(<sha2::Sha256 as sha2::Digest>::digest(
        crate::paths::native_path(&old_img).to_string_lossy().to_lowercase().as_bytes()
    ));
    let new_img = new_root.join("workspace/media/photo.png");
    let new_img_id = hex::encode(<sha2::Sha256 as sha2::Digest>::digest(
        crate::paths::native_path(&new_img).to_string_lossy().to_lowercase().as_bytes()
    ));
    create(&old_cfg.workspace_root_path(), "workspace.json", &serde_json::to_vec(&json!({
        "paths": [],
        "directory": old_cfg.workspace_root_path().join("media"),
        "metadata": { old_img_id.clone(): { "favorite": true, "tags": ["人物"] } }
    })).unwrap());
    let old_render = create(&old_cfg.workspace_root_path(), "renders/ae-MIG123/input-1.avi", b"render-data");
    let old_record = released_record(&old_cfg, &old_render);
    let original: serde_json::Value = crate::paths::read_json(&old_record).unwrap();

    let mig = migrate_data_root(&old_cfg, &new_root, &mig_tmp.path().join("cep/extension"), &config, true, true, None,
        &TransferControl::new(), |_| {}).unwrap();
    assert!(!mig.removed_old, "包含 deliveredToAe 成品时不得删空旧成品以免 AE 工程离线");
    assert!(old_delivered.is_file(), "已交付给 AE 的旧成品须保留原位");
    assert!(new_root.join("cache/jobs").join(&delivered_id).join("out.mp4").is_file());
    let migrated_ws: serde_json::Value = serde_json::from_str(
        &fs::read_to_string(new_root.join("workspace/workspace.json")).unwrap()
    ).unwrap();
    assert_eq!(migrated_ws["metadata"][&new_img_id]["favorite"], true, "扫描素材收藏应随换盘迁移");
    let migrated_res: serde_json::Value = serde_json::from_str(
        &fs::read_to_string(new_root.join("workspace/render-reservations/ae-MIG123.json")).unwrap()
    ).unwrap();
    assert_ne!(migrated_res["directoryId"], original["directoryId"], "换盘后应刷新渲染预留目录身份");
    assert_ne!(migrated_res["released"][0]["version"], original["released"][0]["version"], "换盘后应刷新已释放文件版本");
    let new_render = new_root.join("workspace/renders/ae-MIG123/input-1.avi");
    assert_eq!(migrated_res["directoryId"], crate::render::directory_id(new_render.parent().unwrap()).unwrap());
    assert_eq!(migrated_res["released"][0]["version"], crate::render::file_version(&new_render).unwrap());
}

#[test]
fn round2_review_regressions_protect_urls_deliverables_unmanaged_files_and_preset_paths() {
    use crate::catalog::{InstallerCatalog, PackageTarget};
    use crate::downloader::validate_download_url;
    use serde_json::json;

    // P1-07: URL 解析严格防主机名前缀绕过，仅放行精确 localhost 与回环 IP
    assert!(validate_download_url("https://cdn.example.com/pkg.zip").is_ok());
    assert!(validate_download_url("http://localhost:8080/pkg.zip").is_ok());
    assert!(validate_download_url("http://127.0.0.1:9000/pkg.zip").is_ok());
    assert!(validate_download_url("http://[::1]:8080/pkg.zip").is_ok());
    for bad in [
        "http://localhost.evil.com/pkg.zip",
        "http://127.0.0.1.evil.com/pkg.zip",
        "http://localhost@evil.com/pkg.zip",
        "http://example.com/pkg.zip",
        "file:///C:/pkg.zip",
    ] {
        assert!(validate_download_url(bad).is_err(), "应拒绝非法地址: {bad}");
    }

    // P1-02 & P2-16: 未标记 deliveredToAe 的最终成品也受换盘保护；预设 samplePath/backgroundPath 同步重映射
    let mig_tmp = TempDir::new().unwrap();
    let old_root = mig_tmp.path().join("old");
    let new_root = mig_tmp.path().join("new");
    let config = mig_tmp.path().join("install-paths.json");
    let old_cfg = InstallPathsConfig::from_data_root(&old_root, None);
    let undelivered_id = "f".repeat(32);
    create(&old_cfg.media_cache_root_path().join("jobs").join(&undelivered_id), "job.json", &serde_json::to_vec(&json!({
        "id": undelivered_id, "state": "completed", "kind": "enhance",
        "results": [{ "artifacts": [{ "mediaType": "video" }] }]
    })).unwrap());
    let old_deliverable = create(&old_cfg.media_cache_root_path().join("jobs").join(&undelivered_id), "enhanced.mp4", b"final-mp4");
    let old_sample = create(&old_cfg.workspace_root_path(), "media/sample.png", b"sample");
    let old_bg = create(&old_cfg.workspace_root_path(), "media/bg.png", b"bg");
    let old_preset = create(&old_cfg.workspace_root_path(), "presets/glow.aelocpreset", b"{}");
    let old_preset_id = hex::encode(<sha2::Sha256 as sha2::Digest>::digest(
        crate::paths::native_path(&old_preset).to_string_lossy().to_lowercase().as_bytes()
    ));
    let new_preset = new_root.join("workspace/presets/glow.aelocpreset");
    let new_preset_id = hex::encode(<sha2::Sha256 as sha2::Digest>::digest(
        crate::paths::native_path(&new_preset).to_string_lossy().to_lowercase().as_bytes()
    ));
    create(&old_cfg.workspace_root_path(), "workspace.json", &serde_json::to_vec(&json!({
        "paths": [],
        "metadata": {
            old_preset_id: {
                "samplePath": old_sample,
                "backgroundPath": old_bg
            }
        }
    })).unwrap());
    let mig = migrate_data_root(&old_cfg, &new_root, &mig_tmp.path().join("cep/extension"), &config, true, true, None,
        &TransferControl::new(), |_| {}).unwrap();
    assert!(!mig.removed_old, "含未交付最终成品时不得删除旧缓存目录");
    assert!(old_deliverable.is_file(), "未标记 deliveredToAe 的最终成品须保留原位");
    let migrated_ws: serde_json::Value = serde_json::from_str(
        &fs::read_to_string(new_root.join("workspace/workspace.json")).unwrap()
    ).unwrap();
    let expected_sample = crate::paths::native_path(&new_root.join("workspace/media/sample.png"));
    let expected_bg = crate::paths::native_path(&new_root.join("workspace/media/bg.png"));
    assert_eq!(migrated_ws["metadata"][&new_preset_id]["samplePath"].as_str(), Some(expected_sample.to_string_lossy().as_ref()));
    assert_eq!(migrated_ws["metadata"][&new_preset_id]["backgroundPath"].as_str(), Some(expected_bg.to_string_lossy().as_ref()));

    // P1-04: Merge 发布前拒绝覆盖未受管的同名用户文件
    let inst_tmp = TempDir::new().unwrap();
    let root = inst_tmp.path();
    let offline = root.join("offline");
    let zip_path = offline.join("pack-asr.zip");
    fs::create_dir_all(&offline).unwrap();
    {
        let file = fs::File::create(&zip_path).unwrap();
        let mut zip = zip::ZipWriter::new(file);
        let opts = zip::write::SimpleFileOptions::default();
        zip.start_file("asr/model.bin", opts).unwrap();
        std::io::Write::write_all(&mut zip, b"installer-payload").unwrap();
        zip.finish().unwrap();
    }
    let zip_hash = sha256_file(&zip_path).unwrap();
    let zip_size = fs::metadata(&zip_path).unwrap().len();
    let data_root = root.join("data");
    let user_file = create(&data_root, "media-models/asr/model.bin", b"user-custom-weights");
    let mut catalog = InstallerCatalog::builtin_default();
    let asr = catalog.packages.iter_mut().find(|p| p.id == "pack-asr").unwrap();
    asr.filename = "pack-asr.zip".into();
    asr.sha256 = zip_hash;
    asr.archive_bytes = zip_size;
    asr.installed_bytes = 17;
    asr.requires.clear();
    asr.optional_cuda_requires.clear();
    asr.verify_files.clear();
    asr.target = PackageTarget::MediaModelsRoot;
    let req = InstallRequest {
        catalog,
        selected_package_ids: vec!["pack-asr".into()],
        enable_cuda: false,
        include_required: false,
        data_root,
        cep_dir: root.join("cep/extension"),
        config_file: root.join("prefs/install-paths.json"),
        offline_sources: vec![offline],
        keep_archives: false,
        skip_vc_redist: true,
        skip_registry: true,
        skip_ae_running_check: true,
    };
    let err = execute_install(&req, &TransferControl::new(), |_| {}).unwrap_err();
    assert!(err.contains("未由安装器管理"), "未受管文件冲突应中止安装: {err}");
    assert_eq!(fs::read(&user_file).unwrap(), b"user-custom-weights");
}

#[test]
fn migration_preserves_job_text_identical_to_managed_paths() {
    use serde_json::{Value, json};

    let tmp = TempDir::new().unwrap();
    let root = tmp.path();
    let (cfg, config) = initial_paths(root);
    let id = "ac".repeat(16);
    let job = cfg.media_cache_root_path().join("jobs").join(&id);
    let source = create(&cfg.workspace_root_path(), "clip.mov", b"input");
    let artifact = create(&job, "out.srt", b"output");
    let preview = create(&job, "preview.png", b"preview");
    let mut expected = json!({
        "id": id, "kind": "subtitleTranslation", "state": "completed",
        "selection": {
            "composition": {"name": source},
            "layers": [{"name": source, "sourcePath": source}]
        },
        "options": {"labelPrefix": source},
        "inputs": [{"path": source}],
        "results": [{
            "captions": [{"text": source}],
            "versions": [{"language": source, "captions": [{"text": source}]}],
            "issue": {"message": source, "reason": source, "code": source},
            "artifacts": [{"path": artifact, "name": source, "role": source}],
            "previewPath": preview, "originalPreviewPath": source,
            "thumbnails": [{"path": preview}],
            "recognitionModel": {"provider": source, "version": source, "backend": source}
        }],
        "error": {"message": source},
        "history": [[source, {"files": [artifact], "description": source}]]
    });
    create(&job, "job.json", &serde_json::to_vec(&expected).unwrap());

    let new = root.join("NewData");
    migrate_data_root(&cfg, &new, &root.join("cep/extension"), &config, true, true, None,
        &TransferControl::new(), |_| {}).unwrap();
    let moved = new.join("cache").join("jobs").join(&id);
    let saved: Value = serde_json::from_slice(&fs::read(moved.join("job.json")).unwrap()).unwrap();
    let new_source = new.join("workspace").join("clip.mov");
    expected["selection"]["layers"][0]["sourcePath"] = json!(new_source);
    expected["inputs"][0]["path"] = json!(new_source);
    expected["results"][0]["artifacts"][0]["path"] = json!(moved.join("out.srt"));
    expected["results"][0]["previewPath"] = json!(moved.join("preview.png"));
    expected["results"][0]["originalPreviewPath"] = json!(new_source);
    expected["results"][0]["thumbnails"][0]["path"] = json!(moved.join("preview.png"));
    expected["history"][0][0] = json!(new_source);
    expected["history"][0][1]["files"][0] = json!(moved.join("out.srt"));
    assert_eq!(saved, expected);
}
