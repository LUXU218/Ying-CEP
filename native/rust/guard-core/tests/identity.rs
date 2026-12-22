use aelocalizer_guard_core::identity::{
    HostGone, HostIdentity, HostProbe, HostStatus, ProductionProbe, normalize_image, parse_ctime,
    process_identity, validate_production_host,
};
use serde_json::json;

#[test]
fn current_process_identity_is_real() {
    let identity = process_identity(std::process::id())
        .expect("current process must exist")
        .expect("identity must be readable");
    assert_eq!(identity.pid, std::process::id());
    assert!(identity.ctime > 0);
    assert!(identity.image.ends_with(".exe"));
    assert!(!identity.image.contains('/'));
}

#[test]
fn zero_and_invalid_pids_are_definitively_gone() {
    assert_eq!(process_identity(0), Err(HostGone));
    assert!(
        validate_production_host(&json!({
            "pid": 0,
            "ctime": 1,
            "image": "C:\\AE\\AfterFX.exe"
        }))
        .is_none()
    );
}

#[test]
fn ctime_protocol_matches_python_rules() {
    assert_eq!(parse_ctime(Some(&json!(123))), 123);
    assert_eq!(
        parse_ctime(Some(&json!("0011223344556677"))),
        0x0011223344556677
    );
    assert_eq!(parse_ctime(Some(&json!("12345"))), 12345);
    assert_eq!(parse_ctime(Some(&json!("ff"))), 255);
    assert_eq!(parse_ctime(Some(&json!("xyz"))), 0);
    assert_eq!(parse_ctime(Some(&json!(1.0))), 0);
    assert_eq!(parse_ctime(None), 0);
}

#[test]
fn image_normalization_is_absolute_lowercase_windows_path() {
    assert_eq!(normalize_image("C:/QA/AfterFX.exe"), r"c:\qa\afterfx.exe");
    assert!(normalize_image("AfterFX.exe").ends_with(r"\afterfx.exe"));
}

#[test]
fn production_probe_requires_afterfx_and_exact_identity() {
    let current = process_identity(std::process::id()).unwrap().unwrap();
    assert!(
        validate_production_host(&json!({
            "pid": current.pid,
            "ctime": current.ctime,
            "image": current.image,
        }))
        .is_none()
    );

    let probe = ProductionProbe;
    assert_eq!(probe.status(&current), HostStatus::Alive);
    let wrong_time = HostIdentity {
        ctime: current.ctime.wrapping_add(1),
        ..current.clone()
    };
    assert_eq!(probe.status(&wrong_time), HostStatus::Dead);
}
