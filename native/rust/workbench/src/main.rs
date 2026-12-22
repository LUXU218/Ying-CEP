#![cfg_attr(all(windows, not(debug_assertions)), windows_subsystem = "windows")]

use std::{env, process::ExitCode};

mod background;
mod clipboard;
mod controller;
mod pages;
mod picker;
mod platform;
mod rpc;

slint::include_modules!();

fn main() -> ExitCode {
    let args: Vec<_> = env::args_os().skip(1).collect();
    let flag = args.first().and_then(|arg| arg.to_str());
    let result = match flag {
        Some("--serve" | "--command" | "--self-check") => rpc::forward_cli(&args),
        None | Some("--ui" | "--from-ae-startup") => run_ui(flag == Some("--from-ae-startup")),
        _ => Err("用法：AeLocalizer [--ui | --from-ae-startup | --serve | --command <JSON> | --self-check]".into()),
    };
    match result {
        Ok(code) => ExitCode::from(code),
        Err(error) => {
            eprintln!("{error}");
            ExitCode::FAILURE
        }
    }
}

fn run_ui(automatic: bool) -> Result<u8, String> {
    slint::BackendSelector::new()
        .backend_name("winit".into())
        .renderer_name("software".into())
        .select()
        .map_err(|error| error.to_string())?;
    let ui = Workbench::new().map_err(|error| error.to_string())?;
    controller::run(ui, aelocalizer_platform::settings::data_root(), automatic)?;
    Ok(0)
}
