use std::{
    path::{Path, PathBuf},
    time::{Duration, Instant},
};

use aelocalizer_core::inventory::Inventory;
use aelocalizer_engine_api::{EngineBackend, EngineStatus, HostIdentity, RustGuardBackend};
use aelocalizer_guard_runtime::{GuardRuntime, RuntimeError, sys};
use aelocalizer_platform::{hosts, maintenance, settings};
use aelocalizer_translation::CancellationToken;
use serde::Serialize;

use crate::{Error, live_engine};

pub(super) fn runtime(root: &Path) -> GuardRuntime {
    GuardRuntime::new(root, Some(root.join("engine_dict")))
}

pub(super) fn stop_runtime(runtime: &GuardRuntime) -> Result<(), Error> {
    runtime.stop(Duration::from_secs(40)).map(|_| ())
        .map_err(|error| Error::Engine(format!("Rust 引擎停止失败：{error}")))
}

pub(crate) struct StartReceipt {
    pub generation: u64,
    pub timing: StartTiming,
    target: HostIdentity,
    guard: sys::HostIdentity,
    submitted: Instant,
}

impl StartReceipt {
    pub fn awaiting_ack(&self, status: &EngineStatus, discovered: Option<&[hosts::AeHost]>) -> bool {
        status.generation < self.generation && status.runtime_pid == Some(self.guard.pid)
            && status.runtime_ctime == Some(self.guard.ctime)
            && self.submitted.elapsed() < Duration::from_secs(8)
            && target_is_live(&self.target, discovered)
    }
}

pub(crate) struct PreparedStart {
    pub launched: Option<LaunchedGuard>,
    identity: HostIdentity,
    guard: sys::HostIdentity,
    previous_generation: u64,
    timing: StartTiming,
}

#[derive(Clone)]
pub(crate) struct LaunchedGuard {
    root: PathBuf,
    identity: sys::HostIdentity,
}

impl LaunchedGuard {
    pub fn matches(&self, runtime: &GuardRuntime) -> bool {
        owns_identity(runtime, &self.identity)
    }

    pub fn owns_status(&self, status: &EngineStatus) -> bool {
        status.runtime_pid == Some(self.identity.pid)
            && status.runtime_ctime == Some(self.identity.ctime)
    }

    pub fn stop_confirmed(self) -> Result<(), Error> {
        let runtime = runtime(&self.root);
        if self.matches(&runtime) {
            sys::write_stop_flag(runtime.paths())?;
        }
        let deadline = Instant::now() + Duration::from_secs(40);
        loop {
            let exited = match sys::process_identity(self.identity.pid) {
                Err(_) => true,
                Ok(Some(process)) => process.ctime != self.identity.ctime,
                Ok(None) => false,
            };
            if exited {
                // A process exit alone can also be a crash. Only the guard's
                // final status confirms that the restore and release completed.
                return match sys::read_status(runtime.paths()) {
                    Some(status)
                        if status.runtime_pid == self.identity.pid
                            && status.runtime_ctime == self.identity.ctime && status.mode == "stop"
                            && status.state == "stopped"
                            && status.protocol == aelocalizer_engine_api::PROTOCOL
                            && status.raw["pending"] == false
                            && status.raw["effect_restore_pending"] == false
                            && status.raw["native_recovery_host"].is_null()
                            && status.raw["title_restore_unknown"] == false =>
                    {
                        Ok(())
                    }
                    _ => Err(Error::Input("引擎已退出，未收到原文恢复回执")),
                };
            }
            if Instant::now() >= deadline {
                return Err(Error::Input("恢复原文超时，未收到引擎回执"));
            }
            std::thread::sleep(Duration::from_millis(50));
        }
    }

    pub fn stop(self) -> Result<(), Error> {
        let runtime = runtime(&self.root);
        if self.matches(&runtime) { return stop_runtime(&runtime); }
        Ok(())
    }
}

impl PreparedStart {
    pub fn submit(
        mut self,
        root: &Path,
        inventory: Option<&Inventory>,
        generation: u64,
        index: Option<serde_json::Value>,
    ) -> Result<StartReceipt, Error> {
        let runtime = runtime(root);
        if !owns_identity(&runtime, &self.guard) {
            return Err(Error::Input("Rust 引擎已退出，请重试"));
        }
        if !target_is_live(&self.identity, None) {
            return Err(Error::Input("AE 实例已变更，请重新启动引擎"));
        }
        let started = Instant::now();
        let backend = RustGuardBackend::new(root);
        let generation = generation.max(self.previous_generation).saturating_add(1);
        let (effect, language) = requested_channels(inventory);
        backend.request_initial_channels(generation, &self.identity, language, effect, index.filter(|_| language))?;
        self.timing.request_us = elapsed_us(started);
        Ok(StartReceipt {
            generation,
            timing: self.timing,
            target: self.identity,
            guard: self.guard,
            submitted: Instant::now(),
        })
    }
}

#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct StartTiming {
    target_us: u64,
    module_verify_us: u64,
    dictionary_us: u64,
    guard_verify_us: u64,
    guard_ready_us: u64,
    request_us: u64,
}

// Prepare the bytes while the guard starts. Only its owner may publish
// translations, and both dictionary files must still match at that point.
pub(crate) fn prepare_cep(
    root: &Path,
    inventory: Option<&Inventory>,
    target: Option<HostIdentity>,
    dictionary: &Path,
    cancel: &CancellationToken,
    check: Option<live_engine::GuardCheck>,
) -> Result<Option<PreparedStart>, Error> {
    use aelocalizer_dictionary::DictStore;
    std::thread::scope(|scope| {
        let loader = inventory.and_then(|plugins| {
            std::thread::Builder::new().name("cep-dictionary".into())
                .spawn_scoped(scope, move || {
                    let store = DictStore::load(dictionary)?;
                    let bytes = live_engine::dictionary_payload(plugins, &store)?;
                    Ok::<_, Error>((store, bytes))
                }).inspect_err(|error| eprintln!("Dictionary load deferred until launch: {error}")).ok()
        });
        prepare(root, inventory, target, |plugins| {
            if let Some(task) = loader {
                let (store, bytes) = task.join().map_err(|_| Error::Input("读取词典的线程异常退出"))??;
                if store.source_unchanged(dictionary)? {
                    return live_engine::publish_payload(root, &bytes);
                }
                eprintln!("Dictionary changed during guard launch, loading current entries");
            }
            live_engine::publish(root, plugins, &DictStore::load(dictionary)?)
        }, cancel, true, check)
    })
}

pub(crate) fn prepare(
    root: &Path,
    inventory: Option<&Inventory>,
    reconnect_target: Option<HostIdentity>,
    publish: impl FnOnce(&Inventory) -> Result<(), Error>,
    cancel: &CancellationToken,
    cep_exclusive: bool,
    check: Option<live_engine::GuardCheck>,
) -> Result<Option<PreparedStart>, Error> {
    if cancel.is_cancelled() { return Ok(None); }
    let mut timing = StartTiming::default();
    let started = Instant::now();
    if let Some(peer) = settings::legacy_peer(root)
        && sys::runtime_in_use(GuardRuntime::new(peer, None).paths()) {
        return Err(Error::Input("正式版汉化引擎正在运行，请先在正式版中停止引擎"));
    }
    let directory = live_engine::GuardPackage::directory().filter(|dir| dir.is_dir())
        .ok_or(Error::Input("此工作台目录缺少便携包的 Rust 引擎"))?;
    let runtime = runtime(root);
    let mut current_guard = installed_guard(&runtime, &directory);
    if cep_exclusive && let Some(guard) = &current_guard {
        wait_for_retiring_cep_guard(&runtime, guard, cancel);
        if cancel.is_cancelled() { return Ok(None); }
        current_guard = installed_guard(&runtime, &directory);
    }
    if current_guard.is_none() && sys::runtime_in_use(runtime.paths()) {
        return Err(Error::Input("当前配置已有汉化引擎运行，请先在原工作台停止"));
    }
    let status = if current_guard.is_some() { RustGuardBackend::new(root).status()? } else { None };
    if status.as_ref().is_some_and(|status| status.mode == "stop") {
        return Err(Error::Input("引擎正在恢复原文，请稍候"));
    }
    if cep_exclusive && current_guard.is_some() {
        return Err(Error::Input("已有汉化引擎会话，请先在原面板或工作台停止"));
    }
    let identity = if let Some(expected) = reconnect_target {
        if !target_is_live(&expected, None) {
            return Err(Error::Input("AE 实例已变更，请重新启动引擎"));
        }
        expected
    } else {
        target(inventory, status.as_ref())?
    };
    let inventory = inventory.ok_or(Error::Input("请先扫描插件"))?;
    if cep_exclusive {
        verify_cep_target(&runtime, inventory, &identity)?;
    }
    timing.target_us = elapsed_us(started);
    if status.as_ref().and_then(|status| status.host.as_ref()) != Some(&identity) {
        let started = Instant::now();
        maintenance::verify_modules(root, &inventory.ae_version, Path::new(&identity.image))?;
        timing.module_verify_us = elapsed_us(started);
    }
    if cancel.is_cancelled() { return Ok(None); }
    // Workbench starts with its dictionary ready. CEP must first claim the
    // exclusive guard so a losing panel cannot replace an active dictionary.
    let publish = || {
        let started = Instant::now();
        publish(inventory)?;
        Ok::<_, Error>(elapsed_us(started))
    };
    let launch = || -> Result<Option<LaunchedGuard>, Error> {
        let started = Instant::now();
        let checked = check.and_then(|job| match job.join() {
            Ok(Ok(file)) => Some(file),
            Ok(Err(error)) => { eprintln!("Guard preflight unavailable, verifying now: {error}"); None }
            Err(_) => { eprintln!("Guard preflight worker failed, verifying now"); None }
        });
        let package = live_engine::GuardPackage::verify(&directory, checked.as_ref())?;
        timing.guard_verify_us = elapsed_us(started);
        if cancel.is_cancelled() { return Ok(None); }
        let started = Instant::now();
        let guard = launch_guard(&runtime, package, cep_exclusive)?;
        drop(checked);
        timing.guard_ready_us = elapsed_us(started);
        Ok(Some(guard))
    };
    let (guard, launched) = if cep_exclusive {
        let Some(guard) = launch()? else { return Ok(None) };
        timing.dictionary_us = match publish() {
            Ok(elapsed) => elapsed,
            Err(error) => {
                guard.stop()?;
                return Err(error);
            }
        };
        (guard.identity.clone(), Some(guard))
    } else {
        timing.dictionary_us = publish()?;
        match current_guard {
            Some(guard) => (guard, None),
            None => {
                let Some(guard) = launch()? else { return Ok(None) };
                (guard.identity.clone(), Some(guard))
            }
        }
    };
    Ok(Some(PreparedStart {
        launched, identity, guard, timing,
        previous_generation: status.map_or(0, |s| s.generation),
    }))
}

fn launch_guard(runtime: &GuardRuntime, package: live_engine::GuardPackage, cep: bool)
    -> Result<LaunchedGuard, Error>
{
    // A fresh CEP profile publishes the dictionary only after claiming the
    // guard. Both watched directories must already exist when it starts.
    std::fs::create_dir_all(&runtime.paths().engine_dict)?;
    let owner = if cep {
        Some(sys::process_identity(std::process::id()).ok().flatten()
            .ok_or(Error::Input("无法确认 CEP 服务进程身份"))?)
    } else {
        None
    };
    let launched = |pid, ctime| LaunchedGuard {
        root: runtime.paths().data_root.clone(),
        identity: sys::HostIdentity { pid, ctime, image: package.binary.to_string_lossy().into_owned() },
    };
    match runtime.start_portable(&package.binary, &package.version, owner.as_ref(), Duration::from_secs(10)) {
        Ok(report) => Ok(launched(report.pid, report.ctime)),
        Err(error) => {
            if let RuntimeError::StartTimeout { pid } = &error
                && let Some(record) = sys::read_start_record(runtime.paths())
                    .map_err(|read| Error::Engine(format!("Rust 引擎启动失败：{error}。{read}")))?
                    .filter(|r| r.pid == *pid) {
                launched(record.pid, record.ctime).stop()?;
            }
            Err(Error::Engine(format!("Rust 引擎启动失败：{error}")))
        }
    }
}

fn verify_cep_target(runtime: &GuardRuntime, inventory: &Inventory, target: &HostIdentity)
    -> Result<(), Error>
{
    if !sys::normalize_image(&target.image).starts_with(&install_prefix(inventory)) {
        return Err(Error::Input("当前 AE 实例与插件扫描目录不匹配"));
    }
    let Some(status) = sys::read_status(runtime.paths()) else { return Ok(()) };
    let raw = &status.raw;
    let previous = raw.get("native_recovery_host").or_else(|| {
        (raw["mode"] == "on" && (raw["title_enabled"] == true
            || raw["popup_diag"]["backend"] == "rust-frida-agent")).then(|| &raw["host"])
    });
    if let Some(previous) = previous.filter(|p| !p.is_null()) {
        let previous = <HostIdentity as serde::Deserialize>::deserialize(previous)
            .map_err(|_| Error::Input("无法确认待恢复原文的 AE 实例"))?;
        if !same_target(&previous, target) && match sys::process_identity(previous.pid) {
            Err(_) => false,
            Ok(None) => true,
            Ok(Some(actual)) => actual.ctime == previous.ctime
                && actual.image == sys::normalize_image(&previous.image),
        } {
            return Err(Error::Input("另一 AE 实例仍有原文待恢复，请先在其工作台处理"));
        }
    }
    Ok(())
}

pub(super) fn installed_guard(runtime: &GuardRuntime, directory: &Path) -> Option<sys::HostIdentity> {
    let image = directory.join(aelocalizer_guard_runtime::HOST_BINARY);
    let expected = sys::normalize_image(&image.to_string_lossy());
    runtime_identity(runtime).filter(|owner| sys::normalize_image(&owner.image) == expected)
}

fn wait_for_retiring_cep_guard(
    runtime: &GuardRuntime,
    guard: &sys::HostIdentity,
    cancel: &CancellationToken,
) {
    let deadline = Instant::now() + Duration::from_secs(3);
    while !cancel.is_cancelled() && Instant::now() < deadline && owns_identity(runtime, guard) {
        let Some(status) = sys::read_status(runtime.paths()).filter(|status| {
            status.runtime_pid == guard.pid && status.runtime_ctime == guard.ctime
        }) else {
            break;
        };
        if status.mode != "stop" && status.state != "session-lost" { break; }
        std::thread::sleep(Duration::from_millis(50));
    }
}

fn runtime_identity(runtime: &GuardRuntime) -> Option<sys::HostIdentity> {
    match sys::inspect_lock(runtime.paths()) {
        sys::LockState::Alive(owner) => Some(sys::HostIdentity {
            pid: owner.pid,
            ctime: owner.ctime,
            image: owner.image,
        }),
        _ => {
            let record = match sys::read_start_record(runtime.paths()) {
                Ok(record) => record?,
                Err(error) => {
                    eprintln!("无法核对启动中的 Guard 身份：{error}");
                    return None;
                }
            };
            sys::process_identity(record.pid).ok().flatten().filter(|owner| owner.ctime == record.ctime)
        }
    }
}

fn owns_identity(runtime: &GuardRuntime, expected: &sys::HostIdentity) -> bool {
    runtime_identity(runtime).is_some_and(|owner| {
        owner.pid == expected.pid && owner.ctime == expected.ctime
            && sys::normalize_image(&owner.image) == sys::normalize_image(&expected.image)
    })
}

fn install_prefix(inventory: &Inventory) -> String {
    format!("{}\\", sys::normalize_image(&inventory.ae_root.to_string_lossy()))
}

pub(super) fn host_identity(host: &hosts::AeHost) -> HostIdentity {
    HostIdentity { pid: host.pid, ctime: host.creation_time, image: host.image.to_string_lossy().into_owned() }
}

pub(super) fn matches_host(target: &HostIdentity, host: &hosts::AeHost) -> bool {
    host.pid == target.pid && host.creation_time == target.ctime
        && sys::normalize_image(&host.image.to_string_lossy()) == sys::normalize_image(&target.image)
}

pub(crate) fn target(
    inventory: Option<&Inventory>,
    status: Option<&EngineStatus>,
) -> Result<HostIdentity, Error> {
    let hosts = hosts::discover()?;
    target_among(&hosts, inventory, status)
}

pub(crate) fn target_among(
    hosts: &[hosts::AeHost],
    inventory: Option<&Inventory>,
    status: Option<&EngineStatus>,
) -> Result<HostIdentity, Error> {
    if let Some(identity) = status.and_then(|status| status.host.as_ref())
        && target_is_live(identity, Some(hosts)) {
        return Ok(identity.clone());
    }
    let inventory = inventory.ok_or(Error::Input("请先扫描插件"))?;
    let prefix = install_prefix(inventory);
    hosts.iter().filter(|host| {
        host.editor_visible
            && sys::normalize_image(&host.image.to_string_lossy()).starts_with(&prefix)
    }).max_by_key(|host| (host.foreground, host.creation_time)).map(host_identity)
        .ok_or(Error::Input("请打开此版本的 After Effects 并进入编辑窗口"))
}

pub(crate) fn target_is_live(target: &HostIdentity, discovered: Option<&[hosts::AeHost]>) -> bool {
    if let Some(hosts) = discovered {
        return hosts.iter().any(|host| matches_host(target, host));
    }
    sys::process_identity(target.pid).ok().flatten().is_some_and(|host| {
        host.ctime == target.ctime
            && sys::normalize_image(&host.image) == sys::normalize_image(&target.image)
    })
}

pub(crate) fn same_target(left: &HostIdentity, right: &HostIdentity) -> bool {
    left.pid == right.pid && left.ctime == right.ctime
        && sys::normalize_image(&left.image) == sys::normalize_image(&right.image)
}

pub(crate) fn requested_channels(inventory: Option<&Inventory>) -> (bool, bool) {
    let Some(inventory) = inventory else { return (false, false); };
    let mut requested = (false, false);
    for group in inventory.groups.iter().filter(|group| group.selected) {
        requested.0 |= group.channels.effect;
        requested.1 |= group.channels.language;
        if requested == (true, true) { break; }
    }
    requested
}

pub(crate) fn request_channels(
    backend: &RustGuardBackend,
    identity: &HostIdentity,
    (effect, language): (bool, bool),
    generation: u64,
) -> Result<u64, Error> {
    let generation = generation.saturating_add(1);
    backend.request_channels(generation, identity, language, effect)?;
    Ok(generation)
}

fn elapsed_us(started: Instant) -> u64 { started.elapsed().as_micros() as u64 }

#[cfg(test)]
mod tests {
    use std::{
        env, fs,
        process::{Child, Command as ProcessCommand, Stdio},
        sync::mpsc::{Sender, channel},
        thread,
    };

    use aelocalizer_core::inventory::AeInstall;
    use tempfile::tempdir;

    use super::*;
    use crate::{AfterStart, Command, EngineJob, StartJob, Workbench};

    type StartResult = Result<Option<PreparedStart>, Error>;
    const STOP_FILE: &str = "AELOC_TEST_PENDING_GUARD_STOP_FILE";
    const REQUEST_FILE: &str = "AELOC_TEST_PENDING_GUARD_REQUEST_FILE";

    fn pending_start(app: &mut Workbench) -> (Sender<StartResult>, CancellationToken) {
        let (send, result) = channel();
        let cancel = CancellationToken::default();
        app.engine_job = Some(EngineJob::Start(StartJob {
            result,
            cancel: cancel.clone(),
            next: AfterStart::None,
            show_error: true,
            launched: None,
            reconnect_target: None,
        }));
        (send, cancel)
    }

    fn reconnect_fixture(root: &Path) -> (Workbench, HostIdentity, hosts::AeHost) {
        let ae_root = root.join("ae");
        let image = ae_root.join("Support Files/AfterFX.exe");
        let mut app = Workbench::with_installs(root.into(), Vec::new(), false);
        app.inventory = Some(Inventory::from_plugins("2025", &ae_root, Vec::new()));
        let target = HostIdentity {
            pid: 501,
            ctime: 12,
            image: image.to_string_lossy().into_owned(),
        };
        let host = hosts::AeHost {
            pid: target.pid,
            image,
            creation_time: target.ctime,
            version: None,
            editor_visible: true,
            foreground: true,
        };
        (app, target, host)
    }

    fn guard_status(runtime_pid: u32, runtime_ctime: u64) -> EngineStatus {
        EngineStatus {
            protocol: "aeloc-managed-guard/1".into(),
            control_version: 1,
            control_ready: true,
            language_ready: false,
            ready: true,
            phase: "control".into(),
            mode: "off".into(),
            state: "ready".into(),
            runtime_pid: Some(runtime_pid),
            runtime_ctime: Some(runtime_ctime),
            host: None,
            request_id: String::new(),
            generation: 0,
            ack_gen: 0,
            applied_gen: 0,
            pending: false,
            error: None,
            session_lost: false,
            updated: None,
            extra: Default::default(),
        }
    }

    #[test]
    fn reconnect_failure_throttles_only_that_process_until_healthy_or_expired() {
        let profile = tempdir().unwrap();
        let (mut app, target, host) = reconnect_fixture(profile.path());
        let (send, _) = pending_start(&mut app);
        if let Some(EngineJob::Start(start)) = app.engine_job.as_mut() {
            start.reconnect_target = Some(target.clone());
        }
        send.send(Err(Error::Input("模拟重连失败"))).ok().unwrap();
        app.finish_engine_job(false);
        assert_eq!(app.reconnect_target(None, Some(&[host.clone()])), None);

        let mut replacement = host.clone();
        replacement.creation_time += 1;
        assert_eq!(
            app.reconnect_target(None, Some(&[replacement]))
                .unwrap()
                .ctime,
            target.ctime + 1
        );
        assert_eq!(app.reconnect_target(None, Some(&[host.clone()])), None);

        let mut healthy = guard_status(801, 30);
        healthy.host = Some(target.clone());
        assert_eq!(
            app.reconnect_target(Some(&healthy), Some(&[host.clone()])),
            None
        );
        assert_eq!(
            app.reconnect_target(None, Some(&[host.clone()])),
            Some(target.clone())
        );

        app.failed_reconnects.insert(
            (target.pid, target.ctime),
            Instant::now() - Duration::from_secs(1),
        );
        assert_eq!(app.reconnect_target(None, Some(&[host])), Some(target));
    }

    #[test]
    fn submitted_reconnect_deduplicates_until_ack_without_delaying_a_replacement() {
        let profile = tempdir().unwrap();
        let (mut app, target, host) = reconnect_fixture(profile.path());
        let starting = guard_status(801, 30);
        app.accept_engine_start(StartReceipt {
            generation: 2,
            timing: StartTiming::default(),
            target: target.clone(),
            guard: sys::HostIdentity {
                pid: 801,
                ctime: 30,
                image: "guard.exe".into(),
            },
            submitted: Instant::now(),
        });
        assert_eq!(
            app.reconnect_target(Some(&starting), Some(&[host.clone()])),
            None
        );
        assert_eq!(
            app.reconnect_target(None, Some(&[host.clone()])),
            Some(target.clone())
        );
        assert_eq!(
            app.reconnect_target(Some(&guard_status(801, 31)), Some(&[host.clone()])),
            Some(target.clone()),
        );

        let mut replacement = host.clone();
        replacement.pid += 1;
        assert_eq!(
            app.reconnect_target(Some(&starting), Some(&[replacement]))
                .unwrap()
                .pid,
            target.pid + 1,
        );

        let mut acknowledged = starting;
        acknowledged.host = Some(target.clone());
        acknowledged.generation = 2;
        assert_eq!(
            app.reconnect_target(Some(&acknowledged), Some(&[host.clone()])),
            None
        );
        assert_eq!(app.reconnect_target(None, Some(&[host])), Some(target));
    }

    #[test]
    fn cep_stop_waits_for_the_matching_restore_and_idle_edits_do_not_enable_it() {
        use aelocalizer_core::inventory::Plugin;
        use serde_json::{Value, json};
        let dir = tempdir().unwrap();
        let root = dir.path();
        let (mut app, _, mut host) = reconnect_fixture(root);
        let owner = sys::process_identity(std::process::id()).unwrap().unwrap();
        host.pid = owner.pid;
        host.creation_time = owner.ctime;
        host.image = owner.image.clone().into();
        host.version = Some("25.5.0.4".into());
        app.cep_host = Some(host);
        app.cep_guard = Some(LaunchedGuard { root: root.into(), identity: owner.clone() });
        let mut inventory = Inventory::from_plugins("2025", root, vec![Plugin {
            path: root.join("Glow.aex"), file_name: "Glow.aex".into(),
            display_name: "Glow".into(), ..Plugin::default()
        }]);
        inventory.groups[0].selected = true;
        inventory.set_all_channels(true, true);
        app.inventory = Some(inventory);
        app.engine_requested = true;
        let runtime = app.engine_runtime();
        let paths = runtime.paths();
        fs::create_dir_all(paths.status.parent().unwrap()).unwrap();
        sys::write_start_record(paths, &owner).unwrap();
        let read_request = || serde_json::from_slice::<Value>(&fs::read(&paths.request).unwrap()).unwrap();
        let project = |revision| crate::commands::CepProject { session: "1797797312186-64781".into(), revision };
        let mut status = json!({
            "protocol": aelocalizer_engine_api::PROTOCOL, "runtime_pid": owner.pid, "runtime_ctime": owner.ctime,
            "host": app.cep_target(), "control_ready": true, "language_ready": true, "ready": true,
            "title_ready": true, "title_phase": "applied", "mode": "on", "gen": 3, "applied_gen": 3,
            "pending": false, "title_restore_unknown": false, "effect_restore_pending": false,
            "popup_restore_unknown": false, "native_recovery_host": null,
            "popup_diag": { "phase": "off", "restore_pending": false, "written": 0, "recovery": 0 }
        });
        let write_status = |s: &Value| fs::write(&paths.status, s.to_string()).unwrap();
        write_status(&status);
        app.engine_generation = 3;
        app.cep_project = Some(project(61));
        let stopping = app.cep_toggle(false, Some(project(61))).unwrap();
        assert_eq!(stopping["session"]["stopping"], true);
        assert_eq!(stopping["session"]["restored"], false);
        let request = read_request();
        assert_eq!(request["mode"], "off");
        assert_eq!(request["channels"]["unchanged_since"], 3);
        status["mode"] = json!("off");
        status["title_phase"] = json!("off");
        status["gen"] = json!(4);
        status["applied_gen"] = json!(4);
        status["request_id"] = request["request_id"].clone();
        for (field, value) in [
            ("request_id", json!("old")), ("runtime_ctime", json!(1)), ("applied_gen", json!(3)),
            ("title_restore_unknown", json!(true)), ("effect_restore_pending", json!(true)),
            ("native_recovery_host", json!(app.cep_target())), ("popup_restore_unknown", json!(true)),
            ("popup_diag", json!({"phase":"off","restore_pending":false,"written":1,"recovery":0})),
        ] {
            let mut bad = status.clone();
            bad[field] = value;
            write_status(&bad);
            assert_eq!(app.engine_view()["session"]["restored"], false, "{field}");
            assert!(app.cep_toggle(true, Some(project(61))).is_err(), "{field}");
        }
        write_status(&status);
        let off = app.engine_view();
        assert_eq!(off["session"]["restored"], true);
        assert_eq!(off["session"]["running"], false);
        app.reload_active_engine().unwrap();
        assert_eq!(read_request(), request);
        app.cep_toggle(true, Some(project(62))).unwrap();
        let next = read_request();
        assert_eq!(next["mode"], "on");
        assert_eq!(next["channels"]["unchanged_since"], 0);
        assert_eq!(next["gen"], 5);
    }

    #[test]
    fn pending_start_uses_original_error_and_serializes_version_and_reload() {
        let profile = tempdir().unwrap();
        let install = AeInstall {
            version: "2025".into(),
            root: profile.path().join("ae"),
        };
        let mut app = Workbench::with_installs(profile.path().into(), vec![install], false);
        let (send, _) = pending_start(&mut app);
        assert_eq!(app.engine_view()["session"]["starting"], true);
        assert!(app.start_engine_async(true).is_err());
        app.version = Some("2025".into());
        assert!(app.check_engine_version("2026").is_err());
        send.send(Err(Error::Input("模拟模块校验失败")))
            .ok()
            .unwrap();
        let failed = app.engine_view();
        assert_eq!(failed["session"]["startError"], "模拟模块校验失败");
        assert_eq!(failed["session"]["busy"], false);
        assert!(app.check_engine_version("2026").is_ok());

        let (send, cancel) = pending_start(&mut app);
        app.handle(Command::SaveWord {
            key: "S_Glow".into(),
            zh: "辉光".into(),
        })
        .unwrap();
        assert!(cancel.is_cancelled());
        assert!(matches!(
            app.engine_job,
            Some(EngineJob::Start(StartJob {
                next: AfterStart::Refresh,
                ..
            }))
        ));
        assert_eq!(
            app.engine_stop_async().unwrap()["session"]["stopping"],
            true
        );
        send.send(Ok(None)).ok().unwrap();
        assert_eq!(app.engine_view()["session"]["busy"], false);
        assert_eq!(
            app.handle(Command::Dictionary {
                query: "S_Glow".into()
            })
            .unwrap()["count"],
            1
        );
    }

    #[test]
    fn stop_or_exit_while_starting_never_submits_and_cleans_only_the_owned_guard() {
        let test_exe = env::current_exe().unwrap();
        let folder = live_engine::GuardPackage::directory().unwrap();
        fs::create_dir_all(&folder).unwrap();
        let binary = folder.join(aelocalizer_guard_runtime::HOST_BINARY);
        let mut fixture = fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&binary)
            .unwrap();
        let _stub = StubBinary(binary.clone());
        std::io::copy(&mut fs::File::open(test_exe).unwrap(), &mut fixture).unwrap();
        drop(fixture);

        for (explicit_stop, started_here) in [(true, true), (false, true), (false, false)] {
            let profile = tempdir().unwrap();
            let mut app = Workbench::with_installs(profile.path().into(), Vec::new(), false);
            let runtime = app.engine_runtime();
            let (send, cancel) = pending_start(&mut app);
            if explicit_stop {
                let view = app.engine_stop_async().unwrap();
                assert_eq!(view["session"]["busy"], true);
                assert!(cancel.is_cancelled());
            }
            let mut child = StubChild(
                ProcessCommand::new(&binary)
                    .args([
                        "--ignored",
                        "--exact",
                        "engine_start::tests::pending_guard_stub",
                    ])
                    .env(STOP_FILE, &runtime.paths().stop_flag)
                    .env(REQUEST_FILE, &runtime.paths().request)
                    .stdout(Stdio::null())
                    .stderr(Stdio::null())
                    .spawn()
                    .unwrap(),
            );
            let owner = sys::process_identity(child.0.id()).unwrap().unwrap();
            sys::write_start_record(runtime.paths(), &owner).unwrap();
            assert!(app.owns_engine(&runtime));
            let launched = started_here.then(|| LaunchedGuard {
                root: profile.path().into(),
                identity: owner.clone(),
            });
            send.send(Ok(Some(PreparedStart {
                // The stub also provides a live identity, so a stale submission would write a request.
                identity: HostIdentity {
                    pid: owner.pid,
                    ctime: owner.ctime,
                    image: owner.image.clone(),
                },
                guard: owner,
                previous_generation: 0,
                timing: StartTiming::default(),
                launched,
            })))
            .ok()
            .unwrap();

            if explicit_stop {
                assert!(
                    !app.engine_stop().unwrap()["session"]["busy"]
                        .as_bool()
                        .unwrap()
                );
            }
            drop(app);
            assert!(!runtime.paths().request.exists());
            if !explicit_stop && !started_here {
                assert!(child.0.try_wait().unwrap().is_none());
                runtime.stop(Duration::from_secs(4)).unwrap();
            }
            assert!(child.0.wait().unwrap().success());
            assert!(!sys::runtime_in_use(runtime.paths()));
        }
    }

    #[test]
    #[ignore = "subprocess for the workbench startup test"]
    fn pending_guard_stub() {
        let Some(flag) = env::var_os(STOP_FILE).map(PathBuf::from) else {
            return;
        };
        let request = PathBuf::from(env::var_os(REQUEST_FILE).unwrap());
        let deadline = Instant::now() + Duration::from_secs(4);
        while !flag.is_file() {
            assert!(Instant::now() < deadline, "workbench did not issue STOP");
            assert!(!request.is_file(), "workbench submitted a cancelled start");
            thread::sleep(Duration::from_millis(10));
        }
        assert!(!request.is_file(), "workbench submitted a cancelled start");
    }

    struct StubBinary(PathBuf);
    impl Drop for StubBinary {
        fn drop(&mut self) {
            let _ = fs::remove_file(&self.0);
            let _ = fs::remove_dir(self.0.parent().unwrap());
        }
    }

    struct StubChild(Child);
    impl Drop for StubChild {
        fn drop(&mut self) {
            if matches!(self.0.try_wait(), Ok(None)) {
                let _ = self.0.kill();
                let _ = self.0.wait();
            }
        }
    }
}
