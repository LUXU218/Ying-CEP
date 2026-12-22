use std::{env, error::Error, fs, path::PathBuf, process::ExitCode};

use aelocalizer_popup_scan::scan;

fn main() -> ExitCode {
    let mut pid = env::var("AELOC_AE_PID").ok();
    let mut data_root = env::var_os("AELOC_DATA_ROOT").map_or_else(|| PathBuf::from("."), PathBuf::from);
    let mut out = None;
    let mut args = env::args().skip(1);
    while let Some(flag) = args.next() {
        if matches!(flag.as_str(), "--help" | "-h") {
            println!("usage: aelocalizer-popup-scan --pid <AE_PID> --data-root <profile-dir> [--out <json>]");
            return ExitCode::SUCCESS;
        }
        match (flag.as_str(), args.next()) {
            ("--pid", Some(value)) => pid = Some(value),
            ("--data-root", Some(value)) => data_root = value.into(),
            ("--out", Some(value)) => out = Some(PathBuf::from(value)),
            _ => {
                eprintln!("unknown or incomplete argument: {flag}");
                return ExitCode::from(2);
            }
        }
    }
    let Some(pid) = pid.and_then(|n| n.parse().ok()).filter(|&n| n != 0) else {
        eprintln!("missing or invalid --pid or AELOC_AE_PID");
        return ExitCode::from(2);
    };
    match run(pid, data_root, out) {
        Ok(()) => ExitCode::SUCCESS,
        Err(error) => {
            eprintln!("scan failed: {error}");
            ExitCode::FAILURE
        }
    }
}

fn run(pid: u32, data_root: PathBuf, out: Option<PathBuf>) -> Result<(), Box<dyn Error>> {
    let result = scan(pid, &data_root)?;
    let text = serde_json::to_string_pretty(&result)?;
    if let Some(path) = out {
        if let Some(parent) = path.parent() { fs::create_dir_all(parent)? }
        fs::write(&path, text)?;
        let stats = &result.diagnostics;
        println!("{}", serde_json::json!({
            "out": path, "pid": result.pid, "records": result.records.len(),
            "rows": stats.rows, "parades": stats.parades, "roots": stats.roots,
        }));
    } else {
        println!("{text}");
    }
    Ok(())
}
