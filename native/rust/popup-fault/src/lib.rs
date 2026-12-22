//! E3.7b-F isolated fault harness.
//!
//! The harness runs the real E3.7b write/restore state machine against a
//! 21-byte test buffer. It never opens After Effects and never writes AE
//! memory. A scripted backend injects failures before bytes, partial writes,
//! unknown/timeout results and restore failures.

#![cfg(windows)]

use std::{
    cell::RefCell,
    collections::VecDeque,
    fs,
    path::{Path, PathBuf},
};

use aelocalizer_popup_write::host::{
    MEM_COMMIT, MEM_PRIVATE, PAGE_READWRITE, Region, WriteAttempt,
};
use aelocalizer_popup_write::{
    Error as WriteError, MemoryBackend, RecordIdentity, WriteState, apply_target_with_backend,
    restore_with_backend, sha256_hex, STATE_SCHEMA,
};
use serde::Serialize;

const IDENTITY_ADDRESS: u64 = 0x1000;
const POINTER: u64 = 0x2000;
const PARENT: u64 = 0x3000;
const POPUP_VT: u64 = 0xAAA0;
const CAPACITY: usize = 21;
const ORIGINAL: &[u8] = b"Straight|Fade|Center";
const ORIGINAL_CAPACITY_HEX: &str = "53747261696768747c466164657c43656e74657200";
const ORIGINAL_CAPACITY_SHA256: &str =
    "ff0e15fc49fa6fc04bd6f98e06aea97e30faa6dd5a93a826597748016c4dc434";
const TARGET_HEX: &str = "d6b1cfdf7cbda5d2fe7cd6d0d0c4";
const TARGET_ON_CAPACITY_SHA256: &str =
    "c983c82d028369b00def3a1bcd7d3f7b5b82bd1ac6439a6bd272d8129f2c0835";
const GUID_HEX: &str = "0312b3e79220d7c28cb15e48491d7f3e";
const GUID: [u8; 16] = [
    0x03, 0x12, 0xb3, 0xe7, 0x92, 0x20, 0xd7, 0xc2, 0x8c, 0xb1, 0x5e, 0x48, 0x49, 0x1d, 0x7f, 0x3e,
];

#[derive(Clone, Copy, Debug)]
enum Fault {
    FailBefore,
    Partial(usize),
    Unknown(usize),
    Complete,
    CompleteButCorrupt,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FaultEvent {
    pub result: String,
    pub written: usize,
    pub detail: String,
    pub data_hex: String,
    pub buffer_after_hex: String,
    pub buffer_after_sha256: String,
}

struct FakeMemory {
    head: [u8; 120],
    buffer: RefCell<[u8; CAPACITY]>,
    schedule: RefCell<VecDeque<Fault>>,
    events: RefCell<Vec<FaultEvent>>,
}

impl FakeMemory {
    fn new(faults: Vec<Fault>) -> Self {
        let mut head = [0; 120];
        head[0..8].copy_from_slice(&POPUP_VT.to_le_bytes());
        head[8..24].copy_from_slice(&GUID);
        head[32..40].copy_from_slice(&PARENT.to_le_bytes());
        head[112..120].copy_from_slice(&POINTER.to_le_bytes());
        let mut buffer = [0; CAPACITY];
        buffer[..ORIGINAL.len()].copy_from_slice(ORIGINAL);
        Self {
            head,
            buffer: RefCell::new(buffer),
            schedule: RefCell::new(faults.into()),
            events: RefCell::new(Vec::new()),
        }
    }

    fn buffer_hex(&self) -> String {
        hex::encode(self.buffer.borrow().as_slice())
    }

    fn buffer_sha256(&self) -> String {
        sha256_hex(self.buffer.borrow().as_slice())
    }

    fn attempts(&self) -> usize { self.events.borrow().len() }

    fn push_fault(&self, fault: Fault) {
        self.schedule.borrow_mut().push_back(fault);
    }
}

impl MemoryBackend for FakeMemory {
    fn read(&self, address: u64, size: usize) -> Result<Vec<u8>, WriteError> {
        if address == IDENTITY_ADDRESS && size <= self.head.len() {
            return Ok(self.head[..size].to_vec());
        }
        if address == POINTER && size <= CAPACITY {
            return Ok(self.buffer.borrow()[..size].to_vec());
        }
        Err(WriteError::Message(format!(
            "fault backend refuses read at 0x{address:X} size {size}"
        )))
    }

    fn region_at(&self, address: u64) -> Option<Region> {
        (address == POINTER).then_some(Region {
            base: POINTER,
            size: 0x1000,
            state: MEM_COMMIT,
            protect: PAGE_READWRITE,
            kind: MEM_PRIVATE,
        })
    }

    fn write(&self, address: u64, data: &[u8]) -> WriteAttempt {
        if address != POINTER || data.is_empty() || data.len() > CAPACITY {
            return WriteAttempt::failed("fault backend refuses invalid write");
        }
        let fault = self.schedule.borrow_mut().pop_front().unwrap_or(Fault::Complete);
        let attempt = match fault {
            Fault::FailBefore => WriteAttempt::failed("injected failure before bytes"),
            Fault::Partial(0) => WriteAttempt::failed("injected empty partial write"),
            Fault::Partial(n) => WriteAttempt::partial(n.min(data.len()), "injected partial write then failure"),
            Fault::Unknown(n) => WriteAttempt::unknown(n.min(data.len()), "injected timeout/unknown result"),
            Fault::Complete | Fault::CompleteButCorrupt => WriteAttempt::complete(data.len()),
        };
        let mut buffer = self.buffer.borrow_mut();
        let n = attempt.written;
        buffer[..n].copy_from_slice(&data[..n]);
        if matches!(fault, Fault::CompleteButCorrupt) { buffer[n - 1] ^= 0xff }
        let event = FaultEvent {
            result: attempt.result.label().into(), written: n, detail: attempt.detail.clone(),
            data_hex: hex::encode(data), buffer_after_hex: hex::encode(*buffer),
            buffer_after_sha256: sha256_hex(&*buffer),
        };
        self.events.borrow_mut().push(event);
        attempt
    }
}

struct Env {
    backend: FakeMemory,
    state: WriteState,
    state_path: PathBuf,
    checks: Vec<String>,
    failed: Vec<String>,
}

impl Env {
    fn new(root: &Path, name: &str, faults: &[Fault]) -> Result<Self, WriteError> {
        let dir = root.join(name);
        fs::create_dir_all(&dir)?;
        let state_path = dir.join("state.json");
        let mut state = base_state();
        state.save(&state_path)?;
        Ok(Self {
            backend: FakeMemory::new(faults.to_vec()), state, state_path,
            checks: Vec::new(), failed: Vec::new(),
        })
    }

    fn on(&mut self) -> Result<(), String> {
        apply_target_with_backend(
            &self.backend,
            &self.state_path,
            &mut self.state,
            &hex::decode(TARGET_HEX).unwrap(),
        )
        .map_err(|error| error.to_string())
    }

    fn off(&mut self) -> Result<(), String> {
        restore_with_backend(&self.backend, &self.state_path, &mut self.state)
            .map_err(|error| error.to_string())
    }

    fn first_event(&self) -> Result<std::cell::Ref<'_, FaultEvent>, String> {
        std::cell::Ref::filter_map(self.backend.events.borrow(), |events| events.first())
            .map_err(|_| "missing target write".to_owned())
    }

    fn disk(&self) -> Result<WriteState, String> {
        WriteState::load(&self.state_path).map_err(|e| e.to_string())
    }

    fn check(&mut self, ok: bool, message: &str) {
        self.checks.push(format!("{}: {message}", if ok { "PASS" } else { "FAIL" }));
        if !ok { self.failed.push(message.into()) }
    }
}

fn base_state() -> WriteState {
    let target = hex::decode(TARGET_HEX).unwrap();
    WriteState {
        schema: STATE_SCHEMA.into(),
        pid: 9999,
        creation_time: 123,
        image: "fault-buffer.exe".into(),
        ae_version: "fault-buffer".into(),
        flt_sha256: "00".repeat(32),
        tdb_sha256: "00".repeat(32),
        identity: RecordIdentity {
            effect_match_name: "CC Light Burst 2.5".into(),
            match_name: "CC Light Burst 2.5-0004".into(),
            address: IDENTITY_ADDRESS,
            guid: GUID_HEX.into(),
            parent: PARENT,
            pointer: POINTER,
            offset: 0x70,
            capacity: CAPACITY as u64,
            popup_vt: POPUP_VT,
        },
        original_raw: hex::encode(ORIGINAL),
        original_text: "Straight|Fade|Center".into(),
        original_capacity: ORIGINAL_CAPACITY_HEX.into(),
        original_capacity_sha256: ORIGINAL_CAPACITY_SHA256.into(),
        target_raw: TARGET_HEX.into(),
        target_text: "直线|渐隐|中心".into(),
        target_sha256: sha256_hex(&target),
        mapping_sha256: "00".repeat(32),
        scoped_sha256: None,
        plan_sha256: None,
        phase: "armed".into(),
        cycles_completed: 0,
        last_capacity_sha256: ORIGINAL_CAPACITY_SHA256.into(),
        created_unix_ms: 0,
        updated_unix_ms: 0,
        history: Vec::new(),
    }
}

#[derive(Clone, Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ScenarioReport {
    pub name: String,
    pub passed: bool,
    pub action_error: Option<String>,
    pub state_phase: String,
    pub not_on: bool,
    pub restored_exact: bool,
    pub severe_error: bool,
    pub initial_capacity_sha256: String,
    pub final_capacity_hex: String,
    pub final_capacity_sha256: String,
    pub write_attempts: usize,
    pub events: Vec<FaultEvent>,
    pub checks: Vec<String>,
    pub failed_checks: Vec<String>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FaultReport {
    pub schema: &'static str,
    pub work_root: String,
    pub scenarios: Vec<ScenarioReport>,
    pub failures: Vec<String>,
}

type Scenario = (&'static str, &'static [Fault], fn(&mut Env) -> Result<Option<String>, String>);

fn run(root: &Path, (name, faults, exercise): Scenario) -> ScenarioReport {
    let mut env = match Env::new(root, name, faults) {
        Ok(env) => env,
        Err(error) => return failed_setup(name, error.to_string()),
    };
    let action_error = match exercise(&mut env) {
        Ok(error) => error,
        Err(error) => {
            env.failed.push(error.clone());
            Some(error)
        }
    };
    let disk = match env.disk() {
        Ok(state) => state,
        Err(error) => return failed_setup(name, error),
    };
    let final_capacity_hex = env.backend.buffer_hex();
    let not_on = disk.phase != "on";
    if action_error.is_some() && !not_on { env.failed.push("failure path left state on".into()) }
    let severe_error = action_error.as_deref()
        .is_some_and(|e| e.contains("安全恢复失败") || e.contains("恢复写入失败"));
    ScenarioReport {
        name: name.into(), passed: env.failed.is_empty(), action_error, state_phase: disk.phase,
        not_on, restored_exact: final_capacity_hex == ORIGINAL_CAPACITY_HEX, severe_error,
        initial_capacity_sha256: ORIGINAL_CAPACITY_SHA256.into(), final_capacity_hex,
        final_capacity_sha256: env.backend.buffer_sha256(), write_attempts: env.backend.attempts(),
        events: env.backend.events.into_inner(), checks: env.checks, failed_checks: env.failed,
    }
}

fn failed_setup(name: &str, error: String) -> ScenarioReport {
    ScenarioReport {
        name: name.into(), action_error: Some(error.clone()), severe_error: true,
        failed_checks: vec![error], ..ScenarioReport::default()
    }
}

pub fn run_all(root: &Path) -> FaultReport {
    use Fault::*;
    let cases: [Scenario; 10] = [
        ("normal_roundtrip", &[], |env| {
            let on = env.on();
            env.check(on.is_ok(), "normal on succeeds");
            env.check(env.state.phase == "on", "normal on phase is on");
            env.check(env.backend.buffer_sha256() == TARGET_ON_CAPACITY_SHA256, "normal on buffer hash matches AE baseline");
            let off = env.off();
            env.check(off.is_ok(), "normal off succeeds");
            env.check(env.disk()?.phase == "off", "normal off phase is off");
            env.check(env.backend.buffer_hex() == ORIGINAL_CAPACITY_HEX, "normal off restored exact bytes");
            env.check(env.disk()?.cycles_completed == 1, "normal off increments cycle count");
            on.and(off).map(|_| None)
        }),
        ("write_fail_before_bytes", &[FailBefore, Complete], |env| {
            let error = env.on().err().ok_or("injected write must fail")?;
            env.check(error.contains("已安全恢复原文"), "write failure triggers safe restore");
            env.check(env.disk()?.phase == "failed-restored", "state is failed-restored, not on");
            env.check(env.backend.buffer_hex() == ORIGINAL_CAPACITY_HEX, "write failure restored exact bytes");
            env.check(env.backend.attempts() == 2, "write failure attempted target then restore");
            Ok(Some(error))
        }),
        ("partial_write_then_restore", &[Partial(7), Complete], |env| {
            let error = env.on().err().ok_or("injected write must fail")?;
            env.check(error.contains("partial"), "partial write result is reported");
            env.check(error.contains("已安全恢复原文"), "partial write triggers safe restore");
            let written = env.first_event()?.written;
            env.check(written == 7, "partial write records 7 written bytes");
            env.check(env.disk()?.phase == "failed-restored", "partial write state is failed-restored");
            env.check(env.backend.buffer_hex() == ORIGINAL_CAPACITY_HEX, "partial write restored exact bytes");
            Ok(Some(error))
        }),
        ("unknown_write_then_restore", &[Unknown(10), Complete], |env| {
            let error = env.on().err().ok_or("injected write must fail")?;
            env.check(error.contains("unknown"), "unknown result is reported");
            env.check(error.contains("已安全恢复原文"), "unknown result triggers safe restore");
            env.check(env.disk()?.phase == "failed-restored", "unknown result state is failed-restored");
            env.check(env.backend.buffer_hex() == ORIGINAL_CAPACITY_HEX, "unknown result restored exact bytes");
            Ok(Some(error))
        }),
        ("unknown_full_write_no_fake_success", &[Unknown(15), Complete], |env| {
            let error = env.on().err().ok_or("injected write must fail")?;
            let unknown = env.first_event()?.result == "unknown";
            env.check(unknown, "full unknown write remains unknown");
            env.check(env.disk()?.phase == "failed-restored", "unknown full write is not reported as on");
            env.check(env.backend.buffer_hex() == ORIGINAL_CAPACITY_HEX, "unknown full write was restored, not accepted");
            Ok(Some(error))
        }),
        ("restore_fail_after_partial", &[Partial(7), FailBefore], |env| {
            let error = env.on().err().ok_or("injected write must fail")?;
            env.check(error.contains("安全恢复失败"), "restore failure is reported as severe");
            env.check(env.disk()?.phase == "failed-restore-required", "unrecoverable state requires restore");
            env.check(env.backend.buffer_hex() != ORIGINAL_CAPACITY_HEX, "partial bytes remain after failed restore");
            let before = env.backend.attempts();
            let second = env.on();
            env.check(second.is_err(), "subsequent on is rejected in fail-closed state");
            env.check(env.backend.attempts() == before, "fail-closed rejection performs no write");
            Ok(Some(error))
        }),
        ("restore_fail_then_manual_retry", &[Partial(7), FailBefore], |env| {
            let error = env.on().err().ok_or("injected write must fail")?;
            env.check(error.contains("安全恢复失败"), "automatic restore failure is reported as severe");
            env.check(env.disk()?.phase == "failed-restore-required", "state requires a manual restore");
            let before = env.backend.attempts();
            let second = env.on();
            env.check(second.is_err(), "subsequent on is rejected before manual restore");
            env.check(env.backend.attempts() == before, "rejected on performed no write");
            let retry = env.off();
            env.check(retry.is_ok(), "explicit off can retry after automatic restore failure");
            env.check(env.disk()?.phase == "off", "manual retry reaches off");
            env.check(env.backend.buffer_hex() == ORIGINAL_CAPACITY_HEX, "manual retry restores exact bytes");
            Ok(Some(error))
        }),
        ("off_restore_fail_then_retry", &[], |env| {
            env.on()?;
            env.backend.push_fault(FailBefore);
            let error = env.off().err().ok_or("injected restore must fail")?;
            env.check(error.contains("恢复写入失败"), "off restore failure is reported");
            env.check(env.disk()?.phase == "restore-failed", "off restore failure is not off and not on");
            env.check(env.backend.buffer_sha256() == TARGET_ON_CAPACITY_SHA256, "failed off leaves target bytes for retry");
            let retry = env.off();
            env.check(retry.is_ok(), "off retry succeeds");
            env.check(env.disk()?.phase == "off", "off retry reaches off");
            env.check(env.backend.buffer_hex() == ORIGINAL_CAPACITY_HEX, "off retry restores exact bytes");
            Ok(Some(error))
        }),
        ("off_unknown_then_retry", &[], |env| {
            env.on()?;
            env.backend.push_fault(Unknown(7));
            let error = env.off().err().ok_or("injected restore must fail")?;
            env.check(error.contains("恢复写入失败(unknown)"), "off unknown restore is reported");
            env.check(env.disk()?.phase == "restore-failed", "off unknown restore is not off");
            env.check(env.backend.buffer_hex() != ORIGINAL_CAPACITY_HEX, "off unknown restore left partial bytes");
            let retry = env.off();
            env.check(retry.is_ok(), "off unknown retry succeeds");
            env.check(env.backend.buffer_hex() == ORIGINAL_CAPACITY_HEX, "off unknown retry restores exact bytes");
            Ok(Some(error))
        }),
        ("complete_but_corrupt", &[CompleteButCorrupt, Complete], |env| {
            let error = env.on().err().ok_or("injected write must fail")?;
            env.check(error.contains("校验失败"), "corrupted complete write is detected");
            env.check(env.disk()?.phase == "failed-restored", "corrupted write is not accepted as on");
            env.check(env.backend.buffer_hex() == ORIGINAL_CAPACITY_HEX, "corrupted write was safely restored");
            Ok(Some(error))
        }),
    ];
    let scenarios: Vec<_> = cases.into_iter().map(|case| run(root, case)).collect();
    let failures = scenarios
        .iter()
        .filter(|scenario| !scenario.passed)
        .flat_map(|scenario| {
            scenario
                .failed_checks
                .iter()
                .map(move |check| format!("{}: {check}", scenario.name))
        })
        .collect();
    FaultReport {
        schema: "aeloc-e37b-fault-report/1",
        work_root: root.display().to_string(),
        scenarios,
        failures,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use aelocalizer_popup_write::{matches_interrupted_write, read_capacity};

    #[test]
    fn a_stale_owner_or_field_never_authorizes_the_buffer() {
        let id = base_state().identity;
        for offset in [0, 8, 32, 112] {
            let mut backend = FakeMemory::new(vec![]);
            backend.head[offset] ^= 1;
            assert!(read_capacity(&backend, &id, Some(ORIGINAL)).is_err());
        }
        let backend = FakeMemory::new(vec![]);
        let mut misaligned = id.clone();
        misaligned.address += 1;
        assert!(read_capacity(&backend, &misaligned, None).unwrap_err().to_string().contains("对齐"));
        let mut wrong_field = id;
        wrong_field.offset += 8;
        assert!(read_capacity(&backend, &wrong_field, None).is_err());
    }

    #[test]
    fn interrupted_writes_allow_only_a_contiguous_remainder() {
        let saved = hex::decode(ORIGINAL_CAPACITY_HEX).unwrap();
        let mut target = hex::decode(TARGET_HEX).unwrap();
        target.push(0);
        for end in 0..=target.len() {
            for restored in 0..=end {
                let mut current = saved.clone();
                current[restored..end].copy_from_slice(&target[restored..end]);
                assert!(matches_interrupted_write(&current, &saved, &target[..target.len()-1]));
            }
        }
        let mut split = saved.clone();
        split[0] = target[0];
        split[2] = target[2];
        assert!(!matches_interrupted_write(&split, &saved, &target[..target.len()-1]));
    }

    #[test]
    fn retry_does_not_overwrite_external_changes() {
        let root = std::env::temp_dir();
        let name = format!("aeloc-restore-{}", std::process::id());
        let mut env = Env::new(&root, &name, &[Fault::Partial(7), Fault::FailBefore]).unwrap();
        assert!(env.on().is_err());
        assert_eq!(env.state.phase, "failed-restore-required");
        env.backend.buffer.borrow_mut()[16] ^= 1;
        let before = env.backend.buffer_hex();
        assert!(env.off().unwrap_err().contains("拒绝恢复"));
        assert_eq!(env.backend.attempts(), 2);
        assert_eq!(env.backend.buffer_hex(), before);
        fs::remove_file(env.state_path).unwrap();
        fs::remove_dir(root.join(name)).unwrap();
    }
}
