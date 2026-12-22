use crate::catalog::{
    FeatureSelection, InstallerCatalog, MirrorSpec, PackageKind, PackageSpec, PackageTarget,
    VerifyFileSpec,
};
use crate::downloader::{TransferControl, download_with_resume, sha256_file};
use crate::env_check::{DriveInfo, GpuInfo, pick_recommended_data_root, summarize_gpu, version_at_least};
use crate::operations::{
    InstallRequest, clear_cache, compute_storage_breakdown, execute_install, migrate_data_root,
    uninstall_all, uninstall_package, verify_installation,
};
use crate::paths::{InstallPathsConfig, installed_package_ids, read_install_paths};
use crate::validator::{IssueSeverity, VolumeSnapshot, validate_target_path};
use std::collections::BTreeSet;
use std::fs::{self, File};
use std::io::{Read, Write};
use std::net::TcpListener;
use std::path::Path;
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::thread;
use tempfile::TempDir;
use zip::ZipWriter;
use zip::write::SimpleFileOptions;

pub(crate) fn make_zip(path: &Path, files: &[(&str, &[u8])]) -> (u64, u64, String) {
    let f = File::create(path).unwrap();
    let mut zw = ZipWriter::new(f);
    let opts = SimpleFileOptions::default();
    let mut installed = 0u64;
    for (name, bytes) in files {
        zw.start_file(*name, opts).unwrap();
        zw.write_all(bytes).unwrap();
        installed += bytes.len() as u64;
    }
    zw.finish().unwrap();
    let archive_bytes = fs::metadata(path).unwrap().len();
    let hash = sha256_file(path).unwrap();
    (archive_bytes, installed, hash)
}

#[test]
fn catalog_resolves_shared_deps_without_duplication_and_respects_cuda_toggle() {
    let cat = InstallerCatalog::builtin_default();
    let empty = BTreeSet::new();

    // 1. 无 N 卡模式：只勾选超分与抠图，不应拉取 4.4 GB CUDA 运行库
    let mut sel = FeatureSelection::recommended(false);
    sel.asr = false;
    sel.enhance = true;
    sel.matte = true;
    let ids = sel.requested_feature_ids(&cat);
    let plan_no_cuda = cat.resolve_plan(&ids, false, true, &empty).unwrap();
    assert!(!plan_no_cuda.includes_cuda_runtime);
    assert!(plan_no_cuda.includes_py_cpu_runtime);
    assert!(plan_no_cuda.ordered_packages.iter().any(|p| p.id == "pack-enhance-basic"));
    assert!(!plan_no_cuda.ordered_packages.iter().any(|p| p.id == "pack-enhance-cuda"));
    assert!(plan_no_cuda.ordered_packages.iter().any(|p| p.id == "pack-matte-basic"));
    assert!(!plan_no_cuda.ordered_packages.iter().any(|p| p.id == "pack-matte-cuda"));

    // 2. 开启 N 卡 CUDA 模式：同时选超分 + 精细抠图 + 人声分离，共享 CUDA 和 Python 运行库各只出现 1 次
    sel.separation = true;
    sel.enable_cuda = true;
    let ids_cuda = sel.requested_feature_ids(&cat);
    let plan_cuda = cat.resolve_plan(&ids_cuda, true, true, &empty).unwrap();
    assert!(plan_cuda.includes_cuda_runtime);
    assert!(plan_cuda.includes_py_cpu_runtime);
    assert_eq!(
        plan_cuda.ordered_packages.iter().filter(|p| p.id == "runtime-torch-cuda").count(),
        1
    );
    assert_eq!(
        plan_cuda.ordered_packages.iter().filter(|p| p.id == "runtime-py-cpu").count(),
        1
    );
    // 验证拓扑顺序：runtime-torch-cuda 必在 pack-enhance-cuda 和 pack-matte-cuda 之前
    let cuda_pos = plan_cuda.ordered_packages.iter().position(|p| p.id == "runtime-torch-cuda").unwrap();
    let enhance_cuda_pos = plan_cuda.ordered_packages.iter().position(|p| p.id == "pack-enhance-cuda").unwrap();
    let matte_cuda_pos = plan_cuda.ordered_packages.iter().position(|p| p.id == "pack-matte-cuda").unwrap();
    assert!(cuda_pos < enhance_cuda_pos);
    assert!(cuda_pos < matte_cuda_pos);

    // 3. 孤儿依赖分析：同时装着超分 CUDA 和精细抠图 CUDA 时，只删超分 CUDA 不应回收 runtime-torch-cuda；两者都删才回收
    let installed: BTreeSet<String> = plan_cuda.ordered_packages.iter().map(|p| p.id.clone()).collect();
    let remove_one: BTreeSet<String> = ["pack-enhance-cuda".to_string()].into_iter().collect();
    let orphans_after_one = cat.orphaned_runtimes_after_removal(&installed, &remove_one);
    assert!(!orphans_after_one.iter().any(|p| p.id == "runtime-torch-cuda"));

    let remove_all_cuda_users: BTreeSet<String> = [
        "pack-enhance-cuda".to_string(),
        "pack-matte-cuda".to_string(),
        "pack-audio-separation".to_string(),
    ]
    .into_iter()
    .collect();
    let orphans_after_all = cat.orphaned_runtimes_after_removal(&installed, &remove_all_cuda_users);
    assert!(orphans_after_all.iter().any(|p| p.id == "runtime-torch-cuda"));
}

#[test]
fn env_check_picks_largest_non_system_non_fat32_drive_and_summarizes_gpu() {
    let drives = vec![
        DriveInfo {
            letter: "C".into(), root: "C:\\".into(), label: "System".into(),
            file_system: "NTFS".into(), is_system_drive: true, is_removable: false,
            total_bytes: 200_000_000_000, free_bytes: 180_000_000_000, is_fat32_blocked: false,
        },
        DriveInfo {
            letter: "D".into(), root: "D:\\".into(), label: "USB".into(),
            file_system: "FAT32".into(), is_system_drive: false, is_removable: true,
            total_bytes: 500_000_000_000, free_bytes: 400_000_000_000, is_fat32_blocked: true,
        },
        DriveInfo {
            letter: "E".into(), root: "E:\\".into(), label: "Data".into(),
            file_system: "NTFS".into(), is_system_drive: false, is_removable: false,
            total_bytes: 500_000_000_000, free_bytes: 150_000_000_000, is_fat32_blocked: false,
        },
    ];
    let (rec, only_sys) = pick_recommended_data_root(&drives);
    assert_eq!(rec, "E:\\AeLocalizerData");
    assert!(!only_sys);

    let (rec_single, only_sys_single) = pick_recommended_data_root(&drives[0..1]);
    assert_eq!(rec_single, "C:\\AeLocalizerData");
    assert!(only_sys_single);

    let (nv_sum, nv_adv) = summarize_gpu(&[GpuInfo {
        name: "NVIDIA GeForce RTX 4070".into(), vendor: "NVIDIA".into(),
        vram_bytes: 12 * 1024 * 1024 * 1024, is_nvidia: true,
    }]);
    assert!(nv_sum.contains("RTX 4070"));
    assert!(nv_adv.contains("CUDA"));

    let (_, amd_adv) = summarize_gpu(&[GpuInfo {
        name: "AMD Radeon RX 7800 XT".into(), vendor: "AMD".into(),
        vram_bytes: 16 * 1024 * 1024 * 1024, is_nvidia: false,
    }]);
    assert!(amd_adv.contains("70 MB"));
    assert!(version_at_least("v14.44.35211.00", "14.40.33810.0"));
    assert!(!version_at_least("v14.28.29914.00", "14.40.33810.0"));
}

#[test]
fn validator_blocks_fat32_low_space_overlaps_and_warns_on_chinese_paths() {
    let cep = Path::new(r"C:\Users\Demo\AppData\Roaming\Adobe\CEP\extensions\AeLocalizer-CEP");
    let ok_vol = VolumeSnapshot { file_system: "NTFS".into(), free_bytes: 50 * 1024 * 1024 * 1024 };

    // 1. FAT32 拦截
    let fat32 = validate_target_path(
        r"D:\AeLocalizerData",
        cep,
        5 * 1024 * 1024 * 1024,
        200 * 1024 * 1024,
        Some(VolumeSnapshot { file_system: "FAT32".into(), free_bytes: 60 * 1024 * 1024 * 1024 }),
        Some(ok_vol.clone()),
        true,
    );
    assert!(!fat32.ok);
    assert!(fat32.issues.iter().any(|i| i.code == "fat32_unsupported" && i.severity == IssueSeverity::Error));

    // 2. 空间不足拦截
    let low_space = validate_target_path(
        r"D:\AeLocalizerData",
        cep,
        10 * 1024 * 1024 * 1024,
        200 * 1024 * 1024,
        Some(VolumeSnapshot { file_system: "NTFS".into(), free_bytes: 2 * 1024 * 1024 * 1024 }),
        Some(ok_vol.clone()),
        true,
    );
    assert!(!low_space.ok);
    assert!(low_space.issues.iter().any(|i| i.code == "insufficient_space"));

    // 3. 与 CEP 扩展目录重叠拦截
    let overlap = validate_target_path(
        r"C:\Users\Demo\AppData\Roaming\Adobe\CEP\extensions\AeLocalizer-CEP\models",
        cep,
        1024 * 1024,
        1024 * 1024,
        Some(ok_vol.clone()),
        Some(ok_vol.clone()),
        true,
    );
    assert!(!overlap.ok);
    assert!(overlap.issues.iter().any(|i| i.code == "path_overlap"));

    // 4. 盘符根目录拦截
    let root_drive = validate_target_path(
        r"D:\",
        cep,
        1024 * 1024,
        1024 * 1024,
        Some(ok_vol.clone()),
        Some(ok_vol.clone()),
        true,
    );
    assert!(!root_drive.ok);
    assert!(root_drive.issues.iter().any(|i| i.code == "drive_root_disallowed"));

    // 5. 中文路径不拦截，但给黄字提醒与英文短路径建议
    let cjk = validate_target_path(
        r"E:\我的视频素材\映模型",
        cep,
        1024 * 1024,
        1024 * 1024,
        Some(ok_vol.clone()),
        Some(ok_vol),
        true,
    );
    assert!(cjk.ok);
    assert!(cjk.issues.iter().any(|i| i.code == "path_compatibility_warning" && i.severity == IssueSeverity::Warning));
    assert_eq!(cjk.suggested_short_path.as_deref(), Some(r"E:\AeLocalizerData"));
}

#[test]
fn downloader_supports_mirror_failover_and_real_http_range_resume() {
    let tmp = TempDir::new().unwrap();
    let payload: Vec<u8> = (0..(128 * 1024)).map(|i| (i % 251) as u8).collect();
    let expected_file = tmp.path().join("source.bin");
    fs::write(&expected_file, &payload).unwrap();
    let expected_sha = sha256_file(&expected_file).unwrap();

    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let addr = listener.local_addr().unwrap();
    let data = Arc::new(payload);
    let mirror2_hits = Arc::new(AtomicUsize::new(0));
    let data_bg = Arc::clone(&data);
    let hits_bg = Arc::clone(&mirror2_hits);

    thread::spawn(move || {
        // 服务 3 次请求：1) /bad 返回 503; 2) /good 首次发前 40KB 后故意断连; 3) /good 第二次按 Range 返回剩余字节
        for _ in 0..4 {
            let Ok((mut stream, _)) = listener.accept() else { break };
            let mut req_buf = [0u8; 2048];
            let n = stream.read(&mut req_buf).unwrap_or(0);
            let req = String::from_utf8_lossy(&req_buf[..n]);
            if req.starts_with("GET /bad ") {
                let _ = stream.write_all(b"HTTP/1.1 503 Service Unavailable\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
                continue;
            }
            let hit = hits_bg.fetch_add(1, Ordering::SeqCst);
            let mut offset = 0usize;
            for line in req.lines() {
                if let Some(rest) = line.to_ascii_lowercase().strip_prefix("range: bytes=") {
                    if let Some(num) = rest.split('-').next() {
                        offset = num.trim().parse().unwrap_or(0);
                    }
                }
            }
            if hit == 0 && offset == 0 {
                // 声明总长度，但只发前 40960 字节就断开连接，模拟国内网络断连
                let header = format!(
                    "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nAccept-Ranges: bytes\r\nConnection: close\r\n\r\n",
                    data_bg.len()
                );
                let _ = stream.write_all(header.as_bytes());
                let _ = stream.write_all(&data_bg[..40960]);
                let _ = stream.flush();
                continue;
            }
            let slice = &data_bg[offset.min(data_bg.len())..];
            let header = format!(
                "HTTP/1.1 206 Partial Content\r\nContent-Range: bytes {}-{}/{}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                offset,
                data_bg.len() - 1,
                data_bg.len(),
                slice.len()
            );
            let _ = stream.write_all(header.as_bytes());
            let _ = stream.write_all(slice);
            let _ = stream.flush();
        }
    });

    let dest = tmp.path().join(".downloads").join("model.zip");
    let urls = vec![
        format!("http://{addr}/bad"),
        format!("http://{addr}/good"),
    ];
    let control = TransferControl::new();
    let mut saw_resumed = false;
    let saved = download_with_resume(
        &urls,
        &dest,
        data.len() as u64,
        &expected_sha,
        &control,
        |p| {
            if p.resumed {
                saw_resumed = true;
            }
        },
    )
    .unwrap();

    assert_eq!(saved, dest);
    assert_eq!(sha256_file(&dest).unwrap(), expected_sha);
    assert!(saw_resumed, "断连后必须经 HTTP Range 206 续传完成");
    assert!(!tmp.path().join(".downloads").join("model.zip.part").exists());
}

#[test]
fn end_to_end_install_upgrade_migrate_cache_clear_and_safe_uninstall() {
    let tmp = TempDir::new().unwrap();
    let offline_dir = tmp.path().join("offline");
    fs::create_dir_all(&offline_dir).unwrap();

    let (core_arc, core_inst, core_sha) = make_zip(
        &offline_dir.join("core-cep.zip"),
        &[
            ("CSXS/manifest.xml", include_bytes!("../../../../cep/CSXS/manifest.xml")),
            ("runtime/media/ffmpeg.exe", b"ffmpeg-v1"),
        ],
    );
    let (locks_arc, locks_inst, locks_sha) = make_zip(
        &offline_dir.join("runtime-media-locks.zip"),
        &[("models.lock.json", b"{\"models\":{}}")],
    );
    let (py_arc, py_inst, py_sha) = make_zip(
        &offline_dir.join("runtime-py-cpu.zip"),
        &[("upstream-separation/python/python.exe", b"py-runtime")],
    );
    let (asr_arc, asr_inst, asr_sha) = make_zip(
        &offline_dir.join("pack-asr.zip"),
        &[("asr/qwen3-asr-0.6b-q8_0.gguf", b"asr-weights-payload")],
    );
    let (sep_arc, sep_inst, sep_sha) = make_zip(
        &offline_dir.join("pack-audio-separation.zip"),
        &[("upstream-separation/vocals_mel_band_roformer.ckpt", b"roformer-weights")],
    );

    let catalog = InstallerCatalog {
        schema_version: 1,
        product: "AeLocalizer-CEP".into(),
        version: "12.16.0-test".into(),
        generated_at: "2026-12-09T00:00:00Z".into(),
        min_vc_redist_version: "14.40.0.0".into(),
        mirrors: vec![MirrorSpec {
            id: "local".into(),
            label: "Local".into(),
            base_url: "http://127.0.0.1:1/".into(),
        }],
        vc_redist: None,
        packages: vec![
            PackageSpec {
                id: "core-cep".into(), kind: PackageKind::Core, group: "core".into(),
                name: "核心".into(), summary: String::new(), hardware_hint: String::new(),
                requires_cuda: false, required: true, default_selected: true,
                target: PackageTarget::CepExtension, filename: "core-cep.zip".into(),
                archive_bytes: core_arc, installed_bytes: core_inst, file_count: 2,
                sha256: core_sha, requires: vec![], optional_cuda_requires: vec![],
                owned_paths: vec![],
                verify_files: vec![VerifyFileSpec { path: "CSXS/manifest.xml".into(), sha256: None }],
                urls: vec![],
            },
            PackageSpec {
                id: "runtime-media-locks".into(), kind: PackageKind::Runtime, group: "runtime".into(),
                name: "锁".into(), summary: String::new(), hardware_hint: String::new(),
                requires_cuda: false, required: false, default_selected: false,
                target: PackageTarget::MediaModelsRoot, filename: "runtime-media-locks.zip".into(),
                archive_bytes: locks_arc, installed_bytes: locks_inst, file_count: 1,
                sha256: locks_sha, requires: vec![], optional_cuda_requires: vec![],
                owned_paths: vec![], verify_files: vec![], urls: vec![],
            },
            PackageSpec {
                id: "runtime-py-cpu".into(), kind: PackageKind::Runtime, group: "runtime".into(),
                name: "Py".into(), summary: String::new(), hardware_hint: String::new(),
                requires_cuda: false, required: false, default_selected: false,
                target: PackageTarget::MediaModelsRoot, filename: "runtime-py-cpu.zip".into(),
                archive_bytes: py_arc, installed_bytes: py_inst, file_count: 1,
                sha256: py_sha, requires: vec!["runtime-media-locks".into()], optional_cuda_requires: vec![],
                owned_paths: vec![], verify_files: vec![], urls: vec![],
            },
            PackageSpec {
                id: "pack-asr".into(), kind: PackageKind::Feature, group: "asr".into(),
                name: "语音字幕".into(), summary: String::new(), hardware_hint: String::new(),
                requires_cuda: false, required: false, default_selected: true,
                target: PackageTarget::MediaModelsRoot, filename: "pack-asr.zip".into(),
                archive_bytes: asr_arc, installed_bytes: asr_inst, file_count: 1,
                sha256: asr_sha, requires: vec!["runtime-media-locks".into()], optional_cuda_requires: vec![],
                owned_paths: vec![],
                verify_files: vec![VerifyFileSpec { path: "asr/qwen3-asr-0.6b-q8_0.gguf".into(), sha256: None }],
                urls: vec![],
            },
            PackageSpec {
                id: "pack-audio-separation".into(), kind: PackageKind::Feature, group: "separation".into(),
                name: "人声分离".into(), summary: String::new(), hardware_hint: String::new(),
                requires_cuda: false, required: false, default_selected: false,
                target: PackageTarget::MediaModelsRoot, filename: "pack-audio-separation.zip".into(),
                archive_bytes: sep_arc, installed_bytes: sep_inst, file_count: 1,
                sha256: sep_sha, requires: vec!["runtime-media-locks".into(), "runtime-py-cpu".into()],
                optional_cuda_requires: vec![], owned_paths: vec![], verify_files: vec![], urls: vec![],
            },
        ],
    };

    let cep_dir = tmp.path().join("cep_ext").join("AeLocalizer-CEP");
    let data_root_1 = tmp.path().join("disk1").join("AeLocalizerData");
    let config_file = tmp.path().join("localappdata").join("install-paths.json");
    let control = TransferControl::new();

    // 1. 核心轻装 + 语音转字幕 + 人声分离（零联网离线导入）
    let out = execute_install(
        &InstallRequest {
            catalog: catalog.clone(),
            selected_package_ids: vec!["pack-asr".into(), "pack-audio-separation".into()],
            enable_cuda: false,
            include_required: true,
            data_root: data_root_1.clone(),
            cep_dir: cep_dir.clone(),
            config_file: config_file.clone(),
            offline_sources: vec![offline_dir.clone()],
            keep_archives: false,
            skip_vc_redist: true,
            skip_registry: true,
            skip_ae_running_check: true,
        },
        &control,
        |_| {},
    )
    .unwrap();
    assert_eq!(out.installed_ids.len(), 5);
    assert!(cep_dir.join("CSXS").join("manifest.xml").is_file());
    assert!(data_root_1.join("media-models").join("asr").join("qwen3-asr-0.6b-q8_0.gguf").is_file());
    let cfg = read_install_paths(&config_file).unwrap();
    assert_eq!(cfg.data_root_path(), data_root_1);

    // 2. 完整性体检通过
    let health = verify_installation(&cfg, &cep_dir, &catalog);
    assert!(health.ok);

    // 3. 写入个人工作区数据 + 预览缓存 + 已完成任务 + 运行中任务，测试安全清缓存
    fs::write(cfg.workspace_root_path().join("workspace.json"), b"{\"user\":\"ok\"}").unwrap();
    fs::create_dir_all(cfg.workspace_root_path().join("previews")).unwrap();
    fs::write(cfg.workspace_root_path().join("previews").join("clip.mp4"), vec![7u8; 2048]).unwrap();
    let done_job = cfg.media_cache_root_path().join("jobs").join("aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa");
    let run_job = cfg.media_cache_root_path().join("jobs").join("bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb");
    fs::create_dir_all(&done_job).unwrap();
    fs::create_dir_all(&run_job).unwrap();
    fs::write(done_job.join("job.json"), b"{\"state\":\"completed\"}").unwrap();
    fs::write(done_job.join("out.wav"), vec![8u8; 4096]).unwrap();
    fs::write(run_job.join("job.json"), b"{\"state\":\"running\"}").unwrap();
    fs::write(run_job.join("part.wav"), vec![9u8; 1024]).unwrap();

    assert!(compute_storage_breakdown(&cfg).cache_bytes >= 6144);
    let cleaned = clear_cache(&cfg).unwrap();
    assert!(cleaned.freed_bytes >= 6144);
    assert_eq!(cleaned.skipped_active_jobs, 1);
    assert!(cfg.workspace_root_path().join("workspace.json").is_file());
    assert!(!done_job.exists());
    assert!(run_job.join("part.wav").is_file());

    // 4. 精准单包卸载人声分离并自动回收孤儿 runtime-py-cpu，但保留 pack-asr 与共用锁
    let uninst_pack = uninstall_package(&data_root_1, &cep_dir, &config_file, "pack-audio-separation", &catalog, true).unwrap();
    assert!(uninst_pack.removed_ids.contains(&"pack-audio-separation".to_string()));
    assert!(uninst_pack.removed_ids.contains(&"runtime-py-cpu".to_string()));
    assert!(!uninst_pack.removed_ids.contains(&"runtime-media-locks".to_string()));
    assert!(data_root_1.join("media-models").join("asr").join("qwen3-asr-0.6b-q8_0.gguf").is_file());
    assert!(!data_root_1.join("media-models").join("upstream-separation").join("python").join("python.exe").exists());

    // 5. 安全换盘迁移到 disk2
    let data_root_2 = tmp.path().join("disk2").join("AeLocalizerData");
    let mig = migrate_data_root(
        &cfg,
        &data_root_2,
        &cep_dir,
        &config_file,
        true,
        true,
        None,
        &control,
        |_| {},
    )
    .unwrap();
    assert!(mig.copied_files >= 3);
    let cfg2 = read_install_paths(&config_file).unwrap();
    assert_eq!(cfg2.data_root_path(), data_root_2);
    assert!(data_root_2.join("media-models").join("asr").join("qwen3-asr-0.6b-q8_0.gguf").is_file());
    assert!(data_root_2.join("workspace").join("workspace.json").is_file());

    // 6. 防误删卸载（默认不勾选删模型、不勾选删个人配置）
    let soft_uninst = uninstall_all(&cep_dir, &config_file, false, false, true, true).unwrap();
    assert!(soft_uninst.removed_cep_extension);
    assert!(!soft_uninst.removed_models);
    assert!(!soft_uninst.removed_user_data);
    assert!(!cep_dir.exists());
    assert!(data_root_2.join("media-models").join("asr").join("qwen3-asr-0.6b-q8_0.gguf").is_file());
    assert!(data_root_2.join("workspace").join("workspace.json").is_file());
    assert!(installed_package_ids(&data_root_2, &cep_dir).contains("pack-asr"));

    // 7. 勾选全删卸载
    let full_uninst = uninstall_all(&cep_dir, &config_file, true, true, true, true).unwrap();
    assert!(full_uninst.removed_models);
    assert!(full_uninst.removed_user_data);
    assert!(!data_root_2.join("media-models").exists());
    assert!(!data_root_2.join("workspace").exists());
    assert!(!config_file.exists());
}

#[test]
fn zipslip_archive_is_rejected_before_touching_target() {
    let tmp = TempDir::new().unwrap();
    let bad_zip = tmp.path().join("evil.zip");
    {
        let f = File::create(&bad_zip).unwrap();
        let mut zw = ZipWriter::new(f);
        zw.start_file("../escaped.txt", SimpleFileOptions::default()).unwrap();
        zw.write_all(b"evil").unwrap();
        zw.finish().unwrap();
    }
    let pkg = PackageSpec {
        id: "pack-asr".into(), kind: PackageKind::Feature, group: "asr".into(),
        name: "Evil".into(), summary: String::new(), hardware_hint: String::new(),
        requires_cuda: false, required: false, default_selected: false,
        target: PackageTarget::MediaModelsRoot, filename: "evil.zip".into(),
        archive_bytes: 0, installed_bytes: 4, file_count: 1, sha256: String::new(),
        requires: vec![], optional_cuda_requires: vec![], owned_paths: vec![],
        verify_files: vec![], urls: vec![],
    };
    let data_root = tmp.path().join("data");
    fs::create_dir_all(&data_root).unwrap();
    let cfg = InstallPathsConfig::from_data_root(&data_root, None);
    let err = crate::operations::extract_package_atomically(
        &bad_zip,
        &pkg,
        &cfg,
        &tmp.path().join("cep"),
        &TransferControl::new(),
        |_, _| {},
    )
    .unwrap_err();
    assert!(err.contains("ZipSlip"));
    assert!(!tmp.path().join("escaped.txt").exists());
}

#[test]
fn upgrade_replaces_old_core_version_while_preserving_user_data_and_models() {
    let tmp = TempDir::new().unwrap();
    let off_v1 = tmp.path().join("v1");
    let off_v2 = tmp.path().join("v2");
    fs::create_dir_all(&off_v1).unwrap();
    fs::create_dir_all(&off_v2).unwrap();

    let (c1_a, c1_i, c1_h) = make_zip(
        &off_v1.join("core.zip"),
        &[("CSXS/manifest.xml", br#"<ExtensionManifest ExtensionBundleId="com.aelocalizer.cep" Version="1"/>"#), ("index.html", b"old-ui")],
    );
    let (c2_a, c2_i, c2_h) = make_zip(
        &off_v2.join("core.zip"),
        &[("CSXS/manifest.xml", br#"<ExtensionManifest ExtensionBundleId="com.aelocalizer.cep" Version="2"/>"#), ("index.html", b"new-ui")],
    );

    let make_cat = |ver: &str, arc: u64, inst: u64, sha: String| InstallerCatalog {
        schema_version: 1,
        product: "AeLocalizer-CEP".into(),
        version: ver.into(),
        generated_at: String::new(),
        min_vc_redist_version: "14.40.0.0".into(),
        mirrors: vec![],
        vc_redist: None,
        packages: vec![PackageSpec {
            id: "core-cep".into(), kind: PackageKind::Core, group: "core".into(),
            name: "核心".into(), summary: String::new(), hardware_hint: String::new(),
            requires_cuda: false, required: true, default_selected: true,
            target: PackageTarget::CepExtension, filename: "core.zip".into(),
            archive_bytes: arc, installed_bytes: inst, file_count: 2,
            sha256: sha, requires: vec![], optional_cuda_requires: vec![],
            owned_paths: vec![], verify_files: vec![], urls: vec![],
        }],
    };

    let data_root = tmp.path().join("data");
    let cep_dir = tmp.path().join("cep").join("AeLocalizer-CEP");
    let config_file = tmp.path().join("install-paths.json");
    let ctrl = TransferControl::new();

    execute_install(
        &InstallRequest {
            catalog: make_cat("12.15.0", c1_a, c1_i, c1_h),
            selected_package_ids: vec![], enable_cuda: false, include_required: true,
            data_root: data_root.clone(), cep_dir: cep_dir.clone(), config_file: config_file.clone(),
            offline_sources: vec![off_v1], keep_archives: false, skip_vc_redist: true,
            skip_registry: true, skip_ae_running_check: true,
        },
        &ctrl,
        |_| {},
    )
    .unwrap();
    assert_eq!(fs::read_to_string(cep_dir.join("index.html")).unwrap(), "old-ui");

    // 写入用户个人配置和外置模型文件，确保升级不丢
    fs::write(data_root.join("workspace").join("workspace.json"), b"{\"theme\":\"graphite\"}").unwrap();
    fs::write(data_root.join("models").join("user-model.gguf"), b"keep-me").unwrap();

    let out = execute_install(
        &InstallRequest {
            catalog: make_cat("12.16.0", c2_a, c2_i, c2_h),
            selected_package_ids: vec![], enable_cuda: false, include_required: true,
            data_root: data_root.clone(), cep_dir: cep_dir.clone(), config_file: config_file.clone(),
            offline_sources: vec![off_v2], keep_archives: false, skip_vc_redist: true,
            skip_registry: true, skip_ae_running_check: true,
        },
        &ctrl,
        |_| {},
    )
    .unwrap();
    assert!(out.installed_ids.contains(&"core-cep".to_string()));
    assert_eq!(fs::read_to_string(cep_dir.join("index.html")).unwrap(), "new-ui");
    assert_eq!(
        fs::read_to_string(data_root.join("workspace").join("workspace.json")).unwrap(),
        "{\"theme\":\"graphite\"}"
    );
    assert!(data_root.join("models").join("user-model.gguf").is_file());
}

#[test]
fn downloader_rejects_corrupted_sha256_and_recovers_from_clean_mirror() {
    let tmp = TempDir::new().unwrap();
    let good_bytes = b"clean-verified-model-archive-payload".to_vec();
    let mut bad_bytes = good_bytes.clone();
    bad_bytes[0] ^= 0xff;

    let src = tmp.path().join("good.bin");
    fs::write(&src, &good_bytes).unwrap();
    let expected_sha = sha256_file(&src).unwrap();

    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let addr = listener.local_addr().unwrap();
    let g = Arc::new(good_bytes);
    let b = Arc::new(bad_bytes);
    let g_bg = Arc::clone(&g);
    let b_bg = Arc::clone(&b);

    thread::spawn(move || {
        for _ in 0..3 {
            let Ok((mut stream, _)) = listener.accept() else { break };
            let mut req_buf = [0u8; 1024];
            let n = stream.read(&mut req_buf).unwrap_or(0);
            let req = String::from_utf8_lossy(&req_buf[..n]);
            let body = if req.starts_with("GET /corrupt ") { &b_bg[..] } else { &g_bg[..] };
            let hdr = format!(
                "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                body.len()
            );
            let _ = stream.write_all(hdr.as_bytes());
            let _ = stream.write_all(body);
        }
    });

    let dest = tmp.path().join("out.zip");
    let saved = download_with_resume(
        &[format!("http://{addr}/corrupt"), format!("http://{addr}/clean")],
        &dest,
        g.len() as u64,
        &expected_sha,
        &TransferControl::new(),
        |_| {},
    )
    .unwrap();
    assert_eq!(sha256_file(&saved).unwrap(), expected_sha);
}
