use super::{create, initial_paths};
use crate::env_check::ae_executable_at;
use crate::migration::{bundled_libraries, migrate_selected};
use crate::paths::{InstallPathsConfig, read_install_paths};
use std::fs;
use tempfile::TempDir;

#[test]
fn an_ae_install_can_be_found_from_its_custom_root_support_files_or_exe() {
    let tmp = TempDir::new().unwrap();
    let dir = tmp.path().join("创作工具/After Effects 2025");
    let exe = create(&dir, "Support Files/AfterFX.exe", b"fixture");
    for candidate in [&dir, exe.parent().unwrap(), &exe] {
        assert_eq!(ae_executable_at(candidate), Some(exe.clone()));
    }
    assert_eq!(ae_executable_at(tmp.path()), None);
}

#[test]
fn models_only_leaves_workspace_cache_and_saved_job_references_untouched() {
    let tmp = TempDir::new().unwrap();
    let root = tmp.path();
    let (cfg, file) = initial_paths(root);
    let target = root.join("新盘/Models");
    let llm = create(root, "old/models/translation.gguf", b"model");
    let weights = create(root, "old/media-models/svfi/model.bin", b"media");
    let workspace = create(root, "old/workspace/workspace.json", b"{}");
    let job = create(root, "old/cache/jobs/ae-source/job.json", b"preserve absolute paths");
    let out = migrate_selected(&cfg, &target, &root.join("adobe/cep"), &file, true, true, true,
        None, &Default::default(), |_| {}).unwrap();
    assert!(out.removed_old);
    assert_eq!(out.copied_files, 2);
    assert_eq!(out.copied_bytes, 10);
    assert!(!llm.exists() && !weights.exists());
    assert_eq!(fs::read(workspace).unwrap(), b"{}");
    assert_eq!(fs::read(job).unwrap(), b"preserve absolute paths");
    let now = read_install_paths(&file).unwrap();
    assert_eq!(now.workspace_root, cfg.workspace_root);
    assert_eq!(now.media_cache_root, cfg.media_cache_root);
    assert!(!target.join("workspace").exists() && !target.join("cache").exists());
    assert_eq!(fs::read(now.models_root_path().join("translation.gguf")).unwrap(), b"model");
    assert_eq!(fs::read(now.media_models_root_path().join("svfi/model.bin")).unwrap(), b"media");
    assert!(target.join("AeLocalizerSetup.exe").is_file());
    assert_eq!(InstallPathsConfig::current(&file, &root.join("adobe/cep"), root).unwrap(), now);
}

#[test]
fn bundled_model_switch_keeps_all_original_files_and_uses_the_real_media_directory() {
    let tmp = TempDir::new().unwrap();
    let root = tmp.path();
    let file = root.join("local/install-paths.json");
    let cep = root.join("adobe/extension");
    create(&cep, "CSXS/manifest.xml", b"fixture");
    let old = create(&cep, "runtime/models/text.bin", b"text");
    let media = create(&cep, "runtime/media/model.bin", b"video");
    let job = create(root, "local/media/jobs/abc/input.avi", b"source");
    let cfg = InstallPathsConfig::current(&file, &cep, &root.join("unrelated")).unwrap();
    assert_eq!(cfg.workspace_root_path(), root.join("local/workspace"));
    assert_eq!(cfg.media_cache_root_path(), root.join("local/media"));
    assert_eq!(cfg.models_root_path(), cep.join("runtime/models"));
    let dest = root.join("bulk");
    let out = migrate_selected(&cfg, &dest, &cep, &file, true, true, true,
        None, &Default::default(), |_| {}).unwrap();
    assert!(!out.removed_old);
    assert!(old.exists() && media.exists() && job.exists());
    assert_eq!(fs::read(dest.join("models/text.bin")).unwrap(), b"text");
    assert_eq!(fs::read(dest.join("media-models/model.bin")).unwrap(), b"video");
    let now = read_install_paths(&file).unwrap();
    assert_eq!(now.media_cache_root_path(), root.join("local/media"));
}

#[cfg(windows)]
#[test]
fn bundled_external_model_is_copied_as_files_without_changing_the_mount_or_accepting_other_links() {
    use std::os::windows::process::CommandExt;
    let tmp = TempDir::new().unwrap();
    let root = tmp.path();
    let file = root.join("prefs/install-paths.json");
    let cep = root.join("adobe/extension");
    create(&cep, "CSXS/manifest.xml", b"fixture");
    let cli = create(root, "speech/audiocpp_cli.exe", b"fixture");
    let model = create(root, "speech/models/voice.bin", b"data");
    create(&cep, "runtime/media/models.asr.lock.json", b"{}");
    let link = |name| {
        let made = std::process::Command::new("cmd.exe").current_dir(root).creation_flags(0x08000000)
            .args(["/D", "/C", "mklink", "/J", name, "speech"]).output().unwrap();
        assert!(made.status.success(), "{made:?}");
    };
    link(r"adobe\extension\runtime\media\asr");
    let cfg = InstallPathsConfig::current(&file, &cep, root).unwrap();
    let sources = bundled_libraries(&cfg, &cep).unwrap();
    assert_eq!(sources.len(), 1);
    assert_eq!(crate::storage::library_bytes(&sources[0].1).unwrap(), 11);
    let dest = root.join("disk");
    let overlapping = root.join("speech/sub");
    let err = migrate_selected(&cfg, &overlapping, &cep, &file, true, false, true,
        None, &Default::default(), |_| {}).unwrap_err();
    assert!(err.contains("重叠"));
    assert!(!file.exists());
    let out = migrate_selected(&cfg, &dest, &cep, &file, true, true, true,
        None, &Default::default(), |_| {}).unwrap();
    assert!(!out.removed_old);
    assert!(model.exists() && cli.exists());
    assert!(crate::paths::is_link(&fs::symlink_metadata(cep.join("runtime/media/asr")).unwrap()));
    assert!(!crate::paths::is_link(&fs::symlink_metadata(dest.join("media-models/asr")).unwrap()));
    assert_eq!(fs::read(dest.join("media-models/asr/models/voice.bin")).unwrap(), b"data");
    let current = read_install_paths(&file).unwrap();
    link(r"disk\media-models\foreign");
    let blocked = migrate_selected(&current, &root.join("another"), &cep, &file, true, false, true,
        None, &Default::default(), |_| {}).unwrap_err();
    assert!(blocked.contains("链接"));
    assert_eq!(read_install_paths(&file).unwrap(), current);
    assert!(model.exists());
}
