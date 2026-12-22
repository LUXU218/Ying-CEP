use aelocalizer_panels::{Localizer, Translations, inspect};
use std::fs;
use std::path::Path;

fn jsx(root: &Path) -> (Localizer, std::path::PathBuf, Vec<u8>) {
    let path = root.join("tools.jsx");
    let source = concat!(
        "var w = new Window('palette', 'Demo');\r\n",
        "var unrelated = 'Apply {layer} %s';\r\n",
        "w.add('button', undefined, 'Apply {layer} %s');\r\n"
    );
    let original: Vec<u8> = [0xff, 0xfe]
        .into_iter()
        .chain(source.encode_utf16().flat_map(u16::to_le_bytes))
        .collect();
    fs::write(&path, &original).unwrap();
    (
        Localizer::new(inspect(&path).unwrap(), root.join("profile")).unwrap(),
        path,
        original,
    )
}

#[test]
fn jsx_edits_only_the_ui_literal_and_retains_bom_on_copy_and_apply() {
    let root = tempfile::tempdir().unwrap();
    let (localizer, path, original) = jsx(root.path());
    let report = localizer.scan().unwrap();
    let terms: Vec<_> = report.terms.iter().map(|term| term.text.as_str()).collect();
    assert_eq!(terms, ["Demo", "Apply {layer} %s"]);
    let translations = Translations::from([("Apply {layer} %s".into(), "应用 {layer} %s".into())]);
    let copy = root.path().join("copy.jsx");
    assert_eq!(
        localizer
            .preview(&report, &translations)
            .unwrap()
            .term_count,
        1
    );
    localizer.export_jsx(&report, &translations, &copy).unwrap();
    assert!(localizer.export_jsx(&report, &translations, &copy).is_err());
    assert_eq!(fs::read(&path).unwrap(), original);
    let bytes = fs::read(copy).unwrap();
    assert_eq!(&bytes[..2], &[0xff, 0xfe]);
    let (chunks, trailing) = bytes[2..].as_chunks::<2>();
    assert!(trailing.is_empty());
    let units: Vec<_> = chunks.iter().copied().map(u16::from_le_bytes).collect();
    let localized = String::from_utf16(&units).unwrap();
    assert!(localized.contains("var unrelated = 'Apply {layer} %s';\r\n"));
    assert!(localized.contains(r#"w.add('button', undefined, '\u5e94\u7528 {layer} %s');"#));
    localizer.apply(&report, &translations).unwrap();
    assert_eq!(fs::read(&path).unwrap(), bytes);
    assert!(localizer.can_restore().unwrap());
    localizer.restore().unwrap();
    assert_eq!(fs::read(path).unwrap(), original);
}

#[test]
fn jsx_rejects_placeholder_loss_and_stale_scan_before_write() {
    let root = tempfile::tempdir().unwrap();
    let (localizer, path, original) = jsx(root.path());
    let report = localizer.scan().unwrap();
    let invalid = Translations::from([("Apply {layer} %s".into(), "应用".into())]);
    assert!(localizer.apply(&report, &invalid).is_err());
    assert_eq!(fs::read(&path).unwrap(), original);
    fs::write(&path, b"externally changed").unwrap();
    let valid = Translations::from([("Apply {layer} %s".into(), "应用 {layer} %s".into())]);
    assert!(localizer.apply(&report, &valid).is_err());
    assert_eq!(fs::read(path).unwrap(), b"externally changed");
}

fn cep(root: &Path, entry: &str) {
    fs::create_dir_all(root.join("CSXS")).unwrap();
    fs::write(root.join("CSXS/manifest.xml"), format!(
        r#"<ExtensionManifest ExtensionBundleId="demo.panel"><MainPath>{entry}</MainPath></ExtensionManifest>"#
    )).unwrap();
}

#[test]
fn unsigned_cep_tracks_linked_pages_and_restores_original_bytes() {
    let root = tempfile::tempdir().unwrap();
    let extension = root.path().join("panel");
    cep(&extension, "index.html");
    fs::create_dir(extension.join("child")).unwrap();
    let html = br#"<html><body><button title="Save &amp; Close">Apply</button><a href="child/help.html">Open</a><pre>Skip Me</pre></body></html>"#;
    let child = b"<html><body>Help</body></html>";
    fs::write(extension.join("index.html"), html).unwrap();
    fs::write(extension.join("child/help.html"), child).unwrap();
    let localizer =
        Localizer::new(inspect(&extension).unwrap(), root.path().join("profile")).unwrap();
    let report = localizer.scan().unwrap();
    let terms: Vec<_> = report.terms.iter().map(|term| term.text.as_str()).collect();
    assert_eq!(terms, ["Save & Close", "Apply", "Open", "Help"]);
    let translation = Translations::from([("Apply".into(), "应用".into())]);
    assert_eq!(localizer.apply(&report, &translation).unwrap(), 3);
    assert!(
        fs::read_to_string(extension.join("child/help.html"))
            .unwrap()
            .contains("../.ae-localizer-ui.js")
    );
    assert!(
        fs::read_to_string(extension.join(".ae-localizer-ui.js"))
            .unwrap()
            .contains("MutationObserver")
    );
    let next_report = localizer.scan().unwrap();
    assert_eq!(next_report.terms, report.terms);
    localizer.restore().unwrap();
    assert_eq!(fs::read(extension.join("index.html")).unwrap(), html);
    assert_eq!(fs::read(extension.join("child/help.html")).unwrap(), child);
    assert!(!extension.join(".ae-localizer-ui.js").exists());
}

#[test]
fn signed_cep_leaves_original_content_untouched() {
    let root = tempfile::tempdir().unwrap();
    let extension = root.path().join("panel");
    cep(&extension, "index.html");
    let html = b"<button>Apply</button>";
    fs::write(extension.join("index.html"), html).unwrap();
    fs::create_dir(extension.join("META-INF")).unwrap();
    fs::write(extension.join("META-INF/signatures.xml"), b"original").unwrap();
    let target = inspect(&extension).unwrap();
    assert!(target.signed);
    let localizer = Localizer::new(target, root.path().join("profile")).unwrap();
    let report = localizer.scan().unwrap();
    let translations = Translations::from([("Apply".into(), "应用".into())]);
    assert!(localizer.apply(&report, &translations).is_err());
    assert_eq!(fs::read(extension.join("index.html")).unwrap(), html);
    assert_eq!(
        fs::read(extension.join("META-INF/signatures.xml")).unwrap(),
        b"original"
    );
}

#[test]
fn cep_refuses_manifest_entry_outside_extension() {
    let root = tempfile::tempdir().unwrap();
    let extension = root.path().join("panel");
    cep(&extension, "../outside.html");
    fs::write(root.path().join("outside.html"), b"<button>Apply</button>").unwrap();
    let localizer =
        Localizer::new(inspect(&extension).unwrap(), root.path().join("profile")).unwrap();
    assert!(localizer.scan().is_err());
}

#[test]
fn signed_cep_requires_the_pinned_adobe_tool() {
    let root = tempfile::tempdir().unwrap();
    let extension = root.path().join("panel");
    cep(&extension, "index.html");
    fs::write(extension.join("index.html"), b"<button>Apply</button>").unwrap();
    fs::create_dir(extension.join("META-INF")).unwrap();
    fs::write(extension.join("META-INF/signatures.xml"), b"original").unwrap();
    let localizer =
        Localizer::new(inspect(&extension).unwrap(), root.path().join("profile")).unwrap();
    let report = localizer.scan().unwrap();
    let words = Translations::from([("Apply".into(), "应用".into())]);
    let install_root = root.path().join("Adobe/CEP/extensions");
    let fake_tool = root.path().join("ZXPSignCmd.exe");
    fs::write(&fake_tool, b"wrong signer").unwrap();
    assert!(aelocalizer_panels::verified_signer(&fake_tool).is_err());
    assert!(
        localizer
            .install_signed_copy(&report, &words, &fake_tool, &install_root)
            .is_err()
    );
    assert!(!install_root.exists());
    assert_eq!(
        fs::read(extension.join("META-INF/signatures.xml")).unwrap(),
        b"original"
    );
}
#[test]
fn restores_an_active_legacy_python_transaction_and_reuses_dictionary() {
    verify_legacy_recovery("tools.jsx");
}

#[cfg(windows)]
#[test]
fn restores_legacy_jsx_recovery_when_filename_case_differs() {
    verify_legacy_recovery("TOOLS.JSX");
}

fn verify_legacy_recovery(legacy_name: &str) {
    use sha2::{Digest, Sha256};
    let hash = |raw: &[u8]| hex::encode(Sha256::digest(raw));
    let root = tempfile::tempdir().unwrap();
    let source = root.path().join("tools.jsx");
    let original = b"var w = new Window('palette', 'Demo'); w.add('button', undefined, 'Apply');";
    let patched =
        br"var w = new Window('palette', 'Demo'); w.add('button', undefined, '\u5e94\u7528');";
    fs::write(&source, patched).unwrap();
    let target = inspect(&source).unwrap();
    let profile = root.path().join("profile");
    let actual = fs::canonicalize(root.path()).unwrap();
    let actual = actual.to_str().unwrap();
    let root_key = if cfg!(windows) {
        actual
            .strip_prefix(r"\\?\")
            .unwrap_or(actual)
            .to_lowercase()
    } else {
        actual.into()
    };
    let python_key = hash(format!("jsx\0{root_key}\0{legacy_name}\0{legacy_name}").as_bytes());
    let home = profile.join(python_key);
    let recovery = home.join("recovery");
    fs::create_dir_all(&recovery).unwrap();
    fs::write(home.join("dictionary.json"), r#"{"Apply":"应用"}"#).unwrap();
    fs::write(recovery.join("0123456789abcdef.bin"), original).unwrap();
    let record = serde_json::json!({
        "binding": {"kind":"jsx","root":root_key,"id":legacy_name,"entry":legacy_name},
        "status":"applied",
        "files":[{"path":legacy_name,"before":hash(original),"after":hash(patched),
                  "previous":hash(original),"backup":"0123456789abcdef.bin"}],
        "targetName":"tools","createdAt":"2026-11-28T10:00:00+00:00","updatedAt":"2026-11-28T10:00:00+00:00"
    });
    fs::write(recovery.join("transaction.json"), record.to_string()).unwrap();
    let localizer = Localizer::new(target, &profile).unwrap();
    assert!(localizer.can_restore().unwrap());
    assert_eq!(
        localizer
            .dictionary()
            .unwrap()
            .get("Apply")
            .map(String::as_str),
        Some("应用")
    );
    let report = localizer.scan().unwrap();
    assert!(report.terms.iter().any(|term| term.text == "Apply"));
    let replacement = Translations::from([("Apply".into(), "确定".into())]);
    localizer.apply(&report, &replacement).unwrap();
    let updated: serde_json::Value =
        serde_json::from_slice(&fs::read(recovery.join("transaction.json")).unwrap()).unwrap();
    assert_eq!(updated["files"][0]["path"], legacy_name);
    assert_eq!(
        fs::read(recovery.join("0123456789abcdef.bin")).unwrap(),
        original
    );
    localizer.restore().unwrap();
    assert_eq!(fs::read(&source).unwrap(), original);
    let reopened = Localizer::new(inspect(&source).unwrap(), &profile).unwrap();
    assert_eq!(
        reopened
            .dictionary()
            .unwrap()
            .get("Apply")
            .map(String::as_str),
        Some("应用")
    );
}

#[test]
fn jsx_resource_edits_nested_label_without_rewriting_adjacent_escapes() {
    let root = tempfile::tempdir().unwrap();
    let source = root.path().join("resource.jsx");
    let original = r#"var w = new Window("palette", "Demo"); w.add("group\x20{text:'Apply', alignment:'\x6ceft'}");"#;
    fs::write(&source, original).unwrap();
    let localizer = Localizer::new(inspect(&source).unwrap(), root.path().join("profile")).unwrap();
    let report = localizer.scan().unwrap();
    let translations = Translations::from([("Apply".into(), "应用".into())]);
    let output = root.path().join("localized.jsx");
    localizer
        .export_jsx(&report, &translations, &output)
        .unwrap();
    assert_eq!(
        fs::read_to_string(output).unwrap(),
        original.replace("'Apply'", r"'\u5e94\u7528'")
    );
}
