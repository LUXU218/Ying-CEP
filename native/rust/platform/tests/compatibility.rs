use std::{fs, sync::Arc, thread};

use aelocalizer_platform::{secrets::KeyStore, settings, startup, updater};
use serde_json::{Value, json};

#[test]
fn single_setting_updates_preserve_other_fields() {
    let root = tempfile::tempdir().unwrap();
    fs::write(
        root.path().join("settings.json"),
        br#"{"version":"2024","other_app":{"nested":[1,true,null]},"choice":"old"}"#,
    )
    .unwrap();

    assert!(settings::put(root.path(), "choice", json!("新选项")));
    assert!(settings::save(
        root.path(),
        json!({"appearance":"dark"}).as_object().unwrap(),
    ));
    assert_eq!(
        Value::Object(settings::load(root.path())),
        json!({
            "version": "2024", "other_app": {"nested": [1, true, null]},
            "choice": "新选项", "appearance": "dark",
        }),
    );
}

#[test]
fn concurrent_setting_updates_do_not_lose_distinct_keys() {
    let root = tempfile::tempdir().unwrap();
    let barrier = Arc::new(std::sync::Barrier::new(16));
    thread::scope(|scope| {
        for index in 0..16 {
            let root = root.path();
            let barrier = Arc::clone(&barrier);
            scope.spawn(move || {
                barrier.wait();
                assert!(settings::put(
                    root,
                    &format!("setting_{index}"),
                    json!(index)
                ));
            });
        }
    });
    assert_eq!(settings::load(root.path()).len(), 16);
}

#[test]
fn invalid_settings_return_defaults() {
    let root = tempfile::tempdir().unwrap();
    assert!(settings::load(root.path()).is_empty());
    for contents in ["[1,2]", "{ broken"] {
        fs::write(root.path().join("settings.json"), contents).unwrap();
        assert!(settings::load(root.path()).is_empty());
    }
}

#[cfg(windows)]
#[test]
fn dpapi_key_history_preserves_the_previous_encrypted_value() {
    let root = tempfile::tempdir().unwrap();
    let store = KeyStore::new(root.path());
    let key_path = root.path().join("ai_key.dat");
    let backup = root.path().join("ai_key.dat.bak");
    assert!(store.save_key("   ", true).is_err());
    assert!(!key_path.exists());
    store.save_key("本地-test-previous", true).unwrap();
    store.save_key("本地-test-previous", true).unwrap();
    assert!(!backup.exists());
    let old = fs::read(&key_path).unwrap();
    assert!(old.starts_with(b"LXK1"));
    assert!(!old.windows(13).any(|chunk| chunk == b"test-previous"));

    store.save_key("  test-current  ", true).unwrap();
    assert_eq!(store.load_key(), "test-current");
    assert_eq!(store.previous_key(), "本地-test-previous");
    assert_eq!(fs::read(&backup).unwrap(), old);
    assert_eq!(store.restore_previous(), "本地-test-previous");
    assert_eq!(store.load_key(), "本地-test-previous");
    assert_eq!(fs::read(&backup).unwrap(), old);
    assert!(store.clear_key());
    assert!(!key_path.exists());
    assert!(!backup.exists());
}

#[test]
fn key_store_ignores_a_legacy_plaintext_file() {
    let root = tempfile::tempdir().unwrap();
    fs::write(root.path().join("ai_key.dat"), "old plaintext").unwrap();
    assert!(!KeyStore::new(root.path()).has_key());
}

#[test]
fn release_selects_verified_windows_asset_and_update_notes() {
    let repo = "Example/AeLocalizer";
    let url = "https://github.com/Example/AeLocalizer/releases/download/v1.0.43/AeLocalizer-1.0.43-win64.zip";
    let digest = "a".repeat(64);
    let mut release = json!({
        "tag_name":"v1.0.43", "draft":false, "prerelease":false,
        "assets": [
            {"name":"Source code.zip", "state":"uploaded"},
            {"name":"AeLocalizer-1.0.43-win64.zip", "state":"uploaded",
             "digest":format!("SHA256:{}", digest.to_uppercase()), "browser_download_url":url}
        ],
        "body":"## 概况\r\n## 本版更新 ##\r\n- 修复\r\n### 子节\r\n```text\r\n## 示例\r\n```\r\n## 安装\r\n安装说明"
    });
    assert_eq!(
        updater::normalize_github_repository(
            " https://github.com/Example/AeLocalizer/releases/latest "
        )
        .unwrap(),
        repo
    );
    assert_eq!(
        updater::normalize_github_repository("https://github.com/Example/releases").unwrap(),
        "Example/releases"
    );
    assert!(
        updater::normalize_github_repository("https://github.com@example.net/Example/AeLocalizer")
            .is_err()
    );
    let info = updater::select_github_release(repo, "1.0.42", &release).unwrap();
    assert!(info.has_update);
    assert_eq!(info.latest, "1.0.43");
    assert_eq!(info.download_url, url);
    assert_eq!(info.sha256, digest);
    assert_eq!(info.notes, "- 修复\n### 子节\n```text\n## 示例\n```");
    release["assets"][1]["browser_download_url"] = json!(url.replace(repo, "Other/Repo"));
    assert!(updater::select_github_release(repo, "1.0.42", &release).is_err());
    assert!(
        !updater::select_github_release(repo, "1.0.43", &release)
            .unwrap()
            .has_update
    );
    release["prerelease"] = json!(true);
    assert!(updater::select_github_release(repo, "1.0.42", &release).is_err());
}

#[test]
fn startup_scope_resolves_relative_and_canonical_spellings() {
    let sandbox = tempfile::tempdir().unwrap();
    fs::create_dir(sandbox.path().join("child")).unwrap();
    let root = sandbox.path().join("not-yet-created");
    assert_eq!(startup::scope_id(&root).len(), 32);
    assert_eq!(
        startup::scope_id(&root),
        startup::scope_id(
            &sandbox
                .path()
                .join("child")
                .join("..")
                .join("not-yet-created")
        )
    );
}

#[test]
fn legacy_manifest_uses_numeric_version_order_and_normalizes_digest() {
    let manifest = updater::parse_manifest(
        br#"{"version":" V1.10.0-beta ","sha256":" ABCD ","notes":"note"}"#,
    )
    .unwrap();
    let result = updater::check("1.9", &manifest).unwrap();
    assert!(result.has_update);
    assert_eq!(result.latest, "V1.10.0-beta");
    assert_eq!(result.sha256, "abcd");
    assert_eq!(updater::compare_versions("1.0.0-beta", "1"), 0);
    assert_eq!(
        updater::compare_versions("1.99999999999999999999999999999999", "1.2"),
        1
    );
    assert!(updater::parse_manifest(br#"{"url":"https://example.com"}"#).is_err());
    assert!(updater::parse_manifest(br#"["1.0.43"]"#).is_err());
}

#[test]
#[ignore = "requires local TCP loopback"]
fn loopback_download_publishes_file_after_digest_verifies() {
    use std::{
        io::{BufRead, BufReader, Write},
        net::TcpListener,
        time::Duration,
    };

    use sha2::{Digest, Sha256};

    let root = tempfile::tempdir().unwrap();
    let contents = b"update fixture";
    let digest = hex::encode(Sha256::digest(contents));
    let server = TcpListener::bind("127.0.0.1:0").unwrap();
    let url = format!("http://{}/test-win64.zip", server.local_addr().unwrap());
    let responder = thread::spawn(move || {
        for body in [contents.as_slice(), b"failed verification".as_slice()] {
            let (connection, _) = server.accept().unwrap();
            connection
                .set_read_timeout(Some(Duration::from_secs(3)))
                .unwrap();
            let mut connection = BufReader::new(connection);
            let mut line = String::new();
            while connection.read_line(&mut line).unwrap() != 0 {
                if line == "\r\n" {
                    break;
                }
                line.clear();
            }
            let stream = connection.get_mut();
            write!(
                stream,
                "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                body.len()
            )
            .unwrap();
            stream.write_all(body).unwrap();
        }
    });
    let timeout = Duration::from_secs(3);
    let mut progress = Vec::new();
    let path = updater::download(
        &url,
        root.path(),
        &digest,
        |bytes, pct| {
            progress.push((bytes, pct));
        },
        timeout,
        true,
    )
    .unwrap();
    assert_eq!(path, root.path().join("test-win64.zip"));
    assert_eq!(fs::read(&path).unwrap(), contents);
    assert_eq!(progress.last(), Some(&(contents.len() as u64, 100)));
    assert!(updater::download(&url, root.path(), &digest, |_, _| {}, timeout, true).is_err());
    assert_eq!(fs::read(&path).unwrap(), contents);
    assert_eq!(fs::read_dir(root.path()).unwrap().count(), 1);
    responder.join().unwrap();
}

fn write_archive(path: &std::path::Path, entries: &[(&str, &[u8])]) -> String {
    use std::io::Write;

    use sha2::{Digest, Sha256};
    use zip::{ZipWriter, write::SimpleFileOptions};

    let mut archive = ZipWriter::new(fs::File::create(path).unwrap());
    for (name, data) in entries {
        archive
            .start_file(*name, SimpleFileOptions::default())
            .unwrap();
        archive.write_all(data).unwrap();
    }
    drop(archive.finish().unwrap());
    hex::encode(Sha256::digest(fs::read(path).unwrap()))
}

#[test]
fn unsafe_replacement_archives_leave_previous_files_untouched() {
    let root = tempfile::tempdir().unwrap();
    let archive = root.path().join("candidate.zip");
    let target = root.path().join("unrelated.txt");
    fs::write(&target, b"previous").unwrap();
    for invalid_name in [
        "../unrelated.txt",
        "..\\unrelated.txt",
        "aux.txt",
        "payload.exe:evil",
        "subdir /payload",
        "AeLocalizer.EXE",
    ] {
        let digest = write_archive(
            &archive,
            &[("AeLocalizer.exe", b"new"), (invalid_name, b"changed")],
        );
        assert!(
            updater::stage_verified_archive(&archive, &digest, root.path()).is_err(),
            "{invalid_name}"
        );
        assert_eq!(fs::read(&target).unwrap(), b"previous");
        assert_eq!(fs::read_dir(root.path()).unwrap().count(), 2);
    }
    let digest = write_archive(&archive, &[("AeLocalizer.exe", b"new")]);
    assert!(updater::stage_verified_archive(&archive, &"0".repeat(64), root.path()).is_err());
    assert!(updater::stage_verified_archive(&archive, &digest, root.path()).is_ok());
}

#[test]
fn failed_restart_restores_the_previous_installation() {
    let root = tempfile::tempdir().unwrap();
    let archive = root.path().join("candidate.zip");
    let target = root.path().join("PC User's AeLocalizer");
    fs::create_dir(&target).unwrap();
    fs::write(target.join("AeLocalizer.exe"), b"old").unwrap();
    let digest = write_archive(
        &archive,
        &[
            ("AeLocalizer/AeLocalizer.exe", b"new"),
            ("AeLocalizer/_internal/libraries.txt", b"workbench"),
        ],
    );
    let staged = updater::stage_verified_archive(&archive, &digest, root.path()).unwrap();
    let result = updater::apply_staged_update(staged.path(), &target, |exe| {
        assert_eq!(fs::read(exe).unwrap(), b"new");
        Err(std::io::Error::other("synthetic restart failure"))
    });
    assert!(result.is_err());
    assert_eq!(fs::read(target.join("AeLocalizer.exe")).unwrap(), b"old");
    assert!(staged.path().is_dir());
    assert!(!target.join("_internal").exists());
    assert!(fs::read_dir(root.path()).unwrap().flatten().all(|entry| {
        !entry
            .file_name()
            .to_string_lossy()
            .starts_with(".aeloc-update-backup-")
    }));
    updater::apply_staged_update(staged.path(), &target, |exe| {
        assert_eq!(fs::read(exe).unwrap(), b"new");
        Ok(())
    })
    .unwrap();
    assert_eq!(
        fs::read(target.join("_internal/libraries.txt")).unwrap(),
        b"workbench"
    );
}

#[test]
fn updating_an_unrelated_directory_is_refused() {
    let root = tempfile::tempdir().unwrap();
    let archive = root.path().join("candidate.zip");
    let target = root.path().join("User Files");
    fs::create_dir(&target).unwrap();
    fs::write(target.join("notes.txt"), b"user file").unwrap();
    let digest = write_archive(&archive, &[("AeLocalizer.exe", b"new")]);
    let staged = updater::stage_verified_archive(&archive, &digest, root.path()).unwrap();
    assert!(
        updater::apply_staged_update(staged.path(), &target, |_| panic!("restart must not run"))
            .is_err()
    );
    assert_eq!(fs::read(target.join("notes.txt")).unwrap(), b"user file");
}
