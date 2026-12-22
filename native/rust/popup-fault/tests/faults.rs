use std::{fs, path::PathBuf};

use aelocalizer_popup_fault::run_all;

#[test]
fn all_fault_scenarios_pass_on_isolated_buffer() {
    let root = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("target")
        .join("fault-tests")
        .join(format!("run-{}", std::process::id()));
    let _ = fs::remove_dir_all(&root);
    fs::create_dir_all(&root).unwrap();
    let report = run_all(&root);
    assert!(report.failures.is_empty(), "{:?}", report.failures);
    assert_eq!(report.scenarios.len(), 10);
    for scenario in &report.scenarios {
        assert!(
            scenario.passed,
            "{}: {:?}",
            scenario.name, scenario.failed_checks
        );
        assert_ne!(
            scenario.state_phase, "on",
            "{} left state on",
            scenario.name
        );
    }
    let _ = fs::remove_dir_all(&root);
}
