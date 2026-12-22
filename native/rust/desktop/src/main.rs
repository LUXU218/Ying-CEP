use std::{
    env,
    io::{self, BufRead, Read, Write},
    process::ExitCode,
    sync::mpsc,
    thread,
    time::Duration,
};

use aelocalizer_desktop::{Command, Workbench, execute_into};
use aelocalizer_platform::updater;
use serde_json::json;

const USAGE: &str = "用法：AeLocalizerService [--self-check | --command <JSON> | --serve [--ui-pid <PID> | --cep-host <完整构建号>]]";
const MAX_COMMAND_BYTES: usize = 8 * 1024 * 1024;
const SHUTDOWN_TIMEOUT: Duration = Duration::from_secs(60);

fn main() -> ExitCode {
    let args: Vec<_> = env::args_os().skip(1).collect();
    match args.as_slice() {
        [mode] if mode == "--self-check" => self_check(&mut local_workbench()),
        [mode, line] if mode == "--command" => match line.to_str() {
            Some(line) => run_once(&mut local_workbench(), line),
            None => command_error("命令应为 UTF-8 文本"),
        },
        [mode] if mode == "--serve" => serve(local_workbench()),
        [mode, flag, pid] if mode == "--serve" && flag == "--ui-pid" => {
            let Some(pid) = pid.to_str().and_then(|pid| pid.parse::<u32>().ok()) else {
                return usage();
            };
            match Workbench::for_workbench_process(pid) {
                Ok(app) => serve(app),
                Err(error) => {
                    eprintln!("{error}");
                    ExitCode::FAILURE
                }
            }
        }
        [mode, flag, build] if mode == "--serve" && flag == "--cep-host" => {
            let Some(build) = build.to_str() else { return usage(); };
            match Workbench::for_cep_host(build) {
                Ok(app) => serve(app),
                Err(error) => command_error(&error.to_string()),
            }
        }
        [flag] if matches!(flag.to_str(), Some("--help" | "-h")) => {
            write_exit_code(USAGE.as_bytes(), true)
        }
        _ => usage(),
    }
}

fn local_workbench() -> Workbench {
    Workbench::local(aelocalizer_platform::settings::data_root())
}

fn usage() -> ExitCode {
    eprintln!("{USAGE}");
    ExitCode::from(2)
}

fn write_line(stdout: &mut impl Write, bytes: &[u8]) -> io::Result<()> {
    stdout.write_all(bytes)?;
    stdout.write_all(b"\n")?;
    stdout.flush()
}

fn write_exit_code(line: &[u8], success: bool) -> ExitCode {
    match write_line(&mut io::stdout().lock(), line) {
        Ok(()) if success => ExitCode::SUCCESS,
        Ok(()) => ExitCode::FAILURE,
        Err(error) => {
            eprintln!("写入服务响应失败：{error}");
            ExitCode::FAILURE
        }
    }
}

fn command_error(message: &str) -> ExitCode {
    let response = json!({ "ok": false, "error": message });
    write_exit_code(response.to_string().as_bytes(), false)
}

fn run_once(app: &mut Workbench, line: &str) -> ExitCode {
    let mut reply = Vec::new();
    let success = execute_into(app, line, &mut reply);
    write_exit_code(&reply, success)
}

fn serve(mut app: Workbench) -> ExitCode {
    let result = serve_commands(&mut app, &mut io::stdin().lock(), &mut io::stdout().lock());
    let cleanup = shutdown(app);
    if let Err(error) = cleanup {
        eprintln!("{error}");
        return ExitCode::FAILURE;
    }
    match result {
        Ok(()) => ExitCode::SUCCESS,
        Err(error) if error.kind() == io::ErrorKind::BrokenPipe => ExitCode::SUCCESS,
        Err(error) => {
            eprintln!("服务管道读取或写入失败：{error}");
            ExitCode::FAILURE
        }
    }
}

fn serve_commands(
    app: &mut Workbench,
    stdin: &mut impl BufRead,
    stdout: &mut impl Write,
) -> io::Result<()> {
    let mut bytes = Vec::new();
    let mut reply = Vec::new();
    loop {
        bytes.clear();
        let mut command = stdin.by_ref().take((MAX_COMMAND_BYTES + 1) as u64);
        if command.read_until(b'\n', &mut bytes)? == 0 {
            return Ok(());
        }
        if bytes.len() > MAX_COMMAND_BYTES && !bytes.ends_with(b"\n") {
            stdin.skip_until(b'\n')?;
            write_line(stdout, r#"{"ok":false,"error":"命令超过 8 MiB"}"#.as_bytes())?;
            continue;
        }
        let Ok(line) = std::str::from_utf8(&bytes) else {
            write_line(stdout, r#"{"ok":false,"error":"命令应为 UTF-8 文本"}"#.as_bytes())?;
            continue;
        };
        let line = line.trim();
        if line.is_empty() { continue; }
        if matches!(line, "exit" | "quit") { return Ok(()); }
        execute_into(app, line, &mut reply);
        write_line(stdout, &reply)?;
    }
}

fn shutdown(mut app: Workbench) -> Result<(), String> {
    let (send, result) = mpsc::sync_channel(1);
    thread::Builder::new().name("aelocalizer-service-shutdown".into()).spawn(move || {
        let restored = app.shutdown_service().map_err(|error| error.to_string());
        drop(app);
        let _ = send.send(restored);
    }).map_err(|error| format!("无法启动服务退出处理：{error}"))?;
    match result.recv_timeout(SHUTDOWN_TIMEOUT) {
        Ok(result) => result,
        Err(mpsc::RecvTimeoutError::Timeout) => {
            Err("服务退出等待超时，无法确认汉化引擎已恢复原文".into())
        }
        Err(mpsc::RecvTimeoutError::Disconnected) => Err("服务退出处理意外中断".into()),
    }
}

fn self_check(app: &mut Workbench) -> ExitCode {
    let report = match app.handle(Command::State) {
        Ok(state) => json!({
            "ok": true,
            "version": updater::APP_VERSION,
            "dataRoot": app.root(),
            "installs": state["installs"],
            "aeVersion": state["aeVersion"],
        }),
        Err(error) => json!({ "ok": false, "error": error.to_string() }),
    };
    write_exit_code(report.to_string().as_bytes(), report["ok"] == true)
}
