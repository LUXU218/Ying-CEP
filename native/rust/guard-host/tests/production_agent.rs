use std::{
    collections::BTreeMap,
    env,
    io::{BufRead, BufReader},
    path::{Path, PathBuf},
    process::{Child, Command, Stdio},
};

use aelocalizer_frida_host::{Host, HostConfig};
use aelocalizer_frida_language::{Agent, FridaLanguage, LanguageConfig, LanguageTarget, Mapping};
use aelocalizer_guard_profile::{derive_production, render_agent};
use serde_json::{Value, json};

struct HostProcess {
    child: Child,
    pid: u32,
}

impl Drop for HostProcess {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

fn support_dir() -> PathBuf {
    env::var_os("AELOC_AE_SUPPORT_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(|| {
            PathBuf::from(r"C:\Program Files\Adobe\Adobe After Effects 2024\Support Files")
        })
}

fn spawn_host(support: &Path) -> HostProcess {
    let script = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/ae_dll_host.py");
    let mut child = Command::new("py")
        .arg("-3")
        .arg(script)
        .arg(support)
        .stdout(Stdio::piped())
        .stderr(Stdio::inherit())
        .spawn()
        .expect("spawn python DLL host");
    let stdout = child.stdout.take().expect("host stdout");
    let mut reader = BufReader::new(stdout);
    let mut line = String::new();
    reader.read_line(&mut line).expect("host ready line");
    let fields: Vec<&str> = line.split_whitespace().collect();
    assert_eq!(fields.first(), Some(&"READY"), "host output: {line:?}");
    let pid = fields
        .get(1)
        .and_then(|value| value.parse::<u32>().ok())
        .expect("host pid");
    // Keep the pipe open for the lifetime of the host.
    drop(reader);
    HostProcess { child, pid }
}

#[test]
fn production_agent_loads_against_mapped_ae_dlls() {
    if env::var_os("AELOC_AE_PRODUCTION_LOAD").is_none() {
        eprintln!("skip: set AELOC_AE_PRODUCTION_LOAD=1 to run the DLL-host load test");
        return;
    }
    let support = support_dir();
    let afterfxlib = support.join("AfterFXLib.dll");
    let dvaui = support.join("dvaui.dll");
    assert!(afterfxlib.is_file(), "missing {}", afterfxlib.display());
    assert!(dvaui.is_file(), "missing {}", dvaui.display());
    let host = spawn_host(&support);

    let profiles = derive_production(&afterfxlib, &dvaui).expect("derive production profiles");
    assert!(profiles.popup["supplemental"].as_bool().unwrap_or(false));
    let mut mapping = serde_json::Map::new();
    mapping.insert("Example".to_owned(), json!("示例"));
    let mut source = render_agent(&profiles, &mapping).expect("render production agent");
    source.push('\n');
    source.push_str(aelocalizer_popup_session::POPUP_AGENT_EXTENSION);
    assert!(source.contains("rpc.exports"));
    assert!(!source.contains("__PRE_RVA__"));

    let agent = Agent::from_source("aeloc-production-load-test", source.clone());
    let settings = LanguageConfig {
        ready_timeout: std::time::Duration::from_secs(30),
        rpc_timeout: std::time::Duration::from_secs(10),
        close_timeout: std::time::Duration::from_secs(10),
        ..LanguageConfig::default()
    };
    let mut language = FridaLanguage::with_agent(agent, settings);
    let mapping: Mapping = mapping.into_iter().collect::<BTreeMap<String, Value>>();
    let target = LanguageTarget::new(host.pid, 0, "mapped-ae-dll-host");
    let outcome = language.apply(false, &target, 1, &mapping);

    let diagnostics = language.diagnostics();
    println!("{}", serde_json::to_string_pretty(&diagnostics).unwrap());
    assert!(
        outcome.ready,
        "production agent not ready: {} / {}",
        outcome.error, diagnostics["draw_error"]
    );
    assert_eq!(diagnostics["draw"]["pre_hooked"], json!(true));
    assert_eq!(diagnostics["draw"]["post_hooked"], json!(true));
    assert_eq!(diagnostics["draw"]["call_intact"], json!(true));
    assert_eq!(diagnostics["draw"]["phase"], json!("ready"));
    assert_eq!(diagnostics["draw"]["map_count"], json!(1));
    assert_eq!(diagnostics["draw"]["popup_enabled"], json!(true));
    let observed = language.observe();
    assert!(observed.is_object(), "observe must return an object");

    let handle = language.rpc_handle().expect("shared RPC handle");
    let ping = handle
        .rpc("aelocPopupPing", &[], std::time::Duration::from_secs(5))
        .expect("popup extension ping");
    assert_eq!(ping["ok"], json!(true));
    assert_eq!(ping["protocol"], json!(1));

    let mut updated = mapping.clone();
    updated.insert("Radius".to_owned(), json!("半径"));
    let refreshed = language.refresh(false, 2, &updated);
    assert!(
        refreshed.ready,
        "setmap refresh failed: {}",
        refreshed.error
    );
    let diagnostics = language.diagnostics();
    assert_eq!(diagnostics["draw"]["map_count"], json!(2));
    assert_eq!(diagnostics["draw"]["map_seq"], json!(2));

    let enabled = language.refresh(true, 3, &updated);
    assert!(enabled.ready, "mode(on) failed: {}", enabled.error);
    let diagnostics = language.diagnostics();
    assert_eq!(diagnostics["draw"]["on"], json!(true));
    let disabled = language.refresh(false, 4, &updated);
    assert!(disabled.ready, "mode(off) failed: {}", disabled.error);

    let close = language.close();
    assert!(close.released, "language session did not release");
    assert!(!handle.is_open(), "shared RPC handle outlived its session");
    assert!(
        handle
            .rpc("aelocPopupPing", &[], std::time::Duration::from_secs(1))
            .is_err(),
        "closed session must reject auxiliary RPC"
    );

    // Production RPC parameter/exception path through the same host transport.
    let direct = Host::spawn(HostConfig {
        command_timeout: std::time::Duration::from_secs(10),
        shutdown_timeout: std::time::Duration::from_secs(10),
        ..HostConfig::default()
    })
    .expect("spawn direct host");
    direct
        .wait_ready(std::time::Duration::from_secs(20))
        .unwrap();
    direct.attach(host.pid).unwrap();
    direct
        .load_script(source, "production-rpc-test".to_owned())
        .unwrap();
    assert_eq!(
        direct
            .rpc("ready", &[], std::time::Duration::from_secs(10))
            .unwrap(),
        json!(true)
    );
    assert_eq!(
        direct
            .rpc(
                "mode",
                &[json!(true), json!(3)],
                std::time::Duration::from_secs(5)
            )
            .unwrap(),
        json!(true)
    );
    assert_eq!(
        direct
            .rpc(
                "mode",
                &[json!(true), json!("not-a-number")],
                std::time::Duration::from_secs(5)
            )
            .unwrap(),
        json!(false)
    );
    let error = direct
        .rpc(
            "aeloc_missing_method",
            &[],
            std::time::Duration::from_secs(5),
        )
        .expect_err("unknown RPC method must fail");
    assert!(
        !error.to_string().is_empty(),
        "unknown RPC method returned an empty error"
    );
    direct.shutdown().unwrap();
}
