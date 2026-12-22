//! Real-AE proof that popup reads and writes go through the Frida agent.
//!
//! The test loads the popup extension into a real After Effects process,
//! scans all typed records, and performs one byte-identical write+restore on
//! the first record. It never changes visible text and never opens a writable
//! process handle on the Rust side.

use std::{
    env,
    path::PathBuf,
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};

use aelocalizer_frida_host::{Host, HostConfig, HostRpcHandle};
use aelocalizer_popup_scan::Process;
use aelocalizer_popup_session::{
    AgentPopupBackend, POPUP_AGENT_EXTENSION, PopupBackend, PopupRpc, SharedPopupRpc, Target,
    rpc_slot,
};
use serde_json::Value;

struct LiveRpc(HostRpcHandle);

impl PopupRpc for LiveRpc {
    fn call(&self, method: &str, args: &[Value], timeout: Duration) -> Result<Value, String> {
        self.0
            .rpc(method, args, timeout)
            .map_err(|error| error.to_string())
    }
}

static LIVE_ACTOR: Mutex<()> = Mutex::new(());

fn required(name: &str) -> Option<String> {
    env::var(name).ok().filter(|value| !value.is_empty())
}

#[test]
fn real_ae_popup_agent_read_write_restore() {
    let Some(pid) = required("AELOC_AE_PID") else {
        println!("skip: AELOC_AE_PID not set");
        return;
    };
    let Some(data_root) = required("AELOC_DATA_ROOT") else {
        println!("skip: AELOC_DATA_ROOT not set");
        return;
    };
    let _actor = LIVE_ACTOR.lock().unwrap_or_else(|error| error.into_inner());
    let pid: u32 = pid.parse().expect("pid");
    let process = Process::attach_ae(pid).expect("attach read-only");
    let target = Target {
        pid,
        creation_time: process.creation_time(),
        image: process.image().to_string_lossy().into_owned(),
    };
    drop(process);

    let host = Host::spawn(HostConfig::default()).expect("frida host");
    host.wait_ready(Duration::from_secs(15))
        .expect("frida ready");
    host.attach(pid).expect("frida attach");
    host.load_script(POPUP_AGENT_EXTENSION, "aeloc-popup-live")
        .expect("popup agent load");

    let slot = rpc_slot();
    *slot.lock().unwrap() = Some(Arc::new(LiveRpc(host.rpc_handle())) as SharedPopupRpc);
    let mut backend = AgentPopupBackend::new(target.clone(), PathBuf::from(&data_root), slot);
    let records = backend.scan(&target).expect("agent popup scan");
    assert!(!records.is_empty(), "no popup records in the QA project");
    println!(
        "agent popup scan: {} records, first={}@0x{:X}",
        records.len(),
        records[0].identity.match_name,
        records[0].identity.address
    );

    let identity = records[0].identity.clone();
    let original = records[0].original.clone();
    let capacity = records[0].original_capacity.clone();
    backend
        .write(&identity, &original, &original)
        .expect("agent byte-identical write");
    let after = backend.read(&identity).expect("agent readback");
    assert!(after.starts_with(&original), "write readback mismatch");
    backend
        .restore(&identity, Some(&original), &original, &capacity)
        .expect("agent restore");
    let restored = backend.read(&identity).expect("agent restore readback");
    assert!(restored.starts_with(&original), "restore readback mismatch");
    println!("agent popup write+restore ok: {} bytes", original.len());

    host.unload_script().expect("unload popup agent");
    host.shutdown().expect("shutdown frida host");
}

struct OneRecordChinese {
    effect: String,
    parameter: String,
    target: Vec<u8>,
}

impl aelocalizer_popup_session::Translator for OneRecordChinese {
    fn key(&self) -> String {
        "live-one-record".into()
    }

    fn translate(
        &self,
        original: &[u8],
        effect: &str,
        parameter: &str,
    ) -> Result<Vec<u8>, aelocalizer_popup_session::SessionError> {
        if effect == self.effect && parameter == self.parameter {
            Ok(self.target.clone())
        } else {
            Ok(original.to_vec())
        }
    }
}

#[test]
fn real_ae_popup_chinese_write_and_english_restore() {
    let Some(pid) = required("AELOC_AE_PID") else {
        println!("skip: AELOC_AE_PID not set");
        return;
    };
    let Some(data_root) = required("AELOC_DATA_ROOT") else {
        println!("skip: AELOC_DATA_ROOT not set");
        return;
    };
    let _actor = LIVE_ACTOR.lock().unwrap_or_else(|error| error.into_inner());
    let pid: u32 = pid.parse().expect("pid");
    let process = Process::attach_ae(pid).expect("attach read-only");
    let target = Target {
        pid,
        creation_time: process.creation_time(),
        image: process.image().to_string_lossy().into_owned(),
    };
    drop(process);

    let host = Host::spawn(HostConfig::default()).expect("frida host");
    host.wait_ready(Duration::from_secs(15))
        .expect("frida ready");
    host.attach(pid).expect("frida attach");
    host.load_script(POPUP_AGENT_EXTENSION, "aeloc-popup-live-cn")
        .expect("popup agent load");
    let slot = rpc_slot();
    *slot.lock().unwrap() = Some(Arc::new(LiveRpc(host.rpc_handle())) as SharedPopupRpc);
    println!(
        "popup agent ping: {:?}",
        host.rpc("aelocPopupPing", &[], Duration::from_secs(5))
    );

    let mut probe = AgentPopupBackend::new(target.clone(), PathBuf::from(&data_root), slot.clone());
    let started = Instant::now();
    let records = probe.scan(&target).expect("agent popup scan");
    println!(
        "probe scan: {:.2?} (agent batch {} ms)",
        started.elapsed(),
        probe.batch_ms()
    );
    let record = records
        .iter()
        .find(|record| {
            let first = record
                .original
                .split(|byte| *byte == b'|')
                .next()
                .unwrap_or_default();
            first.len() >= 4 && first.is_ascii()
        })
        .expect("no ASCII popup record with room for a GBK label");
    let identity = record.identity.clone();
    let original = record.original.clone();
    let capacity_bytes = record.original_capacity.clone();
    let mut parts = original.split(|byte| *byte == b'|');
    let first = parts.next().unwrap_or_default();
    let chinese = encoding_rs::GBK.encode("测试").0.into_owned();
    assert!(chinese.len() <= first.len());
    let mut translated = chinese;
    for part in parts {
        translated.push(b'|');
        translated.extend_from_slice(part);
    }
    assert!(translated.len() < identity.capacity as usize);
    println!(
        "live popup: {} / {} -> {} bytes",
        identity.effect_match_name,
        identity.match_name,
        translated.len()
    );
    let translator = OneRecordChinese {
        effect: identity.effect_match_name.clone(),
        parameter: identity.match_name.clone(),
        target: translated.clone(),
    };

    let temp = tempfile::tempdir().unwrap();
    let backend = AgentPopupBackend::new(target.clone(), PathBuf::from(&data_root), slot.clone());
    let reader_target = target.clone();
    let mut session = aelocalizer_popup_session::PopupSession::with_backend_and_store(
        target,
        Box::new(backend),
        Some(temp.path().to_path_buf()),
    );
    let started = Instant::now();
    let applied = session.apply_on(&translator);
    println!(
        "session apply: {:.2?} (scan+read batch {} ms)",
        started.elapsed(),
        session.diagnostics()["scan"]["batch_ms"]
    );
    let mut reader = AgentPopupBackend::new(reader_target, PathBuf::from(&data_root), slot);
    let after_write = reader.read(&identity).ok();
    let started = Instant::now();
    let restored = session.restore();
    println!("session restore: {:.2?}", started.elapsed());
    let after_restore = reader.read(&identity).ok();
    drop(reader);

    assert!(
        applied.is_ok(),
        "live popup apply failed: {:?}",
        applied.err().map(|error| error.to_string())
    );
    let after_write = after_write.expect("read after live write");
    assert!(
        after_write.starts_with(&translated),
        "live memory did not contain the Chinese bytes"
    );
    assert!(
        restored.is_ok(),
        "live popup restore failed: {:?}",
        restored.err().map(|error| error.to_string())
    );
    let after_restore = after_restore.expect("read after live restore");
    assert!(
        after_restore.starts_with(&original),
        "live memory did not return to the English baseline"
    );
    let baseline = temp.path().join("guard_runtime/popup_baseline.json");
    assert!(baseline.is_file(), "baseline was not persisted");
    assert!(capacity_bytes.len() > original.len());

    host.unload_script().expect("unload popup agent");
    host.shutdown().expect("shutdown frida host");
}
