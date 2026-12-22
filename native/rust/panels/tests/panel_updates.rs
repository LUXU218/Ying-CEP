use aelocalizer_panels::{Localizer, OVERLAY, Translations, inspect};
use std::fs;
use std::path::Path;

fn panel(dir: &Path) -> Localizer {
    let ext = dir.join("ext");
    fs::create_dir_all(ext.join("CSXS")).unwrap();
    fs::write(
        ext.join("CSXS/manifest.xml"),
        r#"<ExtensionManifest ExtensionBundleId="test.panel"><MainPath>index.html</MainPath></ExtensionManifest>"#,
    ).unwrap();
    fs::write(
        ext.join("index.html"),
        r#"<main><button>Apply</button><button>Apply</button><script src="common.js"></script><a href="other.html">Next</a></main>"#,
    ).unwrap();
    fs::write(
        ext.join("other.html"),
        r#"<main>Apply<script src="common.js"></script></main>"#,
    )
    .unwrap();
    fs::write(
        ext.join("common.js"),
        "a.label = 'Apply'; b.title = 'Apply';\nc.label = 'Apply';",
    )
    .unwrap();
    Localizer::new(inspect(&ext).unwrap(), dir.join("profile")).unwrap()
}

#[test]
fn repeated_terms_retain_first_kind_and_each_file_and_line_once() {
    let tmp = tempfile::tempdir().unwrap();
    let localizer = panel(tmp.path());
    let report = localizer.scan().unwrap();
    assert_eq!(report.diagnostics.scanned_files, 4);
    assert_eq!(report.terms.len(), 2);
    let term = &report.terms[0];
    assert_eq!(term.text, "Apply");
    assert_eq!(term.kind, "text");
    assert_eq!(
        term.sources,
        ["index.html", "common.js:1", "common.js:2", "other.html"]
    );
    assert_eq!(report.terms[1].text, "Next");
}

#[test]
fn multiline_script_labels_link_to_the_literal_and_preserve_the_property_index() {
    let tmp = tempfile::tempdir().unwrap();
    let localizer = panel(tmp.path());
    let text = "node.helpTip =\r\n  'More details';\nnode.label =\n  'More details';";
    fs::write(tmp.path().join("ext/common.js"), text).unwrap();
    let report = localizer.scan().unwrap();
    let term = report
        .terms
        .iter()
        .find(|t| t.text == "More details")
        .unwrap();
    assert_eq!(term.kind, "tip");
    assert_eq!(term.sources, ["common.js:2", "common.js:4"]);
    let properties = aelocalizer_core::panel_labels::cep_script_labels(text);
    assert_eq!(
        properties,
        [
            ("More details".into(), "tip", 1),
            ("More details".into(), "text", 3)
        ]
    );
}

#[test]
fn updating_translations_keeps_the_first_backup_and_detects_external_changes() {
    let tmp = tempfile::tempdir().unwrap();
    let localizer = panel(tmp.path());
    let path = tmp.path().join("ext/index.html");
    let original = fs::read(&path).unwrap();
    let report = localizer.scan().unwrap();
    for word in ["应用", "执行"] {
        let terms = Translations::from([("Apply".into(), word.into())]);
        let next = localizer.scan().unwrap();
        assert_eq!(next.terms, report.terms);
        localizer.apply(&next, &terms).unwrap();
    }
    let applied = fs::read(&path).unwrap();
    fs::write(&path, b"changed by another application").unwrap();
    assert!(localizer.scan().is_err());
    assert!(localizer.restore().is_err());
    assert_eq!(fs::read(&path).unwrap(), b"changed by another application");
    fs::write(&path, applied).unwrap();
    assert_eq!(localizer.restore().unwrap(), 3);
    assert_eq!(fs::read(path).unwrap(), original);
    assert!(!tmp.path().join("ext").join(OVERLAY).exists());
}

#[cfg(windows)]
#[test]
fn locked_page_undoes_new_overlay_and_retains_the_previous_transaction() {
    use std::os::windows::fs::OpenOptionsExt;
    let tmp = tempfile::tempdir().unwrap();
    let localizer = panel(tmp.path());
    let ext = tmp.path().join("ext");
    let previous = Translations::from([("Apply".into(), "应用".into())]);
    let next = Translations::from([("Apply".into(), "执行".into())]);
    localizer
        .apply(&localizer.scan().unwrap(), &previous)
        .unwrap();
    let old_overlay = fs::read(ext.join(OVERLAY)).unwrap();
    let held = fs::OpenOptions::new()
        .read(true)
        .share_mode(1)
        .open(ext.join("other.html"))
        .unwrap();
    assert!(localizer.apply(&localizer.scan().unwrap(), &next).is_err());
    drop(held);
    assert_eq!(fs::read(ext.join(OVERLAY)).unwrap(), old_overlay);
    assert!(localizer.can_restore().unwrap());
    localizer.restore().unwrap();
    assert!(!ext.join(OVERLAY).exists());
}
