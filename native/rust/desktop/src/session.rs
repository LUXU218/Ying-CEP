//! Workbench and CEP engine lifecycle. Stop takes priority over refresh and submission.

use std::{
    sync::{Arc, atomic::{AtomicBool, Ordering}, mpsc::{self, Receiver}},
    thread,
    time::{Duration, Instant},
};

use aelocalizer_dictionary::DictStore;
use aelocalizer_engine_api::{EngineBackend, EngineError, EngineStatus, HostIdentity, RustGuardBackend};
use aelocalizer_guard_runtime::{GuardRuntime, RuntimePhase, sys};
use aelocalizer_platform::{hosts, maintenance, settings};
use aelocalizer_translation::CancellationToken;
use serde_json::{Value, json};

use crate::{AfterStart, EngineJob, Error, StartJob, Workbench, commands::CepProject, engine_start, live_engine, worker};
use engine_start::{LaunchedGuard, PreparedStart};

struct EngineObservation {
    available: bool,
    owned: bool,
    runtime_phase: RuntimePhase,
    status: Result<Option<EngineStatus>, EngineError>,
}

pub(super) struct MenuPreparation {
    project: CepProject,
    result: Receiver<(Option<Value>, Option<aelocalizer_popup_scan::EffectIndex>)>,
    stop: Arc<AtomicBool>,
}

impl Drop for MenuPreparation {
    fn drop(&mut self) {
        // An immediate click switches to the guard's own concurrent search.
        // Never leave a second sweep competing with it.
        self.stop.store(true, Ordering::Relaxed);
    }
}

fn restored_in_standby(status: &EngineStatus, generation: u64, request: &str) -> bool {
    let flag = |name: &str, expected: bool| status.extra.get(name).and_then(Value::as_bool) == Some(expected);
    status.mode == "off" && status.generation == generation && status.applied_gen == generation
        && status.request_id == request && !status.pending && !status.session_lost && status.error.is_none()
        && status.control_ready && status.ready && status.language_ready && flag("title_ready", true)
        && status.extra.get("title_phase").and_then(Value::as_str) == Some("off")
        && flag("effect_restore_pending", false) && flag("title_restore_unknown", false)
        && flag("popup_restore_unknown", false)
        && status.extra.get("native_recovery_host").is_some_and(Value::is_null)
        && status.extra.get("popup_diag").is_some_and(|diag| {
            diag["phase"] == "off" && diag["restore_pending"] == false && diag["written"] == 0
                && diag["recovery"] == 0
        })
}

impl Workbench {
    // The CEP handshake already knows the bound AE instance and the project
    // stamp. Discovery is read-only and cannot activate or restore a channel.
    pub(super) fn prepare_cep_index(&mut self, project: CepProject) {
        let Some(host) = self.cep_host.as_ref() else { return };
        if host.version.as_deref() != Some("25.5.0.4") || project.revision == 0 ||
            project.session.is_empty() || project.session.len() > 48
            || self.engine_job.is_some() || self.cep_guard.is_some() { return; }
        // Edits between connection and the first click can reuse the previous
        // allocation map. Never pass the old menu addresses for a new project.
        let previous = match &self.cep_index {
            Some(job) if job.project == project => return,
            Some(job) => match job.result.try_recv() {
                Ok((_, Some(map))) => Some(map),
                Ok((_, None)) => { eprintln!("CEP menu preparation has no reusable map"); return; }
                Err(error) => { eprintln!("CEP menu map unavailable before edit: {error}"); return; }
            },
            None => None,
        };
        let target = engine_start::host_identity(host);
        let root = self.root.clone();
        let (send, rx) = mpsc::channel();
        let stop = Arc::new(AtomicBool::new(false));
        let cancelled = Arc::clone(&stop);
        let job = thread::Builder::new().name("cep-menu-index".into()).spawn(move || {
            let result = aelocalizer_popup_scan::scan_builtin_changes_until(
                target.pid, &root, Some(&cancelled), previous.as_ref(),
            );
            match result {
                Ok(mut scan) if scan.creation_time == target.ctime && scan.image.eq_ignore_ascii_case(&target.image) => {
                    eprintln!("CEP menu discovery: {} ms, {} roots", scan.diagnostics.scan_millis, scan.diagnostics.roots);
                    let map = scan.take_effect_map();
                    match scan.menu_index().map(serde_json::to_value).transpose() {
                        Ok(index) => drop(send.send((index, map))),
                        Err(error) => eprintln!("CEP menu index serialization: {error}"),
                    }
                }
                Ok(_) => eprintln!("CEP menu discovery target changed"),
                Err(error) => eprintln!("CEP menu discovery: {error}"),
            }
        });
        match job {
            Ok(_) => self.cep_index = Some(MenuPreparation { project, result: rx, stop }),
            Err(error) => eprintln!("CEP menu discovery worker: {error}"),
        }
    }

    pub(super) fn cep_target(&self) -> Option<HostIdentity> {
        self.cep_host.as_ref().map(engine_start::host_identity)
    }

    // A short-lived receipt can defer idle discovery, never confirm a write
    // or an OFF request. A new generation has a new request id.
    pub(super) fn observe_cep_project(&self, project: CepProject) -> Result<Value, Error> {
        use std::io::Write;
        let Some(guard) = self.cep_guard.as_ref() else { return Ok(Value::Null) };
        if self.engine_job.is_some() || self.cep_standby_request.is_some() { return Ok(Value::Null); }
        let backend = RustGuardBackend::new(&self.root);
        let Some(status) = backend.status()? else { return Ok(Value::Null) };
        if !guard.owns_status(&status) || !status.running() || status.pending
            || status.session_lost || status.error.is_some() || status.request_id.is_empty()
            || status.generation != self.engine_generation || status.applied_gen != self.engine_generation {
            return Ok(Value::Null);
        }
        let path = self.root.join("guard_runtime/control");
        let mut file = tempfile::NamedTempFile::new_in(&path)?;
        let unchanged = self.cep_project.as_ref() == Some(&project);
        let receipt = json!({
            "request_id":status.request_id, "unchanged":unchanged,
            "session":project.session, "revision":project.revision,
        });
        file.write_all(receipt.to_string().as_bytes())?;
        file.persist(path.join("menu-observation.json")).map_err(|e| e.error)?;
        Ok(Value::Null)
    }

    pub(super) fn cep_toggle(&mut self, enabled: bool, project: Option<CepProject>) -> Result<Value, Error> {
        let host = self.cep_host.as_ref().ok_or(Error::Input("服务未绑定 CEP 宿主"))?;
        let project = project.filter(|p| host.version.as_deref() == Some("25.5.0.4")
            && !p.session.is_empty() && p.session.len() <= 48 && p.revision > 0);
        if self.cep_guard.is_none() || self.engine_job.is_some() {
            if !enabled { return self.engine_stop_async(); }
            if self.engine_job.is_none() {
                if self.cep_index.is_some() && let Some(stamp) = &project {
                    self.prepare_cep_index(CepProject { session: stamp.session.clone(), revision: stamp.revision });
                }
                self.cep_project = project;
            }
            return self.cep_start();
        }
        if enabled && self.cep_standby_request.is_none() { return Ok(self.engine_view()); }
        let target = engine_start::host_identity(host);
        let backend = RustGuardBackend::new(&self.root);
        let guard = self.cep_guard.as_ref().expect("owned CEP guard");
        let status = backend.status()?;
        let current = status.as_ref().filter(|s| {
            guard.owns_status(s) && guard.matches(&self.engine_runtime())
                && s.host.as_ref().is_some_and(|t| engine_start::same_target(t, &target))
                && s.generation == self.engine_generation && s.applied_gen == self.engine_generation
                && !s.session_lost && !s.pending && s.error.is_none()
                && engine_start::target_is_live(&target, None)
        });
        let (effect, language) = if enabled {
            let request = self.cep_standby_request.as_deref().expect("standby request");
            if !current.is_some_and(|s| restored_in_standby(s, self.engine_generation, request)) {
                return Err(Error::Input("尚未确认恢复原文，请先停用汉化"));
            }
            let channels = self.channel_all_state();
            if channels == (false, false) {
                return Err(Error::Input("当前 AE 没有启用汉化的插件，请先配置插件翻译"));
            }
            self.publish_engine_dictionary()?;
            channels
        } else {
            // Incomplete startup, recovery and untracked clients retain the
            // original hard-stop path, including the process-exit receipt.
            if project.is_none() || !current.is_some_and(EngineStatus::running) {
                return self.engine_stop_async();
            }
            (false, false)
        };
        let unchanged = if project.as_ref().is_some_and(|stamp| {
            Some(stamp) == self.cep_project.as_ref()
                || current.is_some_and(|s| s.observed_menu_edit(&stamp.session, stamp.revision))
        }) { self.engine_generation } else { 0 };
        let request = backend.request_project_channels(
            self.engine_generation.saturating_add(1), &target, language, effect, unchanged,
        )?;
        self.engine_generation = request.generation;
        self.cep_standby_request = (!enabled).then_some(request.request_id);
        self.cep_project = project;
        self.cep_restored = false;
        self.start_error = None;
        self.stop_error = None;
        self.last_start = None;
        if enabled { self.engine_requested = true; } else { self.reset_engine_request(); }
        Ok(self.engine_status_view())
    }

    fn cep_start(&mut self) -> Result<Value, Error> {
        let target = self.cep_target().ok_or(Error::Input("服务未绑定 CEP 宿主"))?;
        if !engine_start::target_is_live(&target, None) {
            return Err(Error::Input("AE 实例已变更，请重新打开 CEP 面板"));
        }
        if self.cep_guard.is_some() || self.engine_job.is_some() {
            return Ok(self.engine_view());
        }
        self.scan_for_cep_start()?;
        if self.channel_all_state() == (false, false) {
            return Err(Error::Input("当前 AE 没有启用汉化的插件，请先配置插件翻译"));
        }
        self.cep_restored = false;
        self.queue_engine_start(true, None, Some(target))?;
        Ok(self.engine_status_view())
    }

    pub(super) fn engine_runtime(&self) -> GuardRuntime { engine_start::runtime(&self.root) }

    pub(super) fn owns_engine(&self, runtime: &GuardRuntime) -> bool {
        if self.cep_host.is_some() {
            return self.cep_guard.as_ref().is_some_and(|guard| guard.matches(runtime));
        }
        live_engine::GuardPackage::directory()
            .is_some_and(|dir| engine_start::installed_guard(runtime, &dir).is_some())
    }

    pub(super) fn check_engine_version(&self, version: &str) -> Result<(), Error> {
        if self.version.as_deref().is_some_and(|current| current != version)
            && (self.engine_job.is_some() || self.owns_engine(&self.engine_runtime())) {
            return Err(Error::Input("请先停止引擎，再切换 AE 版本"));
        }
        Ok(())
    }

    pub(super) fn engine_start(&mut self, target: Option<HostIdentity>) -> Result<(), Error> {
        self.check_engine_start_allowed()?;
        let root = &self.root;
        let ready = engine_start::prepare(root, self.inventory.as_ref(), target,
            |inventory| live_engine::publish(root, inventory, self.dictionary.store()?),
            &CancellationToken::default(), false, None)?;
        if let Some(mut ready) = ready {
            let guard = ready.launched.take();
            if let Err(error) = self.submit_start(ready, guard.as_ref()) {
                if let Some(guard) = guard {
                    guard.stop()?;
                }
                return Err(error);
            }
        }
        Ok(())
    }

    fn require_idle_engine(&self) -> Result<(), Error> {
        if self.stopping_engine() { return Err(Error::Input("引擎正在恢复原文，请稍候")); }
        if self.engine_job.is_some() { return Err(Error::Input("引擎正在启动，请稍候")); }
        Ok(())
    }

    fn check_engine_start_allowed(&mut self) -> Result<(), Error> {
        self.require_idle_engine()?;
        self.stop_error = None;
        self.start_error = None;
        self.last_start = None;
        Ok(())
    }

    pub(super) fn start_engine_async(&mut self, show_error: bool) -> Result<(), Error> {
        self.queue_engine_start(show_error, None, None)
    }

    fn queue_engine_start(&mut self, show_error: bool, launched: Option<LaunchedGuard>,
        reconnect_target: Option<HostIdentity>) -> Result<(), Error>
    {
        self.check_engine_start_allowed()?;
        let root = self.root.clone();
        let path = self.dictionary.path.clone();
        let inventory = self.inventory.clone();
        let cancel = CancellationToken::default();
        let token = cancel.clone();
        let target = reconnect_target.clone();
        let cep = self.cep_host.is_some();
        let guard_check = self.cep_guard_check.take();
        let (send, result) = mpsc::channel();
        let started = thread::Builder::new().name("aelocalizer-start".into()).spawn(move || {
            let outcome = if cep {
                engine_start::prepare_cep(&root, inventory.as_ref(), target, &path, &token, guard_check)
            } else {
                engine_start::prepare(&root, inventory.as_ref(), target,
                    |inventory| live_engine::publish(&root, inventory, &DictStore::load(&path)?),
                    &token, false, None)
            };
            if let Err(mpsc::SendError(Ok(Some(ready)))) = send.send(outcome)
                && let Some(guard) = ready.launched && let Err(error) = guard.stop() {
                eprintln!("取消引擎启动后清理失败：{error}");
            }
        });
        if let Err(error) = started {
            self.cleanup_unsubmitted_guard(launched);
            return Err(error.into());
        }
        self.engine_job = Some(EngineJob::Start(StartJob {
            result, cancel, next: AfterStart::None, show_error, launched, reconnect_target,
        }));
        Ok(())
    }

    fn submit_start(&mut self, ready: PreparedStart, launched: Option<&LaunchedGuard>) -> Result<(), Error> {
        let index = self.cep_index.take().and_then(|job| {
            if Some(&job.project) != self.cep_project.as_ref() {
                eprintln!("CEP menu structure changed since connection");
                return None;
            }
            job.result.try_recv().inspect_err(|error| eprintln!("CEP menu index unavailable: {error}")).ok()?.0
        });
        let receipt = ready.submit(&self.root, self.inventory.as_ref(), self.engine_generation, index)?;
        if self.cep_host.is_some() {
            self.cep_guard = launched.cloned();
        }
        self.accept_engine_start(receipt);
        Ok(())
    }

    pub(super) fn accept_engine_start(&mut self, receipt: engine_start::StartReceipt) {
        self.engine_generation = receipt.generation;
        self.last_start = Some(receipt);
        self.engine_requested = true;
        self.failed_reconnects.clear();
    }

    pub(super) fn poll_engine(&mut self, background: bool, discovered: Option<&[hosts::AeHost]>) -> Value {
        if self.cep_host.is_some() || !self.engine_requested || self.engine_job.is_some() {
            return self.engine_view();
        }
        let observation = self.observe_engine();
        let status = observation.status.as_ref().ok().and_then(Option::as_ref);
        let Some(next) = self.reconnect_target(status, discovered) else {
            return self.format_engine_view(observation);
        };
        let connected = if background {
            self.queue_engine_start(false, None, Some(next.clone()))
        } else {
            self.engine_start(Some(next.clone()))
        };
        if let Err(error) = connected {
            eprintln!("引擎重连失败：{error}");
            self.record_reconnect_failure(&next);
        }
        self.engine_view()
    }

    pub(super) fn reconnect_target(
        &mut self,
        status: Option<&EngineStatus>,
        discovered: Option<&[hosts::AeHost]>,
    ) -> Option<HostIdentity> {
        if let Some(status) = status {
            if status.mode == "stop" || status.pending { return None; }
            if !status.session_lost && let Some(host) = &status.host
                && engine_start::target_is_live(host, discovered) {
                self.failed_reconnects.remove(&(host.pid, host.ctime));
                return None;
            }
            if self.last_start.as_ref().is_some_and(|start| start.awaiting_ack(status, discovered)) {
                return None;
            }
        }
        let inventory = self.inventory.as_ref();
        let target = if let Some(hosts) = discovered {
            engine_start::target_among(hosts, inventory, status)
        } else {
            engine_start::target(inventory, status)
        };
        let target = target.ok()?;
        let now = Instant::now();
        self.failed_reconnects.retain(|_, until| *until > now);
        (!self.failed_reconnects.contains_key(&(target.pid, target.ctime))).then_some(target)
    }

    fn record_reconnect_failure(&mut self, target: &HostIdentity) {
        self.failed_reconnects.insert(
            (target.pid, target.ctime),
            Instant::now() + Duration::from_secs(8),
        );
    }

    fn rescue_host(&self) -> Result<Option<hosts::AeHost>, Error> {
        let runtime = self.engine_runtime();
        let live = hosts::discover()?;
        if self.owns_engine(&runtime) {
            let backend = RustGuardBackend::new(&self.root);
            if let Some(target) = backend.status()?.and_then(|status| status.host) {
                return Ok(live.into_iter().find(|host| engine_start::matches_host(&target, host)));
            }
        }
        let install = self.current_install()?;
        let Some(image) = maintenance::installed_exe(&install.root) else { return Ok(None); };
        let path = sys::normalize_image(&image.to_string_lossy());
        let mut candidates = live.into_iter()
            .filter(|host| sys::normalize_image(&host.image.to_string_lossy()) == path);
        let first = candidates.next();
        if candidates.next().is_some() {
            return Err(Error::Input("当前版本运行了多个 AE 实例，无法唯一确定目标"));
        }
        Ok(first)
    }

    pub(super) fn prepare_rescue(&mut self) -> Result<Value, Error> {
        self.rescue_target = None;
        let Some(host) = self.rescue_host()? else {
            return Ok(json!({"message": "当前版本没有可处理的 AE 实例"}));
        };
        let token = uuid::Uuid::new_v4().to_string();
        let message = format!(
            "停止汉化并结束 AE {}（进程 {}）？强制结束会丢失该实例未保存的改动。",
            host.version.as_deref().unwrap_or(""),
            host.pid
        );
        let result = json!({"targetToken":token,"pid":host.pid,"version":host.version,"message":message});
        self.rescue_target = Some((token, host));
        Ok(result)
    }

    pub(super) fn dismiss_ae_dialogs(&self) -> Result<Value, Error> {
        let Some(host) = self.rescue_host()? else {
            return Ok(json!({"processed":0,"manual":0,"message":"当前版本没有可处理的 AE 实例"}));
        };
        let result = hosts::rescue::dismiss(&host)?;
        let message = if result.manual > 0 {
            format!(
                "已关闭 {} 个对话框，另有 {} 个需在 AE 中处理",
                result.processed, result.manual
            )
        } else if result.processed == 0 {
            "没有可关闭的 AE 对话框".to_owned()
        } else {
            format!("已关闭 {} 个 AE 对话框", result.processed)
        };
        Ok(
            json!({"processed":result.processed,"manual":result.manual,"pid":host.pid,"message":message}),
        )
    }

    pub(super) fn stop_and_end_ae(&mut self, token: &str) -> Result<Value, Error> {
        let (_, target) = self.rescue_target.take().filter(|(expected, _)| expected == token)
            .ok_or(Error::Input("请先确认要结束的 AE 实例"))?;
        self.require_idle_engine()?;
        if self.rescue_host()?.is_none_or(|live| {
            target.pid != live.pid || target.creation_time != live.creation_time
                || target.image != live.image
        }) {
            return Err(Error::Input("AE 实例已变更，请重新确认"));
        }
        let runtime = self.engine_runtime();
        let owned = self.owns_engine(&runtime);
        let legacy = settings::legacy_peer(&self.root).map(|root| GuardRuntime::new(root, None));
        if legacy.as_ref().is_some_and(|peer| sys::runtime_in_use(peer.paths()))
            || (!owned && sys::runtime_in_use(runtime.paths())) {
            return Err(Error::Input("请先在正在运行的工作台中停止 AE 汉化引擎"));
        }
        self.reset_engine_request();
        let pid = target.pid;
        let result = worker("aelocalizer-rescue", move || {
            if owned {
                engine_start::stop_runtime(&runtime)?;
            }
            if sys::runtime_in_use(runtime.paths())
                || legacy.as_ref().is_some_and(|peer| sys::runtime_in_use(peer.paths())) {
                return Err(Error::Input("无法确认引擎已经停止"));
            }
            hosts::rescue::end(&target).map_err(|e| Error::Engine(format!("结束 AE 失败：{e}")))
        })?;
        self.engine_job = Some(EngineJob::Stop { result, rescue_pid: Some(pid) });
        self.stop_error = None;
        self.rescue_result = None;
        Ok(self.engine_view())
    }

    fn reset_engine_request(&mut self) {
        self.engine_requested = false;
        self.failed_reconnects.clear();
        self.auto_translation.reset();
    }

    pub(super) fn stop_and_wait(&mut self) -> Result<(), Error> {
        self.request_engine_stop()?;
        while self.engine_job.is_some() {
            self.finish_engine_job(true);
        }
        if let Some(error) = &self.stop_error { return Err(Error::Engine(error.clone())); }
        Ok(())
    }

    pub(super) fn engine_stop(&mut self) -> Result<Value, Error> {
        self.stop_and_wait()?;
        let mut view = self.engine_status_view();
        view["message"] = json!("引擎已停止");
        Ok(view)
    }

    pub(super) fn engine_stop_async(&mut self) -> Result<Value, Error> {
        self.request_engine_stop()?;
        Ok(self.engine_view())
    }

    fn request_engine_stop(&mut self) -> Result<(), Error> {
        self.cep_standby_request = None;
        self.cep_project = None;
        self.reset_engine_request();
        match self.engine_job.as_mut() {
            Some(EngineJob::Start(job)) => {
                job.next = AfterStart::Stop;
                job.cancel.cancel();
                return Ok(());
            }
            Some(EngineJob::Stop { .. }) => return Ok(()),
            None => {}
        }
        self.begin_engine_stop()
    }

    fn begin_engine_stop(&mut self) -> Result<(), Error> {
        self.stop_error = None;
        let runtime = self.engine_runtime();
        let guard = self.cep_guard.clone();
        if guard.is_some() || self.owns_engine(&runtime) {
            let result = worker("aelocalizer-stop", move || match guard {
                Some(guard) => guard.stop_confirmed(),
                None => engine_start::stop_runtime(&runtime),
            })?;
            self.engine_job = Some(EngineJob::Stop { result, rescue_pid: None });
        }
        Ok(())
    }

    pub(super) fn stopping_engine(&self) -> bool {
        matches!(self.engine_job, Some(EngineJob::Stop { .. }
            | EngineJob::Start(StartJob { next: AfterStart::Stop, .. })))
    }

    fn publish_engine_dictionary(&mut self) -> Result<(), Error> {
        let inventory = self.inventory.as_ref().ok_or(Error::Input("请先扫描插件"))?;
        live_engine::publish(&self.root, inventory, self.dictionary.store()?)
    }

    pub(super) fn reload_active_engine(&mut self) -> Result<(), Error> {
        // Edits made while disabled are included in the next explicit start.
        // Publishing an ON request here would reactivate a stopped session.
        if self.cep_standby_request.is_some() { return Ok(()); }
        self.cep_project = None;
        if let Some(job) = self.engine_job.as_mut() {
            if let EngineJob::Start(job) = job
                && matches!(job.next, AfterStart::None | AfterStart::Refresh) {
                // A pending startup may still be publishing the old selection and dictionary.
                job.next = AfterStart::Refresh;
                job.cancel.cancel();
            }
            return Ok(());
        }
        if !self.owns_engine(&self.engine_runtime()) { return Ok(()); }
        let backend = RustGuardBackend::new(&self.root);
        let status = backend.status()?;
        if let Some(status) = status.as_ref().filter(|status| status.mode != "stop")
            && let Some(identity) = status.host.as_ref() && self.cep_target()
                .is_none_or(|target| engine_start::same_target(&target, identity)) {
            self.publish_engine_dictionary()?;
            self.engine_generation = engine_start::request_channels(
                &backend,
                identity,
                self.channel_all_state(),
                self.engine_generation.max(status.generation),
            )?;
        }
        Ok(())
    }

    pub(super) fn finish_engine_job(&mut self, wait: bool) {
        let Some(job) = self.engine_job.take() else { return };
        match job {
            EngineJob::Start(start) => {
                let Some(outcome) = engine_job_reply(&start.result, wait, "引擎启动任务已中断") else {
                    self.engine_job = Some(EngineJob::Start(start));
                    return;
                };
                self.finish_start(start, outcome);
            }
            EngineJob::Stop { result, rescue_pid } => {
                let Some(outcome) = engine_job_reply(&result, wait, "引擎停止任务已中断") else {
                    self.engine_job = Some(EngineJob::Stop { result, rescue_pid });
                    return;
                };
                if outcome.is_ok() && self.cep_guard.take().is_some() {
                    self.cep_restored = true;
                }
                self.stop_error = outcome.err().map(|error| error.to_string());
                if let Some(pid) = rescue_pid {
                    self.rescue_result = Some(json!({
                        "ok": self.stop_error.is_none(), "pid": pid,
                        "message": self.stop_error.as_deref().unwrap_or("引擎已停止，AE 已结束"),
                    }));
                }
            }
        }
    }

    fn finish_start(&mut self, start: StartJob, mut outcome: Result<Option<PreparedStart>, Error>) {
        let mut launched = outcome.as_mut().ok().and_then(Option::as_mut)
            .and_then(|ready| ready.launched.take()).or(start.launched);
        let result = match start.next {
            AfterStart::Stop => {
                if self.cep_host.is_some() {
                    self.cep_guard = launched;
                }
                self.stop_error = self.begin_engine_stop().err().map(|e| e.to_string());
                return;
            }
            AfterStart::Abort => {
                self.cleanup_unsubmitted_guard(launched);
                return;
            }
            AfterStart::Refresh if launched.is_none() || self.cep_host.is_none() => {
                self.queue_engine_start(start.show_error, launched.take(), start.reconnect_target.clone())
            }
            // Edits may arrive after the CEP guard was claimed. Republish for
            // this same guard, avoiding a second exclusive start against it.
            AfterStart::Refresh | AfterStart::None => outcome.and_then(|ready| {
                let Some(ready) = ready else {
                    self.cleanup_unsubmitted_guard(launched.take());
                    return Ok(());
                };
                if start.next == AfterStart::Refresh {
                    if !launched.as_ref().is_some_and(|g| g.matches(&self.engine_runtime())) {
                        return Err(Error::Input("Rust 引擎已退出，请重试"));
                    }
                    self.publish_engine_dictionary()?;
                }
                self.submit_start(ready, launched.as_ref())
            }),
        };
        if let Err(error) = result {
            self.cleanup_unsubmitted_guard(launched);
            if let Some(target) = &start.reconnect_target {
                self.record_reconnect_failure(target);
            }
            if start.show_error {
                self.start_error = Some(error.to_string());
            } else {
                eprintln!("引擎重连失败：{error}");
            }
        }
    }

    fn cleanup_unsubmitted_guard(&mut self, launched: Option<LaunchedGuard>) {
        let Some(guard) = launched else { return };
        let pending = guard.clone();
        match worker("aelocalizer-stop", move || pending.stop()) {
            Ok(result) => self.engine_job = Some(EngineJob::Stop { result, rescue_pid: None }),
            Err(error) => {
                eprintln!("无法启动引擎清理任务，改为同步停止：{error}");
                self.stop_error = guard.stop().err().map(|e| e.to_string());
            }
        }
    }

    pub(crate) fn drain_engine_job(&mut self) {
        if let Some(EngineJob::Start(start)) = self.engine_job.as_mut() && start.next != AfterStart::Stop
        {
            start.next = AfterStart::Abort;
            start.cancel.cancel();
        }
        while self.engine_job.is_some() {
            self.finish_engine_job(true);
        }
    }

    pub(super) fn engine_view(&mut self) -> Value {
        self.finish_engine_job(false);
        self.engine_status_view()
    }

    pub(super) fn engine_status_view(&self) -> Value {
        self.format_engine_view(self.observe_engine())
    }

    fn observe_engine(&self) -> EngineObservation {
        let runtime = self.engine_runtime();
        let available = Self::capture_available();
        let owned = self.owns_engine(&runtime);
        let (runtime_phase, status) = if owned {
            let snapshot = runtime.snapshot();
            let status = match snapshot.status {
                Some(receipt) => EngineStatus::from_guard_value(receipt.raw).map(Some),
                None => RustGuardBackend::new(&self.root).status(),
            };
            (snapshot.phase, status)
        } else {
            (RuntimePhase::Stopped, Ok(None))
        };
        EngineObservation { available, owned, runtime_phase, status }
    }

    fn format_engine_view(&self, observation: EngineObservation) -> Value {
        let EngineObservation { available, owned, runtime_phase, status } = observation;
        let (effect, language) = self.channel_all_state();
        let target = self.cep_target();
        let status = status.and_then(|status| {
            if let Some((host, target)) = status.as_ref().and_then(|s| s.host.as_ref()).zip(target.as_ref())
                && !engine_start::same_target(host, target) {
                return Err(EngineError::Protocol("引擎连接的 AE 实例与 CEP 宿主不一致".into()));
            }
            Ok(status)
        });
        let current = status.as_ref().ok().and_then(Option::as_ref);
        let standby = self.cep_standby_request.as_deref();
        let restored = owned && standby.is_some_and(|request| current.is_some_and(|s| {
            s.host.is_some() && self.cep_guard.as_ref().is_some_and(|guard| guard.owns_status(s))
                && restored_in_standby(s, self.engine_generation, request)
        }));
        let awaiting_off = standby.is_some() && owned && current.is_some_and(|s| {
            s.error.is_none() && !s.session_lost &&
                (s.generation < self.engine_generation || (s.generation == self.engine_generation && s.pending))
        });
        let stopping = self.stopping_engine() || awaiting_off;
        let starting = !stopping && self.engine_job.is_some();
        let busy = self.engine_job.is_some() || current.is_some_and(|s| s.pending || s.generation < self.engine_generation);
        let confirmed = standby.is_none() && self.engine_job.is_none() && current.is_some_and(|s| {
            s.running() && !s.pending && s.applied_gen >= self.engine_generation
                && (target.is_none() || (s.host.is_some() && !s.session_lost))
                && (!language || s.language_ready) && (!effect || s.extra["title_ready"] == true)
        });
        let summary = match &status {
            _ if restored => "已恢复原文".into(),
            _ if stopping => "正在恢复原文".into(),
            _ if starting => "正在启动汉化引擎…".into(),
            Ok(Some(s)) => s.summary(),
            Ok(None) if available => "汉化引擎未启动".into(),
            Ok(None) => "便携包缺少 Rust 引擎".into(),
            Err(error) => format!("引擎状态不可读：{error}"),
        };
        let error = match &status {
            Err(error) => error.to_string(),
            _ => current.and_then(|s| s.error.clone()).unwrap_or_default(),
        };
        let mut view = json!({
            "session": {
                "running": owned || current.is_some(), "confirmed": confirmed, "busy": busy,
                "starting": starting, "stopping": stopping, "summary": summary,
                "startError": self.start_error, "stopError": self.stop_error,
                "effectRequested": effect, "languageRequested": language,
                "effectStatus": current.and_then(|s| s.extra.get("title_phase")?.as_str()).unwrap_or(""),
                "languageStatus": if current.is_some_and(|s| s.language_ready) { "已就绪" } else { "" },
            },
            "rescueResult": self.rescue_result,
            "startTiming": self.last_start.as_ref().map(|start| &start.timing),
            "backend": RustGuardBackend::new(&self.root).name(),
            "available": available, "runtimePhase": runtime_phase.as_str(),
            "protocol": current.map_or("", |s| s.protocol.as_str()), "error": error,
            "profileDir": self.root.join("engine_dict").to_string_lossy(), "dictDiag": "",
            "fixerInstalled": self.current_install().is_ok_and(|i| maintenance::fixer_installed(&i.root)),
        });
        if let Some(target) = target {
            let session = &mut view["session"];
            session["restored"] = json!(self.cep_restored || restored);
            if restored {
                session["running"] = json!(false);
                session["standby"] = json!(true);
                session["languageStatus"] = json!("");
                session["effectStatus"] = json!("");
            } else if standby.is_some() && !stopping && owned && error.is_empty() {
                session["stopError"] = json!("未收到完整的原文恢复回执");
            }
            session["hostLost"] = json!(!engine_start::target_is_live(&target, None));
            session["guardLost"] = json!(self.cep_guard.is_some() && !owned && !stopping);
        }
        view
    }

    fn channel_all_state(&self) -> (bool, bool) {
        engine_start::requested_channels(self.inventory.as_ref())
    }
}

fn engine_job_reply<T>(
    result: &Receiver<Result<T, Error>>,
    wait: bool,
    disconnected: &'static str,
) -> Option<Result<T, Error>> {
    if wait { return Some(result.recv().unwrap_or(Err(Error::Input(disconnected)))); }
    crate::poll_worker(result, || Error::Input(disconnected))
}
