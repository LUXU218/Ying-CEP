use super::*;
use crate::paths::{read_json, write_json_atomically};
use serde_json::{Value, json};

fn released_render(cfg: &InstallPathsConfig, id: &str) -> (PathBuf, PathBuf) {
    let input = create(&cfg.workspace_root_path(), &format!("renders/ae-{id}/input-1.avi"), b"render");
    let record = released_record(cfg, &input);
    (input, record)
}

#[test]
fn modified_render_and_recreated_directory_cannot_be_reclaimed() {
    let tmp = TempDir::new().unwrap();
    let cfg = InstallPathsConfig::from_data_root(tmp.path(), None);
    let (edited, edited_rec) = released_render(&cfg, "EDIT01");
    fs::write(&edited, b"replaced").unwrap();
    let (rebuilt, rebuilt_rec) = released_render(&cfg, "NEW001");
    let dir = rebuilt.parent().unwrap();
    let mut record: Value = read_json(&rebuilt_rec).unwrap();
    fs::remove_file(&rebuilt).unwrap();
    fs::remove_dir(dir).unwrap();
    create(dir, "input-1.avi", b"new");
    assert_ne!(record["directoryId"], crate::render::directory_id(dir).unwrap());
    // 文件指纹即使匹配，旧目录身份也必须单独阻止删除。
    record["released"][0]["version"] = json!(crate::render::file_version(&rebuilt).unwrap());
    write_json_atomically(&rebuilt_rec, &record).unwrap();
    let out = clear_cache(&cfg).unwrap();
    assert_eq!((out.skipped_items, out.removed_items, out.freed_bytes), (2, 0, 0));
    assert_eq!(fs::read(edited).unwrap(), b"replaced");
    assert_eq!(fs::read(rebuilt).unwrap(), b"new");
    assert!(edited_rec.is_file() && rebuilt_rec.is_file());
}

#[test]
fn extra_files_and_subdirectories_preserve_the_entire_render() {
    let tmp = TempDir::new().unwrap();
    let cfg = InstallPathsConfig::from_data_root(tmp.path(), None);
    let (a, ra) = released_render(&cfg, "EXTRA1");
    let note = create(a.parent().unwrap(), "notes.txt", b"mine");
    let (b, rb) = released_render(&cfg, "EXTRA2");
    let nested = create(b.parent().unwrap(), "user/source.mov", b"source");
    let (c, rc) = released_render(&cfg, "EXTRA3");
    let extra = create(c.parent().unwrap(), "input-2.avi", b"other");
    let out = clear_cache(&cfg).unwrap();
    assert_eq!((out.skipped_items, out.removed_items, out.freed_bytes), (3, 0, 0));
    assert_eq!(fs::read(note).unwrap(), b"mine");
    assert_eq!(fs::read(nested).unwrap(), b"source");
    assert_eq!(fs::read(extra).unwrap(), b"other");
    for path in [a, ra, b, rb, c, rc] { assert!(path.is_file(), "{}", path.display()); }
}

#[test]
fn incomplete_corrupt_or_missing_reservations_and_wrong_slots_are_retained() {
    let tmp = TempDir::new().unwrap();
    let cfg = InstallPathsConfig::from_data_root(tmp.path(), None);
    let (a, ra) = released_render(&cfg, "INPUT1");
    let mut rec: Value = read_json(&ra).unwrap();
    rec["expected"] = json!(["input-1.avi", "input-2.avi"]);
    write_json_atomically(&ra, &rec).unwrap();
    let (b, rb) = released_render(&cfg, "INPUT2");
    fs::write(&rb, b"{").unwrap();
    let (c, rc) = released_render(&cfg, "INPUT3");
    fs::remove_file(rc).unwrap();
    let (d, rd) = released_render(&cfg, "INPUT4");
    let mut rec: Value = read_json(&rd).unwrap();
    rec["expected"] = json!(["input-1.wav"]);
    write_json_atomically(&rd, &rec).unwrap();
    let out = clear_cache(&cfg).unwrap();
    assert_eq!((out.skipped_items, out.removed_items), (4, 0));
    for path in [a, ra, b, rb, c, d, rd] { assert!(path.is_file(), "{}", path.display()); }
}

#[test]
fn deleting_one_job_keeps_a_released_input_still_used_by_another() {
    let tmp = TempDir::new().unwrap();
    let cfg = InstallPathsConfig::from_data_root(tmp.path(), None);
    let (input, record) = released_render(&cfg, "SHARED");
    let (unused, unused_record) = released_render(&cfg, "UNUSED");
    for (id, state) in [('a', "completed"), ('b', "running")] {
        let job = json!({"state": state, "inputs": [{"path": input}]});
        create(&cfg.media_cache_root_path().join("jobs").join(id.to_string().repeat(32)), "job.json", job.to_string().as_bytes());
    }
    let out = clear_cache(&cfg).unwrap();
    assert_eq!((out.skipped_active_jobs, out.skipped_items, out.removed_items), (1, 1, 2));
    assert!(input.is_file() && record.is_file());
    assert!(!unused.exists() && !unused_record.exists());
}

#[test]
fn workspace_media_and_skipped_jobs_keep_their_inputs() {
    for malformed in [false, true] {
        let tmp = TempDir::new().unwrap();
        let cfg = InstallPathsConfig::from_data_root(tmp.path(), None);
        let ws = cfg.workspace_root_path();
        let (input, rec) = released_render(&cfg, "HIDDEN");
        let sample = create(&ws, "previews/sample/video.webm", b"sample");
        let background = create(&ws, "thumbnails/bg.png", b"bg");
        let unbound = create(&ws, "thumbnails/unused.png", b"unused");
        let job_dir = cfg.media_cache_root_path().join("jobs").join("c".repeat(32));
        let job = json!({"state":"completed","inputs":[{"path": input}]});
        let body = if malformed { "{".to_owned() } else { job.to_string() };
        let record = create(&job_dir, "job.json", body.as_bytes());
        let paths = if malformed { vec![] } else { vec![create(&job_dir, "preview.png", b"linked")] };
        write_json_atomically(&ws.join("workspace.json"), &json!({
            "paths": paths, "metadata": {"demo": {"samplePath": sample, "backgroundPath": background}}
        })).unwrap();
        let out = clear_cache(&cfg).unwrap();
        assert_eq!((out.removed_items, out.skipped_items), (1, 2));
        assert!(!unbound.exists());
        for p in [input, rec, record, sample, background] { assert!(p.is_file(), "{}", p.display()); }
    }
}

#[test]
fn migration_keeps_layered_outputs_and_does_not_adopt_edited_renders() {
    let tmp = TempDir::new().unwrap();
    let (cfg, config) = initial_paths(tmp.path());
    let psd = create(&cfg.workspace_root_path(), "layers/ying-123abc/layers.psd", b"psd");
    let layer = create(&cfg.workspace_root_path(), "layers/other/export/layer.png", b"png");
    let ordinary = create(&cfg.models_root_path(), "old.model", b"model");
    let (input, _) = released_render(&cfg, "CHANGE");
    fs::write(input, b"user-edit").unwrap();
    let new = tmp.path().join("new");
    let migrated = migrate_data_root(&cfg, &new, &tmp.path().join("extensions/cep"), &config, true, true, None,
        &TransferControl::new(), |_| {}).unwrap();
    assert!(!migrated.removed_old);
    assert_eq!(fs::read(psd).unwrap(), b"psd");
    assert_eq!(fs::read(layer).unwrap(), b"png");
    assert_eq!(fs::read(new.join("workspace/layers/ying-123abc/layers.psd")).unwrap(), b"psd");
    assert!(!ordinary.exists());
    let cleared = clear_cache(&read_install_paths(&config).unwrap()).unwrap();
    assert_eq!(cleared.skipped_items, 1);
    assert_eq!(fs::read(new.join("workspace/renders/ae-CHANGE/input-1.avi")).unwrap(), b"user-edit");
}

#[test]
fn disappearance_of_jobs_during_verification_stops_old_disk_cleanup() {
    let tmp = TempDir::new().unwrap();
    let (cfg, config) = initial_paths(tmp.path());
    let source = create(&cfg.models_root_path(), "keep.bin", b"unchanged");
    let jobs = cfg.media_cache_root_path().join("jobs");
    fs::create_dir_all(&jobs).unwrap();
    let error = migrate_data_root(&cfg, &tmp.path().join("new"), &tmp.path().join("extensions/cep"),
        &config, true, true, None, &TransferControl::new(), |progress| {
            if progress.stage_title.contains("核对") { fs::remove_dir(&jobs).unwrap(); }
        }).unwrap_err();
    assert!(error.contains("枚举旧任务") && error.contains("jobs"), "{error}");
    assert_eq!(read_install_paths(&config), Some(cfg));
    assert_eq!(fs::read(source).unwrap(), b"unchanged");
}

fn offline_request(root: &Path) -> InstallRequest {
    let offline = root.join("offline");
    fs::create_dir_all(&offline).unwrap();
    let mut catalog = InstallerCatalog::builtin_default();
    catalog.mirrors.clear();
    InstallRequest {
        catalog, data_root: root.join("data"), cep_dir: root.join("extensions/cep"),
        config_file: root.join("prefs/install-paths.json"), offline_sources: vec![offline],
        selected_package_ids: Vec::new(), enable_cuda: false, include_required: false,
        keep_archives: false, skip_vc_redist: true, skip_registry: true, skip_ae_running_check: true,
    }
}

fn package(req: &mut InstallRequest, id: &str, files: &[(&str, &[u8])]) {
    let spec = req.catalog.packages.iter_mut().find(|p| p.id == id).unwrap();
    spec.requires.clear();
    spec.optional_cuda_requires.clear();
    spec.verify_files.clear();
    spec.urls.clear();
    if id != "core-cep" { spec.target = crate::catalog::PackageTarget::MediaModelsRoot; }
    spec.file_count = files.len() as u64;
    let archive = req.offline_sources[0].join(&spec.filename);
    (spec.archive_bytes, spec.installed_bytes, spec.sha256) = crate::tests::make_zip(&archive, files);
    if !req.selected_package_ids.contains(&spec.id) { req.selected_package_ids.push(spec.id.clone()); }
}

#[test]
fn one_config_directory_serializes_all_installer_transactions_and_unlocks_on_drop() {
    use crate::paths::lock_installer;
    let tmp = TempDir::new().unwrap();
    let mut req = offline_request(tmp.path());
    package(&mut req, "pack-asr", &[("model.bin", b"weights")]);
    let cfg = InstallPathsConfig::from_data_root(&req.data_root, None);
    let control = TransferControl::new();
    let guard = lock_installer(&req.config_file).unwrap();
    let conflict = |error: String| assert!(error.contains("另一安装器实例"), "{error}");
    conflict(lock_installer(&req.config_file.with_file_name("another.json")).unwrap_err());
    conflict(execute_install(&req, &control, |_| panic!("不应开始安装")).unwrap_err());
    conflict(uninstall_package(&req.data_root, &req.cep_dir, &req.config_file, "pack-asr", &req.catalog, false).unwrap_err());
    conflict(crate::operations::uninstall_all(&req.cep_dir, &req.config_file, true, true, true, true).unwrap_err());
    conflict(migrate_data_root(&cfg, &tmp.path().join("new"), &req.cep_dir, &req.config_file,
        true, true, None, &control, |_| panic!("不应开始迁移")).unwrap_err());
    assert!(!req.data_root.exists());
    drop(guard);
    execute_install(&req, &control, |_| {}).unwrap();
    let guard = lock_installer(&req.config_file).unwrap();
    fs::remove_file(cfg.media_models_root_path().join("model.bin")).unwrap();
    conflict(execute_install(&req, &control, |_| panic!("不应开始修复")).unwrap_err());
    drop(guard);
    execute_install(&req, &control, |_| {}).unwrap();
    assert_eq!(fs::read(cfg.media_models_root_path().join("model.bin")).unwrap(), b"weights");
}

#[test]
fn immediate_rollback_rejects_replacement_files_and_additions_to_a_published_tree() {
    use crate::package::{PublishMode, Snapshot, publish_files};
    for merge in [true, false] {
        let tmp = TempDir::new().unwrap();
        let stage = tmp.path().join("stage");
        let target = tmp.path().join("target");
        let file = create(&target, "index", b"old");
        create(&stage, "index", b"new");
        let names = vec!["index".into()];
        let managed = names.iter().cloned().collect();
        let mode = if merge { PublishMode::Merge(&names, &managed) } else { PublishMode::ReplaceExtension };
        let err = publish_files(&stage, &target, mode, Snapshot::read(&stage).unwrap(), |_| {
            if merge {
                fs::remove_file(&file).unwrap();
                fs::write(&file, b"alt").unwrap();
            } else {
                create(&target, "notes.txt", b"mine");
            }
            Err("登记失败".into())
        }).unwrap_err();
        assert!(err.contains("拒绝覆盖") && err.contains("旧文件保留在"), "{err}");
        let backup = fs::read_dir(tmp.path()).unwrap().map(|e| e.unwrap().path())
            .find(|p| p.file_name().unwrap().to_string_lossy().starts_with(".rollback-")).unwrap();
        if merge {
            assert_eq!(fs::read(&file).unwrap(), b"alt");
            assert_eq!(fs::read(backup.join("0")).unwrap(), b"old");
        } else {
            assert_eq!(fs::read(target.join("notes.txt")).unwrap(), b"mine");
            assert_eq!(fs::read(backup.join("0/index")).unwrap(), b"old");
        }
    }
}

#[test]
fn failed_batch_never_overwrites_changed_content_or_another_install_receipt() {
    for replace_receipt in [false, true] {
        let tmp = TempDir::new().unwrap();
        let mut req = offline_request(tmp.path());
        let control = TransferControl::new();
        package(&mut req, "pack-asr", &[("asr/model", b"old")]);
        execute_install(&req, &control, |_| {}).unwrap();
        package(&mut req, "pack-asr", &[("asr/model", b"new")]);
        package(&mut req, "runtime-media-locks", &[("lock", b"{}")]);
        let model = req.data_root.join("media-models/asr/model");
        let receipt = req.data_root.join(".installed/pack-asr.json");
        let err = execute_install(&req, &control, |p| {
            if p.stage_title.starts_with("(2/2)") {
                assert_eq!(fs::read(&model).unwrap(), b"new");
                if replace_receipt {
                    let mut rec: InstalledPackageRecord = read_json(&receipt).unwrap();
                    rec.version = "external".into();
                    write_json_atomically(&receipt, &rec).unwrap();
                } else {
                    fs::write(&model, b"alt").unwrap();
                }
                control.cancel();
            }
        }).unwrap_err();
        assert!(err.contains("整批回滚部分失败") && err.contains("旧文件保留在"), "{err}");
        if replace_receipt {
            assert!(err.contains("安装记录已变化"));
            assert_eq!(read_json::<InstalledPackageRecord>(&receipt).unwrap().version, "external");
            assert_eq!(fs::read(model).unwrap(), b"new");
        } else {
            assert!(err.contains("拒绝覆盖"));
            assert_eq!(fs::read(model).unwrap(), b"alt");
        }
    }
}

#[test]
fn upgrade_removes_only_obsolete_unshared_and_unchanged_managed_files() {
    let tmp = TempDir::new().unwrap();
    let mut req = offline_request(tmp.path());
    let target = req.data_root.join("media-models");
    let external = create(&target, "external.bin", b"original");
    package(&mut req, "pack-asr", &[
        ("old/sub/obsolete.bin", b"obsolete"), ("shared.bin", b"shared"), ("modified.bin", b"model"),
        ("external.bin", b"original"), ("current.bin", b"one"),
    ]);
    package(&mut req, "runtime-media-locks", &[("shared.bin", b"shared")]);
    let control = TransferControl::new();
    execute_install(&req, &control, |_| {}).unwrap();
    fs::write(target.join("modified.bin"), b"edited").unwrap();
    req.selected_package_ids = vec!["pack-asr".into()];
    package(&mut req, "pack-asr", &[("current.bin", b"two")]);
    let out = execute_install(&req, &control, |_| {}).unwrap();
    assert_eq!(out.installed_ids, req.selected_package_ids);
    assert!(!target.join("old").exists());
    assert_eq!(fs::read(target.join("shared.bin")).unwrap(), b"shared");
    assert_eq!(fs::read(target.join("current.bin")).unwrap(), b"two");
    assert_eq!(fs::read(target.join("modified.bin")).unwrap(), b"edited");
    assert_eq!(fs::read(external).unwrap(), b"original");
    let notes = out.preserved_notes.join("\n");
    assert!(notes.contains("modified.bin") && notes.contains("external.bin"), "{notes}");
}

#[test]
fn preexisting_and_edited_files_survive_single_and_full_uninstallation() {
    for full in [false, true] {
        let tmp = TempDir::new().unwrap();
        let mut req = offline_request(tmp.path());
        let target = req.data_root.join("media-models");
        let user = create(&target, "user/model.bin", b"shared");
        let before = crate::render::file_version(&user).unwrap();
        package(&mut req, "pack-asr", &[
            ("user/model.bin", b"shared"), ("edited.bin", b"model"), ("owned.bin", b"delete"),
        ]);
        let control = TransferControl::new();
        execute_install(&req, &control, |_| {}).unwrap();
        req.catalog.version.push_str("-upgrade");
        execute_install(&req, &control, |_| {}).unwrap();
        let rec = crate::paths::read_installed_records(&req.data_root).unwrap().remove(0);
        assert!(rec.file_info["user/model.bin"].preexisting);
        assert_eq!(rec.file_info["user/model.bin"].sha256, sha256_file(&user).unwrap());
        assert_eq!(before, crate::render::file_version(&user).unwrap());
        assert!(!rec.file_info["edited.bin"].preexisting);
        let edited = target.join("edited.bin");
        fs::write(&edited, b"other").unwrap();
        let notes = if full {
            crate::operations::uninstall_all(&req.cep_dir, &req.config_file, true, false, true, true).unwrap().preserved_notes
        } else {
            let out = uninstall_package(&req.data_root, &req.cep_dir, &req.config_file, "pack-asr", &req.catalog, false).unwrap();
            assert_eq!((out.removed_files, out.freed_bytes), (1, 6));
            out.preserved_notes
        }.join("\n");
        assert!(notes.contains("model.bin") && notes.contains("edited.bin"), "{notes}");
        assert_eq!(fs::read(user).unwrap(), b"shared");
        assert_eq!(fs::read(edited).unwrap(), b"other");
        assert!(!target.join("owned.bin").exists());
    }
}

#[test]
fn batch_peak_includes_all_archives_and_charges_the_core_download_to_the_data_disk() {
    use crate::catalog::PackageTarget;
    use crate::validator::{VolumeSnapshot, validate_target_path};
    const GIB: u64 = 1024 * 1024 * 1024;
    let mut catalog = InstallerCatalog::builtin_default();
    let ids = ["pack-asr", "runtime-media-locks", "pack-enhance-basic", "pack-matte-basic"].map(str::to_owned);
    for pkg in &mut catalog.packages {
        pkg.requires.clear();
        pkg.optional_cuda_requires.clear();
        pkg.installed_bytes = GIB;
        pkg.archive_bytes = GIB;
    }
    let plan = catalog.resolve_plan(&ids, false, false, &Default::default()).unwrap();
    assert_eq!(plan.to_install.len(), 4);
    assert_eq!(plan.total_download_bytes, 4 * GIB);
    assert!(plan.required_data_bytes(false) >= 8 * GIB);
    assert!(plan.required_data_bytes(true) >= plan.required_data_bytes(false));

    let core = catalog.packages.iter_mut().find(|p| p.target == PackageTarget::CepExtension).unwrap();
    core.archive_bytes = 3 * GIB;
    let core_only = catalog.resolve_plan(&["core-cep".into()], false, false, &Default::default()).unwrap();
    let data = core_only.required_data_bytes(false);
    let cep = core_only.cep_required_bytes;
    assert!(data >= 3 * GIB);
    assert!(cep >= GIB && cep < 2 * GIB);
    let volume = |free_bytes| Some(VolumeSnapshot { file_system: "NTFS".into(), free_bytes });
    let check = |drive: &str, left, right| validate_target_path(
        drive, Path::new(r"C:\extensions\cep"), data, cep, volume(left), volume(right), true,
    );
    assert!(check(r"D:\models", data, cep).ok);
    assert!(check(r"D:\models", data - 1, cep).issues.iter().any(|i| i.code == "insufficient_space"));
    assert!(check(r"D:\models", data, cep - 1).issues.iter().any(|i| i.code == "insufficient_cep_space"));
    assert!(!check(r"C:\models", data + cep - 1, data + cep).ok);
    assert!(check(r"C:\models", data + cep, data + cep).ok);
}

const MANIFEST: &[u8] = br#"<ExtensionManifest ExtensionBundleId="com.aelocalizer.cep"/>"#;

#[test]
fn unrecorded_uninstall_preserves_the_direct_install_outside_extensions() {
    let tmp = TempDir::new().unwrap();
    let req = offline_request(tmp.path());
    create(&req.cep_dir, "CSXS/manifest.xml", MANIFEST);
    create(&req.cep_dir, "runtime/models/local.gguf", b"personal model");
    let result = crate::operations::uninstall_all(&req.cep_dir, &req.config_file, false, false, true, true).unwrap();
    assert!(result.removed_cep_extension && !result.removed_models && !result.removed_user_data);
    assert_eq!(fs::read_dir(tmp.path().join("extensions")).unwrap().count(), 0);
    let saved = fs::read_dir(tmp.path()).unwrap().map(|e| e.unwrap().path())
        .find(|dir| dir.file_name().unwrap().to_string_lossy().starts_with("AeLocalizer-CEP-backup-"))
        .unwrap().join(crate::paths::PRODUCT_DIR);
    assert!(result.preserved_notes.join("\n").contains(saved.to_str().unwrap()));
    assert_eq!(fs::read(saved.join("CSXS/manifest.xml")).unwrap(), MANIFEST);
    assert_eq!(fs::read(saved.join("runtime/models/local.gguf")).unwrap(), b"personal model");
}

#[test]
fn upgrade_only_replaces_managed_core_files_and_retires_old_assets() {
    let tmp = TempDir::new().unwrap();
    let mut req = offline_request(tmp.path());
    package(&mut req, "core-cep", &[("CSXS/manifest.xml", MANIFEST), ("assets/old.js", b"old")]);
    execute_install(&req, &TransferControl::new(), |_| {}).unwrap();
    let model = create(&req.cep_dir, "runtime/media/asr/model.bin", b"kept");
    let note = create(&req.cep_dir, "personal.txt", b"mine");
    package(&mut req, "core-cep", &[("CSXS/manifest.xml", MANIFEST), ("assets/new.js", b"new")]);
    let result = execute_install(&req, &TransferControl::new(), |_| {}).unwrap();
    assert_eq!(result.installed_ids, ["core-cep"]);
    assert_eq!(fs::read(req.cep_dir.join("assets/new.js")).unwrap(), b"new");
    assert!(!req.cep_dir.join("assets/old.js").exists());
    assert_eq!(fs::read(model).unwrap(), b"kept");
    assert_eq!(fs::read(note).unwrap(), b"mine");
}

#[test]
fn staged_manifest_requires_valid_xml_and_explicit_bundle_even_with_matching_digest() {
    use crate::catalog::VerifyFileSpec;
    let tmp = TempDir::new().unwrap();
    let mut req = offline_request(tmp.path());
    for body in [
        b"<ExtensionManifest/>".as_slice(), b"not XML",
        br#"<ExtensionManifest ExtensionBundleId="com.aelocalizer.cep">"#,
        br#"<ExtensionManifest ExtensionBundleId="other"/>"#,
    ] {
        for with_hash in [true, false] {
            package(&mut req, "core-cep", &[("CSXS/manifest.xml", body)]);
            let sha256 = with_hash.then(|| sha256_file(&create(tmp.path(), "expected.xml", body)).unwrap());
            let spec = req.catalog.packages.iter_mut().find(|p| p.id == "core-cep").unwrap();
            spec.verify_files.push(VerifyFileSpec { path: "CSXS/manifest.xml".into(), sha256 });
            let err = execute_install(&req, &TransferControl::new(), |_| {}).unwrap_err();
            assert!(err.contains("扩展"), "{err}");
            assert!(!req.cep_dir.exists() && !req.config_file.exists());
            assert!(crate::paths::read_installed_records(&req.data_root).unwrap().is_empty());
        }
    }
}

#[test]
fn managed_missing_or_damaged_manifest_can_be_repaired_but_foreign_bundles_cannot() {
    let tmp = TempDir::new().unwrap();
    let mut req = offline_request(tmp.path());
    package(&mut req, "core-cep", &[("CSXS/manifest.xml", MANIFEST), ("index.html", b"ui")]);
    let control = TransferControl::new();
    let install = || execute_install(&req, &control, |_| {});
    let current = || up_to_date_package_ids(&req.data_root, &req.cep_dir, &req.catalog);
    let path = req.cep_dir.join("CSXS/manifest.xml");
    install().unwrap();
    assert!(current().unwrap().contains("core-cep"));
    let note = create(&req.cep_dir, "notes.txt", b"personal");
    for damaged in [None, Some(b"invalid".as_slice()), Some(b"<ExtensionManifest/>")] {
        if let Some(body) = damaged { fs::write(&path, body).unwrap(); } else { fs::remove_file(&path).unwrap(); }
        assert!(!current().unwrap().contains("core-cep"));
        assert_eq!(install().unwrap().installed_ids, ["core-cep"]);
        assert_eq!(fs::read(&path).unwrap(), MANIFEST);
        assert_eq!(fs::read(&note).unwrap(), b"personal");
        assert!(current().unwrap().contains("core-cep"));
    }
    let other = tmp.path().join("other/cep");
    create(&other, "CSXS/manifest.xml", b"invalid");
    assert!(up_to_date_package_ids(&req.data_root, &other, &req.catalog).is_err());
    for foreign in [r#"<ExtensionManifest ExtensionBundleId="other"/>"#, "<ExtensionManifest ExtensionBundleId = 'other'>"] {
        fs::write(&path, foreign).unwrap();
        assert!(current().is_err());
        assert!(install().unwrap_err().contains("其他 CEP 扩展"));
        assert_eq!(fs::read_to_string(&path).unwrap(), foreign);
    }
}

#[test]
fn a_failed_later_package_rolls_back_its_new_directories_before_the_first_tree() {
    let tmp = TempDir::new().unwrap();
    let mut req = offline_request(tmp.path());
    package(&mut req, "pack-asr", &[("first/model", b"model")]);
    package(&mut req, "runtime-media-locks", &[("second/nested/lock", b"{}")]);
    package(&mut req, "pack-matte-basic", &[("cancel", b"cancel")]);
    let control = TransferControl::new();
    let target = req.data_root.join("media-models");
    let err = execute_install(&req, &control, |p| {
        if p.stage_title.starts_with("(3/3)") {
            assert!(target.join("first/model").is_file() && target.join("second/nested/lock").is_file());
            control.cancel();
        }
    }).unwrap_err();
    assert!(err.contains("取消") && !err.contains("回滚部分失败"), "{err}");
    assert!(!target.exists());
    assert!(!req.config_file.exists());
    assert!(crate::paths::read_installed_records(&req.data_root).unwrap().is_empty());
}

#[test]
fn personal_data_removal_does_not_bypass_reservation_checks() {
    let tmp = TempDir::new().unwrap();
    let (cfg, config) = initial_paths(tmp.path());
    let (input, record) = released_render(&cfg, "EDIT02");
    fs::write(&input, b"edited render").unwrap();
    let out = crate::operations::uninstall_all(&tmp.path().join("extensions/cep"), &config, true, true, true, true).unwrap();
    assert!(out.preserved_notes.iter().any(|note| note.contains("渲染输入")));
    assert_eq!(fs::read(input).unwrap(), b"edited render");
    assert!(record.is_file());
}

#[test]
fn older_receipts_without_per_file_proof_cannot_delete_model_contents() {
    let tmp = TempDir::new().unwrap();
    let mut req = offline_request(tmp.path());
    package(&mut req, "pack-asr", &[("legacy/model", b"weights")]);
    execute_install(&req, &TransferControl::new(), |_| {}).unwrap();
    let receipt = req.data_root.join(".installed/pack-asr.json");
    let mut record: Value = read_json(&receipt).unwrap();
    record.as_object_mut().unwrap().remove("fileInfo").unwrap();
    write_json_atomically(&receipt, &record).unwrap();
    let out = uninstall_package(&req.data_root, &req.cep_dir, &req.config_file, "pack-asr", &req.catalog, false).unwrap();
    assert_eq!((out.removed_files, out.freed_bytes), (0, 0));
    assert!(out.preserved_notes.iter().any(|note| note.contains("缺少一致的安装文件摘要")));
    assert_eq!(fs::read(req.data_root.join("media-models/legacy/model")).unwrap(), b"weights");
}
