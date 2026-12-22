#![cfg_attr(windows, windows_subsystem = "windows")]

use std::{env, path::Path, process::ExitCode};

fn main() -> ExitCode {
    let mut arguments = env::args_os().skip(1);
    let Some(pid) = arguments
        .next()
        .and_then(|pid| pid.to_str()?.parse::<u32>().ok())
    else {
        return ExitCode::FAILURE;
    };
    let (Some(stage), Some(target), Some(log)) =
        (arguments.next(), arguments.next(), arguments.next())
    else {
        return ExitCode::FAILURE;
    };
    let workbench_pid = match arguments.next() {
        None => None,
        Some(value) => match value.to_str().and_then(|pid| pid.parse::<u32>().ok()) {
            Some(pid) => Some(pid),
            None => return ExitCode::FAILURE,
        },
    };
    if arguments.next().is_some() {
        return ExitCode::FAILURE;
    }

    match aelocalizer_platform::updater::run_install_helper_with_workbench(
        pid,
        Path::new(&stage),
        Path::new(&target),
        Path::new(&log),
        workbench_pid,
    ) {
        Ok(()) => ExitCode::SUCCESS,
        Err(_) => ExitCode::FAILURE,
    }
}
