//! Start/stop/restart and crash inspection for the deployed Rust guard.
//!
//! The host remains an independent process. Calls never hold a child as the
//! source of truth; PID + creation time + sidecar token under DATA_ROOT are
//! authoritative, so a timeout cannot cause a second host to be spawned.

use std::{
    fs::OpenOptions,
    io,
    os::windows::{ffi::OsStrExt, io::AsRawHandle, process::CommandExt},
    path::{Path, PathBuf},
    process::{Child, Command, Stdio},
    thread,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

use windows_sys::Win32::{
    Foundation::{HANDLE, INVALID_HANDLE_VALUE, WAIT_OBJECT_0, WAIT_TIMEOUT},
    Storage::FileSystem::{FILE_NOTIFY_CHANGE_FILE_NAME, FindCloseChangeNotification,
        FindFirstChangeNotificationW, FindNextChangeNotification},
    System::Threading::{WaitForMultipleObjects, WaitForSingleObject},
};

use crate::{
    deploy::{DeployError, Deployment, RuntimeStore},
    sys::{self, LockState, RuntimePaths, StatusSnapshot},
};

const CREATE_NO_WINDOW: u32 = 0x08000000;
const READY_POLL: Duration = Duration::from_millis(50);
const REAP_TIMEOUT: Duration = Duration::from_secs(3);
const HEARTBEAT_STALE_SECONDS: f64 = 5.0;

// The guard publishes status by renaming a file. Observe the directory before
// the first status read so publication between reading and waiting is not lost.
// A notification only wakes the reader. The PID, creation time, lock and ready
// flags must still agree before any request can be sent.
struct ReadyWake(HANDLE);

impl ReadyWake {
    fn open(control: &Path) -> io::Result<Self> {
        let path: Vec<u16> = control.as_os_str().encode_wide().chain([0]).collect();
        let handle = unsafe { FindFirstChangeNotificationW(path.as_ptr(), 0, FILE_NOTIFY_CHANGE_FILE_NAME) };
        if handle == INVALID_HANDLE_VALUE { return Err(io::Error::last_os_error()) }
        Ok(Self(handle))
    }

    fn wait(&self, child: &Child, timeout: Duration) -> io::Result<()> {
        let handles = [child.as_raw_handle(), self.0];
        let result = unsafe { WaitForMultipleObjects(2, handles.as_ptr(), 0, timeout.as_millis() as u32) };
        match result {
            WAIT_TIMEOUT | WAIT_OBJECT_0 => Ok(()),
            n if n == WAIT_OBJECT_0 + 1 => {
                if unsafe { FindNextChangeNotification(self.0) } == 0 {
                    return Err(io::Error::last_os_error());
                }
                Ok(())
            }
            _ => Err(io::Error::last_os_error()),
        }
    }
}

impl Drop for ReadyWake {
    fn drop(&mut self) {
        if unsafe { FindCloseChangeNotification(self.0) } == 0 {
            eprintln!("Could not close guard status notification: {}", io::Error::last_os_error());
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum RuntimePhase {
    Stopped,
    Ready,
    Running,
    Unresponsive,
    Crashed,
    Unknown,
}

impl RuntimePhase {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Stopped => "stopped",
            Self::Ready => "ready",
            Self::Running => "running",
            Self::Unresponsive => "unresponsive",
            Self::Crashed => "crashed",
            Self::Unknown => "unknown",
        }
    }
}

#[derive(Clone, Debug)]
pub struct RuntimeSnapshot {
    pub phase: RuntimePhase,
    pub pid: Option<u32>,
    pub ctime: Option<u64>,
    pub session: String,
    pub token: String,
    pub control_ready: bool,
    pub language_ready: bool,
    pub mode: String,
    pub state: String,
    pub phase_text: String,
    pub error: String,
    pub updated: f64,
    pub status: Option<StatusSnapshot>,
}

#[derive(Clone, Debug)]
pub struct StartReport {
    pub pid: u32,
    pub ctime: u64,
    pub version: String,
    pub language_ready: bool,
    pub status: StatusSnapshot,
}

#[derive(Clone, Debug)]
pub struct StopReport {
    pub already_stopped: bool,
}

#[derive(Debug, thiserror::Error)]
pub enum RuntimeError {
    #[error("运行时部署不可用：{0}")]
    Deploy(#[from] DeployError),
    #[error("运行时 I/O 失败：{0}")]
    Io(#[from] io::Error),
    #[error("Rust guard-host 未部署")]
    NotInstalled,
    #[error("Rust guard-host 已在运行：pid={0}")]
    AlreadyRunning(u32),
    #[error("Rust guard-host 启动失败：{0}")]
    StartupFailed(String),
    #[error("Rust guard-host 启动超时，进程仍在运行：pid={pid}")]
    StartTimeout { pid: u32 },
    #[error("Rust guard-host 停止超时，进程仍在运行：pid={pid}")]
    StopTimeout { pid: u32 },
    #[error("Rust guard-host 状态不明确，拒绝执行破坏性操作")]
    HostUnknown,
}

pub struct GuardRuntime {
    paths: RuntimePaths,
    store: RuntimeStore,
}

impl StatusSnapshot {
    fn matches(&self, pid: u32, ctime: u64) -> bool {
        self.runtime_pid == pid && self.runtime_ctime == ctime
    }
}

impl GuardRuntime {
    pub fn new(data_root: impl Into<PathBuf>, engine_dict: Option<PathBuf>) -> Self {
        let paths = RuntimePaths::new(data_root, engine_dict);
        let store = RuntimeStore::new(paths.clone());
        Self { paths, store }
    }

    pub fn paths(&self) -> &RuntimePaths {
        &self.paths
    }

    pub fn store(&self) -> &RuntimeStore {
        &self.store
    }

    pub fn snapshot(&self) -> RuntimeSnapshot {
        let status = sys::read_status(&self.paths);
        let mut lock = sys::inspect_record(&self.paths);
        if lock == LockState::Missing {
            lock = sys::status_liveness(status.as_ref());
        }
        let mut snapshot = RuntimeSnapshot {
            phase: RuntimePhase::Stopped,
            pid: None,
            ctime: None,
            session: self.store.current_version().unwrap_or_default(),
            token: String::new(),
            control_ready: false,
            language_ready: false,
            mode: String::new(),
            state: String::new(),
            phase_text: String::new(),
            error: String::new(),
            updated: 0.0,
            status,
        };
        let receipt = snapshot.status.as_ref();
        match lock {
            LockState::Alive(record) => {
                snapshot.pid = Some(record.pid);
                snapshot.ctime = Some(record.ctime);
                snapshot.token = record.token;
                snapshot.phase = RuntimePhase::Unresponsive;
                snapshot.updated = receipt.map_or(0.0, |s| s.updated);
                let Some(s) = receipt.filter(|s| s.matches(record.pid, record.ctime)) else {
                    snapshot.error = "status missing or mismatched".into();
                    return snapshot;
                };
                let stale = s.updated > 0.0 && unix_seconds() - s.updated > HEARTBEAT_STALE_SECONDS;
                if s.control_ready && !stale {
                    snapshot.phase = if s.mode == "on" { RuntimePhase::Running } else { RuntimePhase::Ready };
                }
                snapshot.control_ready = s.control_ready;
                snapshot.language_ready = s.language_ready;
                snapshot.error = s.error.clone();
            }
            LockState::Unknown => {
                snapshot.phase = RuntimePhase::Unknown;
                snapshot.error = "lock identity cannot be verified".into();
                return snapshot;
            }
            LockState::Missing if receipt.is_none() => return snapshot,
            LockState::Dead | LockState::Missing => {
                snapshot.phase = RuntimePhase::Crashed;
                snapshot.pid = receipt.map(|s| s.runtime_pid);
                snapshot.ctime = receipt.map(|s| s.runtime_ctime);
                snapshot.error = match lock {
                    LockState::Dead => "host process exited",
                    _ => "status without a live lock",
                }.into();
            }
        }
        if let Some(s) = receipt {
            snapshot.mode = s.mode.clone();
            snapshot.state = s.state.clone();
            snapshot.phase_text = s.phase.clone();
            snapshot.updated = s.updated;
        }
        snapshot
    }

    pub fn start(&self, timeout: Duration) -> Result<StartReport, RuntimeError> {
        let deployment = self.store.current()?.ok_or(RuntimeError::NotInstalled)?;
        self.start_binary(
            &deployment.binary_path(),
            deployment.version(),
            false,
            None,
            timeout,
        )
    }

    /// Start the already verified executable from an unpacked portable distribution.
    pub fn start_portable(
        &self,
        binary: &Path,
        version: &str,
        cep_owner: Option<&sys::HostIdentity>,
        timeout: Duration,
    ) -> Result<StartReport, RuntimeError> {
        self.start_binary(binary, version, true, cep_owner, timeout)
    }

    fn start_binary(
        &self,
        binary: &Path,
        version: &str,
        portable: bool,
        cep_owner: Option<&sys::HostIdentity>,
        timeout: Duration,
    ) -> Result<StartReport, RuntimeError> {
        self.paths.ensure()?;
        if !sys::prepare_start(&self.paths, portable)? {
            let pid = sys::active_start(&self.paths)?.map(|r| r.pid)
                .or_else(|| self.snapshot().pid).unwrap_or(0);
            return Err(RuntimeError::AlreadyRunning(pid));
        }
        let log = OpenOptions::new()
            .create(true)
            .write(true)
            .truncate(true)
            .open(&self.paths.log)?;
        let mut command = Command::new(binary);
        command
            .arg("--data-root")
            .arg(&self.paths.data_root)
            .arg("--engine-dict")
            .arg(&self.paths.engine_dict)
            .current_dir(&self.paths.runtime_dir)
            .stdin(Stdio::null())
            .stdout(Stdio::from(log.try_clone()?))
            .stderr(Stdio::from(log))
            .creation_flags(CREATE_NO_WINDOW);
        if portable {
            command
                .args(["--popup-backend", "rust", "--title-backend", "rust"])
                .env_remove("AELOC_LANGUAGE_AGENT");
        }
        command.env_remove("AELOC_GUARD_CEP_OWNER");
        if let Some(owner) = cep_owner {
            command.env(
                "AELOC_GUARD_CEP_OWNER",
                serde_json::to_string(owner).map_err(io::Error::other)?,
            );
        }
        let mut child = command.spawn()?;
        let pid = child.id();
        let identity = match sys::process_identity(pid) {
            Ok(Some(identity)) => identity,
            result => {
                let reason = if result.is_err() { "新进程已退出" } else { "无法读取新进程身份" };
                let mut detail = reason.to_owned();
                reap_failed_start(&mut child, &mut detail);
                return Err(RuntimeError::StartupFailed(startup_detail(&self.paths, &detail)));
            }
        };
        if let Err(error) = sys::write_start_record(&self.paths, &identity) {
            let mut detail = format!("无法写入启动占用记录：{error}");
            reap_failed_start(&mut child, &mut detail);
            if let Err(stop) = sys::write_stop_flag(&self.paths) {
                detail.push_str(&format!("。写入停止标志失败：{stop}"));
            }
            return Err(RuntimeError::StartupFailed(detail));
        }
        let deadline = Instant::now() + timeout;
        let mut wake = ReadyWake::open(&self.paths.control)
            .inspect_err(|error| eprintln!("Polling guard readiness: {error}")).ok();
        loop {
            if let Some(status) = child.try_wait()? {
                sys::clear_start_record(&self.paths);
                return Err(RuntimeError::StartupFailed(format!(
                    "进程提前退出（{status}）：{}",
                    startup_detail(&self.paths, "")
                )));
            }
            if let Some(status) = sys::read_status(&self.paths)
                && status.matches(pid, identity.ctime)
                && status.control_ready
                && status.ready
                && let LockState::Alive(lock) = sys::inspect_record(&self.paths)
                && status.matches(lock.pid, lock.ctime)
            {
                sys::clear_start_record(&self.paths);
                return Ok(StartReport {
                    pid,
                    ctime: identity.ctime,
                    version: version.to_owned(),
                    language_ready: status.language_ready,
                    status,
                });
            }
            if Instant::now() >= deadline {
                sys::write_stop_flag(&self.paths)?;
                let stopped = wait_exit(&child, Duration::from_secs(2))?;
                if !stopped {
                    return Err(RuntimeError::StartTimeout { pid });
                }
                sys::clear_start_record(&self.paths);
                return Err(RuntimeError::StartupFailed(format!(
                    "启动超时且进程已退出：{}",
                    startup_detail(&self.paths, "")
                )));
            }
            let interval = READY_POLL.min(deadline.saturating_duration_since(Instant::now()));
            if let Some(event) = &wake {
                if let Err(error) = event.wait(&child, interval) {
                    eprintln!("Guard status notification failed, polling: {error}");
                    wake = None;
                }
            } else {
                thread::sleep(interval);
            }
        }
    }

    pub fn stop(&self, timeout: Duration) -> Result<StopReport, RuntimeError> {
        if sys::cleanup_stale(&self.paths)? {
            return Ok(StopReport { already_stopped: true });
        }
        let target = match sys::inspect_record(&self.paths) {
            LockState::Alive(lock) => Some((lock.pid, lock.ctime)),
            _ => sys::active_start(&self.paths)?.map(|r| (r.pid, r.ctime)),
        };
        let (pid, ctime) = target.ok_or(RuntimeError::HostUnknown)?;
        match crate::process::open_live(pid) {
            Ok(None) => return Err(RuntimeError::HostUnknown),
            Ok(Some((handle, created))) if created == ctime => {
                sys::write_stop_flag(&self.paths)?;
                if !wait_exit(&handle, timeout)? {
                    return Err(RuntimeError::StopTimeout { pid });
                }
            }
            _ => {} // The original process exited before the stop request.
        }
        if !sys::cleanup_stale(&self.paths)? {
            return Err(RuntimeError::HostUnknown);
        }
        Ok(StopReport { already_stopped: false })
    }

    pub fn restart(
        &self,
        stop_timeout: Duration,
        start_timeout: Duration,
    ) -> Result<StartReport, RuntimeError> {
        self.stop(stop_timeout)?;
        self.start(start_timeout)
    }

    pub fn deploy(&self, deployment: &Deployment) -> Result<(), DeployError> {
        self.store.verify(deployment)
    }
}

fn reap_failed_start(child: &mut Child, detail: &mut String) {
    let pid = child.id();
    if let Err(error) = child.kill() {
        let warning = format!("无法终止 Guard 子进程（PID {pid}）：{error}");
        eprintln!("{warning}");
        detail.push_str(&format!("。{warning}"));
    }
    if let Err(error) = wait_child(child, REAP_TIMEOUT) {
        let warning = format!("未能确认 Guard 进程已退出（PID {pid}）：{error}");
        eprintln!("{warning}");
        detail.push_str(&format!("。{warning}"));
    }
}

fn wait_child(child: &mut Child, timeout: Duration) -> io::Result<()> {
    let deadline = Instant::now() + timeout;
    while child.try_wait()?.is_none() {
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            return Err(io::Error::new(io::ErrorKind::TimedOut, "等待子进程退出超时"));
        }
        thread::sleep(remaining.min(READY_POLL));
    }
    Ok(())
}

/// Wait on the verified process object, even if Windows later reuses its PID.
fn wait_exit(process: &impl AsRawHandle, timeout: Duration) -> io::Result<bool> {
    let millis = timeout.as_millis().min(u128::from(u32::MAX - 1)) as u32;
    match unsafe { WaitForSingleObject(process.as_raw_handle(), millis) } {
        WAIT_OBJECT_0 => Ok(true),
        WAIT_TIMEOUT => Ok(false),
        _ => Err(io::Error::last_os_error()),
    }
}

fn startup_detail(paths: &RuntimePaths, prefix: &str) -> String {
    let tail = sys::file_tail(&paths.log, 8);
    match (prefix.is_empty(), tail.is_empty()) {
        (true, true) => String::new(),
        (true, false) => tail,
        (false, true) => prefix.to_owned(),
        (false, false) => format!("{prefix}\n{tail}"),
    }
}

fn unix_seconds() -> f64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_secs_f64())
        .unwrap_or(0.0)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn waiting_for_a_live_child_times_out_and_reaping_it_finishes() {
        let root = tempfile::tempdir().unwrap();
        let paths = RuntimePaths::new(root.path(), None);
        paths.ensure().unwrap();
        // 管道保持打开使命令解释器等待输入，全程不执行命令，也不启动孙进程。
        let mut child = Command::new("cmd.exe").args(["/D", "/Q"])
            .creation_flags(CREATE_NO_WINDOW)
            .stdin(Stdio::piped()).stdout(Stdio::null()).stderr(Stdio::null())
            .spawn().unwrap();
        let identity = sys::process_identity(child.id()).unwrap().unwrap();
        sys::write_start_record(&paths, &identity).unwrap();
        let timeout = wait_child(&mut child, Duration::from_millis(25));
        let may_restart = sys::prepare_start(&paths, false);
        let mut detail = String::new();
        reap_failed_start(&mut child, &mut detail);
        assert_eq!(timeout.unwrap_err().kind(), io::ErrorKind::TimedOut);
        assert!(!may_restart.unwrap());
        assert!(detail.is_empty(), "{detail}");
        assert!(child.try_wait().unwrap().is_some());
        assert!(sys::cleanup_stale(&paths).unwrap());
        assert!(sys::read_start_record(&paths).unwrap().is_none());
    }
}
