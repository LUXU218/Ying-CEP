use std::{env, error::Error, fs, path::PathBuf, process::ExitCode};

use aelocalizer_popup_write::{
    CommonOptions, run_check, run_cycles, run_off, run_on,
};

fn main() -> ExitCode {
    match run() {
        Ok(()) => ExitCode::SUCCESS,
        Err(error) => {
            eprintln!("{error}");
            ExitCode::FAILURE
        }
    }
}

fn run() -> Result<(), Box<dyn Error>> {
    let mut args = env::args().skip(1);
    let command = args.next().unwrap_or_default();
    if matches!(command.as_str(), "" | "--help" | "-h") {
        print_help();
        return Ok(());
    }
    if !matches!(command.as_str(), "check" | "on" | "off" | "cycle") {
        return Err(format!("未知命令: {command}").into());
    }
    let mut pid = env::var("AELOC_AE_PID").ok();
    let mut cycles = 3;
    let mut options = CommonOptions {
        pid: 0,
        data_root: env::var_os("AELOC_DATA_ROOT").unwrap_or_default().into(),
        dict_dir: env::var_os("AELOC_ENGINE_DICT").unwrap_or_default().into(),
        address: 0,
        effect: "CC Light Burst 2.5".into(),
        parameter: "CC Light Burst 2.5-0004".into(),
        expect_text: None,
        plan: None,
        state_path: PathBuf::new(),
        out: None,
    };
    while let Some(flag) = args.next() {
        let value = args.next().ok_or_else(|| format!("{flag} 缺少参数"))?;
        match flag.as_str() {
            "--pid" => pid = Some(value),
            "--data-root" => options.data_root = value.into(),
            "--dict" => options.dict_dir = value.into(),
            "--address" => {
                options.address = match value.strip_prefix("0x").or_else(|| value.strip_prefix("0X")) {
                    Some(hex) => u64::from_str_radix(hex, 16),
                    None => value.parse(),
                }.map_err(|_| format!("无效地址: {value}"))?;
            }
            "--effect" => options.effect = value,
            "--parameter" => options.parameter = value,
            "--expect-text" => options.expect_text = Some(value),
            "--plan" => options.plan = Some(value.into()),
            "--state" => options.state_path = value.into(),
            "--out" => options.out = Some(value.into()),
            "--cycles" => cycles = value.parse().map_err(|_| "无效 --cycles")?,
            other => return Err(format!("未知参数: {other}").into()),
        }
    }
    options.pid = pid.ok_or("缺少 --pid 或 AELOC_AE_PID")?.parse().map_err(|_| "无效 --pid")?;
    if options.pid == 0 { return Err("无效 --pid".into()) }
    if options.data_root.as_os_str().is_empty() { return Err("缺少 --data-root 或 AELOC_DATA_ROOT".into()) }
    if options.dict_dir.as_os_str().is_empty() { return Err("缺少 --dict 或 AELOC_ENGINE_DICT".into()) }
    if options.address == 0 { return Err("缺少 --address".into()) }
    if command != "check" {
        if options.state_path.as_os_str().is_empty() { return Err("on/off/cycle 必须提供 --state".into()) }
        if let Some(parent) = options.state_path.parent() { fs::create_dir_all(parent)? }
    }
    let text = match command.as_str() {
        "check" => serde_json::to_string_pretty(&run_check(&options)?)?,
        "on" => serde_json::to_string_pretty(&run_on(&options)?)?,
        "off" => serde_json::to_string_pretty(&run_off(&options)?)?,
        "cycle" => serde_json::to_string_pretty(&run_cycles(&options, cycles)?)?,
        _ => unreachable!(),
    };
    if let Some(path) = options.out {
        if let Some(parent) = path.parent() { fs::create_dir_all(parent)? }
        fs::write(path, &text)?;
    }
    println!("{text}");
    Ok(())
}

fn print_help() {
    println!(
        "usage: aelocalizer-popup-write <check|on|off|cycle> --pid <AE_PID> --data-root <profile-dir> --dict <engine_dict> --address <0xADDR> --state <state.json> [--effect ...] [--parameter ...] [--expect-text ...] [--plan plan.json] [--out report.json] [--cycles 3]"
    );
}
