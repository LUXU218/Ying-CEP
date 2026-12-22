use std::{env, fs, path::Path};

use aelocalizer_guard_core::HostIdentity;
use aelocalizer_guard_core::mapping::Mapping as GuardMapping;
use aelocalizer_guard_host::{FridaGuardLanguage, HostConfig, LanguagePort};
use serde_json::{Value, json};

fn identity(image: &Path) -> HostIdentity {
    HostIdentity {
        pid: 0,
        ctime: 0,
        image: image.to_string_lossy().into_owned(),
    }
}

#[test]
fn missing_afterfxlib_fails_closed_without_attach() {
    if env::var_os("AELOC_LANGUAGE_AGENT").is_some() {
        eprintln!("skip: AELOC_LANGUAGE_AGENT overrides the production factory");
        return;
    }
    let root = tempfile::tempdir().expect("temp root");
    let support = root.path().join("Support Files");
    fs::create_dir_all(&support).unwrap();
    let image = support.join("AfterFX.exe");
    fs::write(&image, b"not a real pe").unwrap();

    let config = HostConfig::new(root.path().join("data"), None);
    let mut language = FridaGuardLanguage::production(&config);
    let mapping = GuardMapping::new();
    let outcome = language.apply("off", &identity(&image), 1, &mapping);

    assert!(!outcome.ready, "missing AfterFXLib must not become ready");
    assert!(
        outcome
            .error
            .contains("production-profile-afterfxlib-missing"),
        "unexpected error: {}",
        outcome.error
    );
    let diagnostics = language.diagnostics();
    assert_eq!(diagnostics["draw"]["phase"], json!("failed"));
    assert_eq!(diagnostics["draw"]["agent"], json!(""));
    assert_eq!(diagnostics["identity"]["target"], Value::Null);
    assert!(language.close(), "failed session must release");
}

#[test]
fn invalid_afterfxlib_fails_closed_without_attach() {
    if env::var_os("AELOC_LANGUAGE_AGENT").is_some() {
        eprintln!("skip: AELOC_LANGUAGE_AGENT overrides the production factory");
        return;
    }
    let root = tempfile::tempdir().expect("temp root");
    let support = root.path().join("Support Files");
    fs::create_dir_all(&support).unwrap();
    let image = support.join("AfterFX.exe");
    fs::write(&image, b"not a real pe").unwrap();
    fs::write(support.join("AfterFXLib.dll"), b"not a real PE image").unwrap();

    let config = HostConfig::new(root.path().join("data"), None);
    let mut language = FridaGuardLanguage::production(&config);
    let mut mapping = GuardMapping::new();
    mapping.insert("Example".to_owned(), json!("示例"));
    let outcome = language.apply("off", &identity(&image), 1, &mapping);

    assert!(!outcome.ready, "invalid AfterFXLib must not become ready");
    assert!(
        outcome.error.contains("production-profile:"),
        "unexpected error: {}",
        outcome.error
    );
    assert!(
        !outcome.error.contains("language-attach"),
        "profile failure must happen before attach: {}",
        outcome.error
    );
    let diagnostics = language.diagnostics();
    assert_eq!(diagnostics["draw"]["phase"], json!("failed"));
    assert_eq!(diagnostics["draw"]["map_count"], Value::Null);
    assert_eq!(diagnostics["draw"]["on"], Value::Null);
    assert_eq!(diagnostics["identity"]["target"], Value::Null);
    assert!(language.close(), "failed session must release");
}
