use std::{env, fs, path::PathBuf, process::ExitCode};

use aelocalizer_popup_fault::run_all;

fn main() -> ExitCode {
    let mut out = None;
    let mut work = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("target")
        .join("fault-state");
    let mut args = env::args().skip(1);
    while let Some(flag) = args.next() {
        if matches!(flag.as_str(), "--help" | "-h") {
            println!("usage: aelocalizer-popup-fault [--work <dir>] [--out <report.json>]");
            return ExitCode::SUCCESS;
        }
        match (flag.as_str(), args.next()) {
            ("--out", Some(path)) => out = Some(PathBuf::from(path)),
            ("--work", Some(path)) => work = PathBuf::from(path),
            _ => {
                eprintln!("unknown or incomplete argument: {flag}");
                return ExitCode::from(2);
            }
        }
    }
    let report = run_all(&work);
    let text = match serde_json::to_string_pretty(&report) {
        Ok(text) => text,
        Err(error) => {
            eprintln!("serialize failed: {error}");
            return ExitCode::FAILURE;
        }
    };
    if let Some(path) = out {
        if let Some(parent) = path.parent()
            && let Err(error) = fs::create_dir_all(parent)
        {
            eprintln!("create output directory failed: {error}");
            return ExitCode::FAILURE;
        }
        if let Err(error) = fs::write(&path, &text) {
            eprintln!("write {} failed: {error}", path.display());
            return ExitCode::FAILURE;
        }
    }
    println!("{text}");
    if report.failures.is_empty() {
        ExitCode::SUCCESS
    } else {
        ExitCode::FAILURE
    }
}
