use std::{
    panic::{AssertUnwindSafe, catch_unwind},
    sync::{Arc, atomic::{AtomicBool, Ordering}, mpsc::{Receiver, RecvTimeoutError}},
    thread::sleep,
    time::{Duration, Instant},
};

use aelocalizer_frida::{Device, DeviceManager, Error, Runtime, Script, Session, pump_once};

use crate::{
    HostConfig, HostError, HostEvent, HostStartupTiming, HostState, HostStatus,
    cancel::{CancelSlot, with_cancel},
    event::EventSender,
    host::{Command, Reply, Response, panic_text, record_failure},
};

type Completion = (Reply, Result<Response, HostError>);

pub(crate) fn run(commands: Receiver<Command>) {
    match catch_unwind(AssertUnwindSafe(|| supervise(&commands))) {
        Err(payload) => record_failure(panic_text(payload)),
        // supervise has dropped the device, manager and runtime before this acknowledgement.
        Ok(Ok(Some((reply, result)))) => { let _ = reply.send(result); }
        Ok(Ok(None)) => {}
        Ok(Err(error)) => {
            for command in commands {
                reject(command, HostError::ActorFailed(error.to_string()));
            }
        }
    }
}

fn supervise(commands: &Receiver<Command>) -> Result<Option<Completion>, Error> {
    let start = Instant::now();
    let runtime = Runtime::new()?;
    let version = runtime.version()?;
    let runtime_init = start.elapsed();
    let start = Instant::now();
    let manager = DeviceManager::new(&runtime)?;
    let device_manager = start.elapsed();
    let start = Instant::now();
    let device = manager.local_device()?;
    let mut startup = Some(HostStartupTiming { runtime_init, device_manager, local_device: start.elapsed() });

    for command in commands {
        match command {
            Command::Open { events, cancel, config, owner, reply } => {
                events.send_critical(HostEvent::Ready { frida_version: version.clone() });
                // The rendezvous fails if the opener has already timed out.
                if reply.send(Ok(startup)).is_err() {
                    continue;
                }
                startup = None;
                let actor = Actor { commands, events, config, owner, cancel, version: &version };
                if let Some(completion) = actor.serve(&device) {
                    return Ok(Some(completion));
                }
            }
            Command::Close { terminate: true, reply } => return Ok(Some((reply, Ok(Response::Unit)))),
            Command::Close { reply, .. } => { let _ = reply.send(Ok(Response::Unit)); }
            other => reject(other, HostError::InvalidState("host is not open".into())),
        }
    }
    Ok(None)
}

struct Actor<'a> {
    commands: &'a Receiver<Command>,
    events: EventSender,
    config: HostConfig,
    owner: Arc<AtomicBool>,
    cancel: Arc<CancelSlot>,
    version: &'a str,
}

// Script borrows Session. End the borrow before detaching or replacing the session.
enum Change {
    Attach(u32, Reply),
    Detach(Reply),
    Close { terminate: bool, reply: Reply },
    Lost(HostEvent),
    Disconnected,
}

impl Actor<'_> {
    fn serve(&self, device: &Device<'_>) -> Option<Completion> {
        let mut session = None;
        loop {
            let (change, mut cleanup) = self.dispatch(session.as_ref());
            if let Some(previous) = session.take() {
                let detached = with_cancel(&self.cancel, |c| previous.detach_with_cancel(c));
                if cleanup.is_err() && let Err(error) = &detached {
                    eprintln!("Frida detach: {error}");
                }
                cleanup = cleanup.and(detached);
                let event = match &change {
                    Change::Lost(event) => event.clone(),
                    _ => HostEvent::SessionDetached { expected: true, detail: None },
                };
                self.events.send_critical(event);
            }
            let result = cleanup.map(|_| Response::Unit).map_err(HostError::Frida);
            match change {
                Change::Attach(pid, reply) => {
                    let attached = result.and_then(|_| {
                        let target = self.attach(device, pid)?;
                        if target.pid() != pid {
                            return Err(HostError::InvalidState(format!("unexpected pid {}", target.pid())));
                        }
                        session = Some(target);
                        self.events.send_critical(HostEvent::Attached { pid });
                        Ok(Response::Unit)
                    });
                    let _ = reply.send(attached);
                }
                Change::Detach(reply) => { let _ = reply.send(result); }
                Change::Close { terminate: true, reply } => return Some((reply, result)),
                Change::Close { reply, .. } => {
                    self.events.send_critical(HostEvent::Stopped);
                    let _ = reply.send(result);
                    return None;
                }
                Change::Lost(_) | Change::Disconnected => {
                    if let Err(error) = result {
                        eprintln!("Frida target cleanup: {error}");
                    }
                    if matches!(change, Change::Disconnected) {
                        return None;
                    }
                }
            }
        }
    }

    fn attach<'a>(&self, device: &'a Device<'_>, pid: u32) -> Result<Session<'a>, Error> {
        with_cancel(&self.cancel, |token| {
            let mut attempts = self.config.attach_retries;
            loop {
                match device.attach_with_cancel(pid, token) {
                    Err(_) if attempts > 1 && !token.is_some_and(|c| c.is_cancelled()) => {
                        attempts -= 1;
                        sleep(self.config.attach_retry_delay);
                    }
                    result => return result,
                }
            }
        })
    }

    fn dispatch(&self, session: Option<&Session<'_>>) -> (Change, Result<(), Error>) {
        let poll = self.config.poll_interval.max(Duration::from_millis(1));
        let mut script: Option<Script<'_>> = None;
        let change = loop {
            pump_once();
            if let Some(target) = session {
                let detail = target.detach_events().try_recv().ok();
                if detail.is_some() || target.is_detached() {
                    break Change::Lost(HostEvent::SessionDetached { expected: false, detail });
                }
            }
            if let Some(agent) = &script {
                if agent.is_destroyed() {
                    break Change::Lost(HostEvent::ScriptDestroyed);
                }
                if let Err(error) = self.drain(agent) {
                    self.events.send_critical(HostEvent::Fatal { error: error.to_string() });
                    break Change::Lost(HostEvent::ScriptDestroyed);
                }
            }
            let command = match self.commands.recv_timeout(poll) {
                Ok(command) => command,
                Err(RecvTimeoutError::Timeout) if self.owner.load(Ordering::Acquire) => {
                    break Change::Disconnected;
                }
                Err(RecvTimeoutError::Timeout) => continue,
                Err(RecvTimeoutError::Disconnected) => break Change::Disconnected,
            };
            match command {
                Command::Close { terminate, reply } => break Change::Close { terminate, reply },
                Command::Attach { pid, reconnect, reply } if reconnect || session.is_none() => {
                    break Change::Attach(pid, reply);
                }
                Command::Detach { reply } if session.is_some() => break Change::Detach(reply),
                Command::Status { reply } => {
                    let state = if script.is_some() { HostState::ScriptLoaded }
                        else if session.is_some() { HostState::Attached } else { HostState::Idle };
                    let _ = reply.send(Ok(Response::Status(HostStatus {
                        frida_version: self.version.into(), state,
                        pid: session.map(Session::pid), script_loaded: script.is_some(),
                    })));
                }
                Command::LoadScript { source, name, reply } if script.is_none() => {
                    let Some(target) = session else {
                        let _ = reply.send(Err(HostError::InvalidState("attach a target first".into())));
                        continue;
                    };
                    let loaded = with_cancel(&self.cancel, |c| {
                        let mut agent = target.create_script_with_cancel(&source, &name, c)?;
                        agent.load_with_cancel(c)?;
                        script = Some(agent);
                        self.events.send_critical(HostEvent::ScriptLoaded);
                        Ok(())
                    });
                    let _ = reply.send(loaded.map(|_| Response::Unit).map_err(HostError::Frida));
                }
                Command::UnloadScript { reply } => {
                    let result = self.unload(&mut script);
                    let _ = reply.send(result.map(|_| Response::Unit).map_err(HostError::Frida));
                }
                Command::Post { json, reply } => {
                    let result = loaded(&script).and_then(|s| Ok(s.post(&json)?));
                    let _ = reply.send(result.map(|_| Response::Unit));
                }
                Command::Rpc { method, args, timeout, owner, reply } => {
                    let result = loaded(&script).and_then(|agent| {
                        // Queued calls from a previous guard must never reach a new script.
                        if !Arc::ptr_eq(&owner, &self.owner) || owner.load(Ordering::Acquire) {
                            return Err(HostError::InvalidState("host session closed".into()));
                        }
                        let client = agent.rpc_client()?;
                        timeout.dispatch(|wait| client.call_with_timeout(&method, &args, wait))
                            .map(Response::Value)
                    });
                    let _ = reply.send(result);
                }
                other => reject(other, HostError::InvalidState("host already in use".into())),
            }
        };
        let cleanup = if matches!(change, Change::Lost(_)) { Ok(()) } else { self.unload(&mut script) };
        (change, cleanup)
    }

    fn drain(&self, agent: &Script<'_>) -> Result<(), Error> {
        while let Some(message) = agent.try_next_message()? {
            self.events.send_message(HostEvent::Message(message));
        }
        Ok(())
    }

    fn unload(&self, script: &mut Option<Script<'_>>) -> Result<(), Error> {
        if let Some(agent) = script {
            with_cancel(&self.cancel, |c| agent.unload_with_cancel(c))?;
            *script = None;
        }
        Ok(())
    }
}

fn loaded<'a>(script: &'a Option<Script<'_>>) -> Result<&'a Script<'a>, HostError> {
    script.as_ref().ok_or_else(|| HostError::InvalidState("script is not loaded".into()))
}

fn reject(command: Command, error: HostError) {
    let reply = match command {
        Command::Open { events, reply, .. } => {
            events.send_critical(HostEvent::Fatal { error: error.to_string() });
            let _ = reply.send(Err(error));
            return;
        }
        Command::Close { reply, .. } | Command::Attach { reply, .. }
        | Command::LoadScript { reply, .. } | Command::UnloadScript { reply }
        | Command::Post { reply, .. } | Command::Rpc { reply, .. }
        | Command::Detach { reply } | Command::Status { reply } => reply,
    };
    let _ = reply.send(Err(error));
}
