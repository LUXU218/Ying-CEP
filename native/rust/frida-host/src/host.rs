use std::{
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, Ordering},
        mpsc::{self, Receiver, RecvTimeoutError, SyncSender, TryRecvError, TrySendError},
    },
    thread,
    time::{Duration, Instant},
};

use aelocalizer_frida::Error as FridaError;
use serde_json::Value;

use crate::{
    HostConfig, HostError, HostEvent, HostReady, HostStartupTiming, HostStatus, actor,
    cancel::CancelSlot,
    event::{self, EventReceiver, EventSender},
};

const COMMAND_CAPACITY: usize = 64;

static SUPERVISOR: Mutex<Option<SyncSender<Command>>> = Mutex::new(None);
static ACTOR_FAILURE: Mutex<Option<String>> = Mutex::new(None);

pub(crate) type Reply = mpsc::Sender<Result<Response, HostError>>;
pub(crate) type OpenReply = SyncSender<Result<Option<HostStartupTiming>, HostError>>;

pub(crate) struct RpcTimeout {
    started: Instant,
    budget: Duration,
    queued: AtomicBool,
}

impl RpcTimeout {
    fn new(started: Instant, budget: Duration) -> Self {
        Self { started, budget, queued: AtomicBool::new(true) }
    }

    fn remaining(&self) -> Duration {
        self.budget.saturating_sub(self.started.elapsed())
    }

    // Only the actor or the expiring caller can take the queued request.
    fn for_dispatch(&self) -> Option<Duration> {
        if self.remaining().is_zero() {
            return None;
        }
        self.queued.swap(false, Ordering::AcqRel).then_some(self.budget)
    }

    pub(crate) fn dispatch<T>(
        &self, call: impl FnOnce(Duration) -> Result<T, FridaError>,
    ) -> Result<T, HostError> {
        let budget = self.for_dispatch().ok_or(HostError::RpcQueueTimeout)?;
        // Recheck after claiming the request in case the actor was descheduled.
        let wait = budget.saturating_sub(self.started.elapsed());
        if wait.is_zero() {
            return Err(HostError::RpcQueueTimeout);
        }
        call(wait).map_err(HostError::Frida)
    }

    fn expire(&self) -> HostError {
        if self.queued.swap(false, Ordering::AcqRel) {
            HostError::RpcQueueTimeout
        } else {
            HostError::Frida(FridaError::Timeout("Frida RPC reply (outcome unknown)"))
        }
    }
}

pub(crate) enum Command {
    Open {
        events: EventSender,
        cancel: Arc<CancelSlot>,
        config: HostConfig,
        owner: Arc<AtomicBool>,
        reply: OpenReply,
    },
    Close { terminate: bool, reply: Reply },
    Attach { pid: u32, reconnect: bool, reply: Reply },
    LoadScript { source: String, name: String, reply: Reply },
    UnloadScript { reply: Reply },
    Post { json: String, reply: Reply },
    Rpc {
        method: String,
        args: Vec<Value>,
        timeout: Arc<RpcTimeout>,
        owner: Arc<AtomicBool>,
        reply: Reply,
    },
    Detach { reply: Reply },
    Status { reply: Reply },
}

pub(crate) enum Response {
    Unit,
    Status(HostStatus),
    Value(Value),
}

/// A handle to the process-wide Frida actor.
///
/// Frida core is initialized once per process. `shutdown` closes the current
/// host session (script, session, device manager stay reusable); `terminate`
/// performs the final deinit and cannot be followed by another host in this
/// process. This matches Frida's process-scoped runtime and avoids relying on
/// unsupported re-initialization after `frida_deinit`.
pub struct Host {
    rpc: HostRpcHandle,
    events: EventReceiver,
    cancel: Arc<CancelSlot>,
    config: HostConfig,
    startup: Option<HostStartupTiming>,
    closed: bool,
}

/// Cloneable RPC-only view of an open [`Host`].
///
/// The production guard serves the paint agent and auxiliary popup operations
/// from one loaded script. The auxiliary owner holds this handle instead of a
/// second `Host`; it can only issue RPCs while the session is open and never
/// takes ownership of events, cancellation, or teardown.
#[derive(Clone)]
pub struct HostRpcHandle {
    commands: SyncSender<Command>,
    closed: Arc<AtomicBool>,
    command_timeout: Duration,
}

impl HostRpcHandle {
    /// Identify handles issued by the same logical Host, even though its
    /// supervisor thread is shared between successive hosts.
    pub fn same_host(&self, other: &Self) -> bool {
        Arc::ptr_eq(&self.closed, &other.closed)
    }

    /// The caller's budget includes queue time. Batch reads can request a
    /// longer budget than the session's normal command timeout.
    pub fn rpc(
        &self,
        method: impl Into<String>,
        args: &[Value],
        timeout: Duration,
    ) -> Result<Value, HostError> {
        let timeout = RpcTimeout::new(Instant::now(), timeout);
        self.queue_rpc(method, args.to_vec(), timeout)
    }

    /// Bound a read-only observation's queue and response wait by one deadline.
    /// A request that has already reached the script may still complete there.
    pub fn observe_before(
        &self,
        method: impl Into<String>,
        args: &[Value],
        deadline: Instant,
    ) -> Result<Value, HostError> {
        let start = Instant::now();
        let timeout = RpcTimeout::new(start, deadline.saturating_duration_since(start));
        match self.queue_rpc(method, args.to_vec(), timeout) {
            Err(HostError::RpcQueueTimeout | HostError::Frida(FridaError::Timeout(_))) => {
                Err(HostError::Timeout("RPC"))
            }
            result => result,
        }
    }

    fn queue_rpc(
        &self,
        method: impl Into<String>,
        args: Vec<Value>,
        timeout: RpcTimeout,
    ) -> Result<Value, HostError> {
        if timeout.remaining().is_zero() {
            return Err(HostError::RpcQueueTimeout);
        }
        if self.closed.load(Ordering::Acquire) {
            return Err(HostError::InvalidState("host session closed".to_owned()));
        }
        let timeout = Arc::new(timeout);
        let (reply, response) = mpsc::channel();
        self.commands
            .try_send(Command::Rpc {
                method: method.into(),
                args,
                timeout: timeout.clone(),
                owner: self.closed.clone(),
                reply,
            })
            .map_err(send_error)?;
        match response.recv_timeout(timeout.remaining()) {
            // A reply can arrive while a timed-out waiting thread is descheduled.
            Ok(Ok(Response::Value(_))) if timeout.remaining().is_zero() => Err(timeout.expire()),
            Ok(Ok(Response::Value(value))) => Ok(value),
            Ok(Ok(_)) => Err(HostError::InvalidState("unexpected RPC response".into())),
            Ok(Err(error)) => Err(error),
            Err(RecvTimeoutError::Timeout) => Err(timeout.expire()),
            Err(RecvTimeoutError::Disconnected) => Err(actor_error()),
        }
    }

    pub fn is_open(&self) -> bool {
        !self.closed.load(Ordering::Acquire)
    }
}

impl Host {
    pub fn spawn(config: HostConfig) -> Result<Self, HostError> {
        let commands = supervisor()?;
        let (events, event_rx) = event::channel();
        let cancel = CancelSlot::new();
        // A timed-out caller must not leave an open session in the actor.
        let (reply, response) = mpsc::sync_channel(0);
        let closed = Arc::new(AtomicBool::new(false));
        commands.try_send(Command::Open {
            events, cancel: cancel.clone(), config, owner: closed.clone(), reply,
        }).map_err(send_error)?;
        let startup = receive(response, config.command_timeout, "open")?;
        Ok(Self {
            rpc: HostRpcHandle { commands, closed, command_timeout: config.command_timeout },
            events: event_rx, cancel, config, startup, closed: false,
        })
    }

    /// Wait for the actor's Frida runtime and device to become ready for this
    /// host session.
    pub fn wait_ready(&self, timeout: Duration) -> Result<HostReady, HostError> {
        let ready = self.wait_event(timeout, "ready", |event| {
            matches!(event, HostEvent::Ready { .. } | HostEvent::Stopped)
        })?;
        match ready {
            HostEvent::Ready { frida_version } => Ok(HostReady { frida_version, startup: self.startup }),
            _ => Err(HostError::ActorStopped),
        }
    }

    pub fn attach(&self, pid: u32) -> Result<(), HostError> {
        self.unit("attach", |reply| Command::Attach { pid, reconnect: false, reply })
    }

    pub fn reconnect(&self, pid: u32) -> Result<(), HostError> {
        self.unit("reconnect", |reply| Command::Attach { pid, reconnect: true, reply })
    }

    pub fn load_script(
        &self, source: impl Into<String>, name: impl Into<String>,
    ) -> Result<(), HostError> {
        self.unit("load script", |reply| Command::LoadScript {
            source: source.into(), name: name.into(), reply,
        })
    }

    pub fn unload_script(&self) -> Result<(), HostError> {
        self.unit("unload script", |reply| Command::UnloadScript { reply })
    }

    pub fn post(&self, json: impl Into<String>) -> Result<(), HostError> {
        self.unit("post", |reply| Command::Post { json: json.into(), reply })
    }

    pub fn rpc(
        &self, method: impl Into<String>, args: &[Value], timeout: Duration,
    ) -> Result<Value, HostError> {
        self.rpc_owned(method, args.to_vec(), timeout)
    }

    /// Transfer large dictionary payloads directly into the actor queue.
    /// Both the command and RPC limits run from submission.
    pub fn rpc_owned(
        &self, method: impl Into<String>, args: Vec<Value>, timeout: Duration,
    ) -> Result<Value, HostError> {
        let timeout = RpcTimeout::new(Instant::now(), timeout.min(self.rpc.command_timeout));
        self.rpc.queue_rpc(method, args, timeout)
    }

    pub fn rpc_handle(&self) -> HostRpcHandle {
        self.rpc.clone()
    }

    pub fn detach(&self) -> Result<(), HostError> {
        self.unit("detach", |reply| Command::Detach { reply })
    }

    pub fn status(&self) -> Result<HostStatus, HostError> {
        match self.request("status", self.config.command_timeout, |reply| Command::Status { reply })? {
            Response::Status(status) => Ok(status),
            _ => Err(HostError::InvalidState("unexpected status response".into())),
        }
    }

    pub fn try_event(&self) -> Result<Option<HostEvent>, HostError> {
        match self.events.try_recv() {
            Ok(event) => Ok(event),
            Err(TryRecvError::Empty) => Ok(None),
            Err(TryRecvError::Disconnected) => Err(actor_error()),
        }
    }

    pub fn wait_for_event(
        &self,
        timeout: Duration,
        predicate: impl FnMut(&HostEvent) -> bool,
    ) -> Result<HostEvent, HostError> {
        self.wait_event(timeout, "event", predicate)
    }

    fn wait_event(
        &self, timeout: Duration, context: &'static str, mut predicate: impl FnMut(&HostEvent) -> bool,
    ) -> Result<HostEvent, HostError> {
        let deadline = Instant::now() + timeout;
        loop {
            let remaining = deadline.saturating_duration_since(Instant::now());
            match self.events.recv_timeout(remaining) {
                Ok(HostEvent::Fatal { error }) => return Err(HostError::ActorFailed(error)),
                Ok(event) if predicate(&event) => return Ok(event),
                Ok(_) => {}
                Err(error) => return Err(receive_error(error, context)),
            }
        }
    }

    /// Release this session and keep the Frida runtime available.
    pub fn shutdown(self) -> Result<(), HostError> {
        self.close(false)
    }

    /// Wait for final Frida deinitialization. The runtime cannot then be reused.
    pub fn terminate(self) -> Result<(), HostError> {
        self.close(true)
    }

    fn close(mut self, terminate: bool) -> Result<(), HostError> {
        let context = if terminate { "terminate" } else { "shutdown" };
        let (reply, response) = mpsc::channel();
        self.rpc.commands.try_send(Command::Close { terminate, reply }).map_err(send_error)?;
        self.rpc.closed.store(true, Ordering::Release);
        self.closed = true;
        self.cancel_on_timeout(receive(response, self.config.shutdown_timeout, context)).map(|_| ())
    }

    pub fn cancel_pending(&self) {
        self.cancel.cancel();
    }

    fn cancel_on_timeout<T>(&self, result: Result<T, HostError>) -> Result<T, HostError> {
        if matches!(result, Err(HostError::Timeout(_))) {
            self.cancel.cancel();
        }
        result
    }

    fn unit(&self, context: &'static str, make: impl FnOnce(Reply) -> Command) -> Result<(), HostError> {
        self.request(context, self.config.command_timeout, make).map(|_| ())
    }

    fn request(
        &self, context: &'static str, timeout: Duration, make: impl FnOnce(Reply) -> Command,
    ) -> Result<Response, HostError> {
        let (reply, response) = mpsc::channel();
        self.rpc.commands.try_send(make(reply)).map_err(send_error)?;
        self.cancel_on_timeout(receive(response, timeout, context))
    }
}

impl Drop for Host {
    fn drop(&mut self) {
        if !self.closed {
            let (reply, _) = mpsc::channel();
            let close = Command::Close { terminate: false, reply };
            let sent = self.rpc.commands.try_send(close);
            self.rpc.closed.store(true, Ordering::Release);
            match sent {
                Ok(()) => {}
                // The worker checks the closed flag when it drains a full queue.
                Err(TrySendError::Full(_)) => self.cancel.cancel(),
                Err(TrySendError::Disconnected(_)) => eprintln!("Frida actor stopped before session cleanup"),
            }
        }
    }
}

fn supervisor() -> Result<SyncSender<Command>, HostError> {
    let mut guard = SUPERVISOR
        .lock()
        .map_err(|_| HostError::ActorPanicked("supervisor lock poisoned".to_owned()))?;
    if let Some(commands) = guard.as_ref() {
        return Ok(commands.clone());
    }

    let (commands, receiver) = mpsc::sync_channel(COMMAND_CAPACITY);
    if let Ok(mut failure) = ACTOR_FAILURE.lock() {
        *failure = None;
    }
    let actor_commands = commands.clone();
    thread::Builder::new()
        .name("aeloc-frida-supervisor".to_owned())
        .spawn(move || actor::run(receiver))
        .map_err(HostError::Spawn)?;
    *guard = Some(actor_commands);
    Ok(commands)
}

fn send_error(error: TrySendError<Command>) -> HostError {
    match error {
        TrySendError::Full(_) => HostError::Busy,
        TrySendError::Disconnected(_) => actor_error(),
    }
}

fn actor_error() -> HostError {
    let message = ACTOR_FAILURE
        .lock()
        .ok()
        .and_then(|mut failure| failure.take());
    match message {
        Some(message) => HostError::ActorPanicked(message),
        None => HostError::ActorStopped,
    }
}

pub(crate) fn record_failure(message: String) {
    if let Ok(mut failure) = ACTOR_FAILURE.lock() {
        *failure = Some(message);
    }
}

fn receive_error(error: RecvTimeoutError, context: &'static str) -> HostError {
    match error {
        RecvTimeoutError::Timeout => HostError::Timeout(context),
        RecvTimeoutError::Disconnected => actor_error(),
    }
}

fn receive<T>(
    rx: Receiver<Result<T, HostError>>, wait: Duration, context: &'static str,
) -> Result<T, HostError> {
    rx.recv_timeout(wait).map_err(|e| receive_error(e, context))?
}

pub(crate) fn panic_text(payload: Box<dyn std::any::Any + Send>) -> String {
    if let Some(message) = payload.downcast_ref::<&str>() {
        (*message).to_owned()
    } else if let Some(message) = payload.downcast_ref::<String>() {
        message.clone()
    } else {
        "unknown actor panic".to_owned()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn observation_expires_behind_an_in_flight_rpc() {
        let (commands, queue) = mpsc::sync_channel(COMMAND_CAPACITY);
        let handle = HostRpcHandle {
            commands,
            closed: Arc::new(AtomicBool::new(false)),
            command_timeout: Duration::from_secs(2),
        };
        let (in_flight, started) = mpsc::channel();
        let (resume, blocked) = mpsc::channel();

        thread::scope(|scope| {
            let actor = scope.spawn(move || {
                let Command::Rpc { reply, .. } = queue.recv().unwrap() else {
                    panic!("expected the blocking RPC");
                };
                in_flight.send(()).unwrap();
                blocked.recv().unwrap();
                let _ = reply.send(Ok(Response::Value(Value::Bool(true))));

                let Command::Rpc { timeout, .. } = queue.recv().unwrap() else {
                    panic!("expected the queued observation");
                };
                assert!(timeout.for_dispatch().is_none());

                let Command::Rpc { timeout, reply, .. } = queue.recv().unwrap() else {
                    panic!("expected the next ordinary RPC");
                };
                assert_eq!(timeout.for_dispatch(), Some(Duration::from_secs(1)));
                reply.send(Ok(Response::Value(Value::Bool(true)))).unwrap();
            });
            let first = scope.spawn(|| handle.rpc("ordinary", &[], Duration::from_secs(1)));
            started.recv().unwrap();
            let start = Instant::now();
            let result = handle.observe_before("observe", &[], start + Duration::from_millis(16));
            let spent = start.elapsed();
            resume.send(()).unwrap();
            let next = handle.rpc("ordinary", &[], Duration::from_secs(1));
            assert_eq!(first.join().unwrap().unwrap(), Value::Bool(true));
            actor.join().unwrap();
            assert_eq!(next.unwrap(), Value::Bool(true));
            assert!(matches!(result, Err(HostError::Timeout("RPC"))));
            assert!(
                spent < Duration::from_millis(250),
                "observation took {spent:?}"
            );
        });
    }

    #[test]
    fn expired_ordinary_rpcs_never_reach_the_script_when_the_queue_resumes() {
        let (commands, queue) = mpsc::sync_channel(COMMAND_CAPACITY);
        let config = HostConfig { command_timeout: Duration::from_millis(20), ..HostConfig::default() };
        let host = Host {
            rpc: HostRpcHandle {
                commands,
                closed: Arc::new(AtomicBool::new(false)),
                command_timeout: config.command_timeout,
            },
            events: event::channel().1,
            cancel: CancelSlot::new(),
            config,
            startup: None,
            closed: false,
        };
        let handle = host.rpc_handle();
        thread::scope(|scope| {
            let first = scope.spawn(|| handle.rpc("slow", &[], Duration::from_secs(2)));
            let Command::Rpc { timeout, reply, .. } = queue.recv().unwrap() else {
                panic!("expected the blocking RPC");
            };
            // Keep the actor occupied until both callers have stopped waiting.
            let result = timeout.dispatch(|_| {
                let map = host.rpc_owned("setmap", vec![serde_json::json!({})], Duration::from_secs(1));
                let mode = handle.rpc("mode", &[Value::Bool(true)], Duration::from_millis(20));
                assert!(matches!(map, Err(HostError::RpcQueueTimeout)));
                assert!(matches!(mode, Err(HostError::RpcQueueTimeout)));
                Ok(Response::Value(Value::Bool(true)))
            });
            reply.send(result).unwrap();
            assert_eq!(first.join().unwrap().unwrap(), Value::Bool(true));
        });

        for expected in ["setmap", "mode"] {
            let Command::Rpc { method, timeout, .. } = queue.try_recv().unwrap() else {
                panic!("expected queued {expected}");
            };
            assert_eq!(method, expected);
            let result = timeout.dispatch::<()>(|_| panic!("late {method} reached the script"));
            assert!(matches!(result, Err(HostError::RpcQueueTimeout)));
        }
    }

    #[test]
    fn dispatch_deducts_queue_time_and_marks_a_missing_reply_as_unconfirmed() {
        let start = Instant::now() - Duration::from_secs(2);
        let timeout = RpcTimeout::new(start, Duration::from_secs(3));
        timeout.dispatch(|wait| {
            assert!(!wait.is_zero() && wait <= Duration::from_secs(1));
            let error = timeout.expire();
            assert!(!error.rpc_not_submitted());
            assert!(matches!(error, HostError::Frida(aelocalizer_frida::Error::Timeout(_))));
            Ok(())
        }).unwrap();
    }

    #[test]
    fn either_elapsed_time_or_caller_cancellation_prevents_dispatch() {
        let expired = RpcTimeout::new(Instant::now() - Duration::from_secs(2), Duration::from_secs(1));
        let cancelled = RpcTimeout::new(Instant::now(), Duration::from_secs(1));
        assert!(cancelled.expire().rpc_not_submitted());
        for timeout in [expired, cancelled] {
            let result = timeout.dispatch::<()>(|_| panic!("abandoned RPC was dispatched"));
            assert!(matches!(result, Err(HostError::RpcQueueTimeout)));
        }
    }
}
