//! Real-AE D3 activity probe.
//!
//! The production agent is rendered unchanged and a test-only read-only
//! observer is appended. The observer hooks the same TDB getters as the
//! Python activity profile, sends popup stream addresses, and never enables
//! translation (`mode=off`). A separate PostMessage helper opens one Burst
//! dropdown in the existing QA project without saving it.

#![cfg(all(windows, target_env = "msvc"))]

use std::{
    collections::BTreeMap,
    env, fs,
    path::{Path, PathBuf},
    process::Command,
    thread,
    time::{Duration, Instant},
};

use aelocalizer_frida_language::{Agent, FridaLanguage, LanguageConfig, LanguageTarget};
use aelocalizer_guard_core::identity::process_identity;
use aelocalizer_guard_profile::{derive_production, popup_profile, render_agent};
use aelocalizer_popup_scan::{DiscoveryOptions, DiscoveryState, discover};
use serde_json::{Map, Value, json};

fn required_env(name: &str) -> Option<String> {
    env::var(name).ok().filter(|value| !value.is_empty())
}

fn observer_source(vt_rva: u64) -> String {
    format!(
        r#"
(function () {{
  try {{
    function findModule(name) {{
      var found = Process.findModuleByName(name);
      if (found) return found;
      var modules = Process.enumerateModules();
      for (var i = 0; i < modules.length; i++) {{
        if (modules[i].name.toLowerCase() === name.toLowerCase()) return modules[i];
      }}
      return null;
    }}
    var tdb = findModule('TDB.dll');
    var flt = findModule('FLT.dll');
    if (!tdb || !flt) throw new Error('module missing');
    var vt = flt.base.add({vt_rva:#x});
    var field = 0x70;
    var seen = {{}}, count = 0, queue = [], scheduled = false;
    function enter(args) {{
      try {{
        var stream = args[0];
        if (!stream.readPointer().equals(vt)) return;
        var owner = stream.add(32).readPointer();
        var definition = stream.add(field).readPointer();
        if (owner.isNull() || definition.isNull()) return;
        var key = stream.toString() + ':' + owner + ':' + definition;
        if (seen[key] || queue.length >= 64) return;
        if (count >= 4096) {{ seen = {{}}; count = 0; }}
        seen[key] = true;
        count += 1;
        queue.push(stream.toString());
        if (scheduled) return;
        scheduled = true;
        setImmediate(function () {{
          var batch = queue;
          queue = [];
          scheduled = false;
          if (batch.length) send({{probe: 'd3-readonly-activity', popup_streams: batch}});
        }});
      }} catch (e) {{}}
    }}
    var attached = 0;
    var names = [
      '?GetParamDef@TDB_StreamBase@@QEBAPEBUPF_ParamDef@@XZ',
      '?GetParamDef@TDB_StreamBase@@QEAAPEAUPF_ParamDef@@XZ'
    ];
    names.forEach(function (name) {{
      try {{
        var addr = tdb.getExportByName(name);
        if (addr) {{
          Interceptor.attach(addr, {{onEnter: enter}});
          attached += 1;
        }}
      }} catch (e) {{}}
    }});
    send({{probe: 'd3-observer-ready', attached: attached}});
  }} catch (e) {{
    send({{probe: 'd3-observer-error', error: String(e)}});
  }}
}})();
"#
    )
}

#[test]
fn real_ae_off_mode_activity_streams_reach_discovery() {
    let Some(pid) = env::var("AELOC_AE_PID")
        .ok()
        .and_then(|value| value.parse::<u32>().ok())
    else {
        eprintln!("skip: set AELOC_AE_PID");
        return;
    };
    if required_env("AELOC_D3_UI").as_deref() != Some("1") {
        eprintln!("skip: set AELOC_D3_UI=1 to open one temporary AE dropdown");
        return;
    }
    let Some(ui_script) = required_env("AELOC_D3_UI_SCRIPT") else {
        eprintln!("skip: AELOC_D3_UI_SCRIPT is not set");
        return;
    };
    let Some(ui_out) = required_env("AELOC_D3_UI_OUT") else {
        eprintln!("skip: AELOC_D3_UI_OUT is not set");
        return;
    };
    let Some(data_root) = required_env("AELOC_DATA_ROOT") else {
        eprintln!("skip: AELOC_DATA_ROOT is not set");
        return;
    };
    let identity = process_identity(pid)
        .expect("query AE identity")
        .expect("AE process must be alive");
    assert!(
        identity.image.to_ascii_lowercase().ends_with("afterfx.exe"),
        "target is not AfterFX.exe: {}",
        identity.image
    );
    let support = Path::new(&identity.image)
        .parent()
        .expect("AE image directory");
    let profiles = derive_production(&support.join("AfterFXLib.dll"), &support.join("dvaui.dll"))
        .expect("derive production profiles");
    let popup =
        popup_profile(&support.join("flt.dll"), None, false).expect("derive popup vtable profile");
    let vt_rva = popup["vt_rva"].as_u64().expect("popup vt rva");
    let mut source = render_agent(&profiles, &Map::new()).expect("render production agent");
    source.push_str(&observer_source(vt_rva));

    let target = LanguageTarget::new(pid, identity.ctime, identity.image.clone());
    let mapping = BTreeMap::<String, Value>::new();
    let mut language = FridaLanguage::with_agent(
        Agent::from_source("aeloc-production-d3-observer", source),
        LanguageConfig::default(),
    );
    let started = language.apply(false, &target, 1, &mapping);
    assert!(
        started.ready,
        "production agent + observer not ready: {}",
        started.error
    );
    assert_eq!(language.diagnostics()["draw"]["on"], json!(false));
    let streams_before = language.popup_streams();
    assert!(
        streams_before.is_empty(),
        "streams appeared before menu activity: {streams_before:?}"
    );
    thread::sleep(Duration::from_millis(800));

    let ui_started = Instant::now();
    let child = Command::new("py")
        .args(["-3", &ui_script, "d3-activity", &ui_out])
        .env("PYTHONIOENCODING", "utf-8")
        .output()
        .expect("run AE UI activity helper");
    let ui_elapsed = ui_started.elapsed();
    if !child.status.success() {
        let _ = language.close();
        panic!(
            "AE UI activity helper failed: status={:?}\nstdout={}\nstderr={}",
            child.status,
            String::from_utf8_lossy(&child.stdout),
            String::from_utf8_lossy(&child.stderr)
        );
    }
    let menu: Value =
        serde_json::from_str(&fs::read_to_string(&ui_out).expect("read AE UI activity evidence"))
            .expect("parse AE UI activity evidence");
    assert!(
        menu["menu"]["menuCount"].as_u64().unwrap_or(0) > 0,
        "Burst menu did not open: {menu}"
    );

    let mut streams = Vec::new();
    let mut refreshes = 0usize;
    for index in 0..40 {
        let outcome = language.refresh(false, 2 + index, &mapping);
        refreshes += 1;
        if !outcome.ready {
            let _ = language.close();
            panic!(
                "language refresh after real activity failed: {}",
                outcome.error
            );
        }
        streams = language.popup_streams();
        if !streams.is_empty() {
            break;
        }
        thread::sleep(Duration::from_millis(100));
    }
    let diagnostics = language.diagnostics();
    assert!(
        !streams.is_empty(),
        "no real popup streams observed; diagnostics={diagnostics}"
    );
    assert!(streams.iter().all(|address| *address % 8 == 0));

    let discovery_started = Instant::now();
    let options = DiscoveryOptions {
        deadline: Some(Instant::now() + Duration::from_millis(1000)),
        rescan_interval: Duration::from_secs(5),
        visible_streams: streams.clone(),
        ..DiscoveryOptions::default()
    };
    let mut discovery = DiscoveryState::new();
    let discovered = discover(
        pid,
        PathBuf::from(&data_root).as_path(),
        &mut discovery,
        &options,
    )
    .expect("real activity stream discovery");
    let discovery_elapsed = discovery_started.elapsed();
    let visible_rows = discovered
        .rows
        .iter()
        .filter(|row| discovered.visible_roots.contains(&row.parent))
        .count();
    assert!(
        !discovered.visible_roots.is_empty(),
        "real streams did not resolve to any visible root"
    );
    assert!(
        visible_rows > 0,
        "real visible roots produced no ownership rows"
    );

    let report = json!({
        "schema": "aeloc-e3.7d-d3-live-activity/1",
        "pid": pid,
        "identity": {
            "ctime": identity.ctime,
            "image": identity.image,
        },
        "modeOff": diagnostics["draw"]["on"] == json!(false),
        "agent": diagnostics["draw"]["agent"],
        "fridaVersion": diagnostics["draw"]["frida_version"],
        "messages": diagnostics["draw"]["messages"],
        "streamsBefore": streams_before.iter().map(|address| format!("{address:#x}")).collect::<Vec<_>>(),
        "streams": streams.iter().map(|address| format!("{address:#x}")).collect::<Vec<_>>(),
        "streamCount": streams.len(),
        "refreshes": refreshes,
        "ui": {
            "elapsedMillis": ui_elapsed.as_millis(),
            "menuCount": menu["menu"]["menuCount"],
            "menuFiles": menu["menu"]["menus"],
            "burstValues": menu["values"].get("layers").cloned().unwrap_or(Value::Null),
            "project": menu["values"].get("project").cloned().unwrap_or(Value::Null),
            "comp": menu["values"].get("comp").cloned().unwrap_or(Value::Null),
        },
        "discovery": {
            "elapsedMillis": discovery_elapsed.as_millis(),
            "pending": discovered.pending,
            "regionsScanned": discovered.regions_scanned,
            "regionsTotal": discovered.regions_total,
            "parades": discovered.parades_found,
            "roots": discovered.roots_found,
            "rows": discovered.rows_found,
            "visibleRoots": discovered.visible_roots.len(),
            "visibleRows": visible_rows,
            "visibleRootAddresses": discovered.visible_roots.iter().map(|address| format!("{address:#x}")).collect::<Vec<_>>(),
        },
    });
    let report_path = required_env("AELOC_D3_ACTIVITY_OUT")
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from(&ui_out).with_file_name("activity-report.json"));
    if let Some(parent) = report_path.parent() {
        fs::create_dir_all(parent).expect("create activity evidence directory");
    }
    fs::write(&report_path, serde_json::to_string_pretty(&report).unwrap())
        .expect("write activity evidence");
    println!("{}", serde_json::to_string_pretty(&report).unwrap());
    assert!(
        language.close().released,
        "activity session did not release"
    );
    assert!(
        process_identity(pid).unwrap().is_some(),
        "AE exited during activity probe"
    );
}
