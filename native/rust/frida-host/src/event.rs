use std::{
    collections::VecDeque,
    sync::{Arc, Condvar, Mutex},
    time::{Duration, Instant},
};

use aelocalizer_frida::{DetachEvent, ScriptMessage};

/// Capacity for script messages. Lifecycle events use a separate queue so a
/// flooding script can never hide Ready/Attached/Detached/Stopped/Fatal.
pub(crate) const MESSAGE_CAPACITY: usize = 1024;

/// Event stream produced by the host actor. Events and command replies are
/// separate channels so a UI can poll messages without blocking control calls.
#[derive(Clone, Debug)]
pub enum HostEvent {
    Ready {
        frida_version: String,
    },
    Attached {
        pid: u32,
    },
    ScriptLoaded,
    /// Frida destroyed the loaded script while its session was still attached.
    ScriptDestroyed,
    Message(ScriptMessage),
    SessionDetached {
        expected: bool,
        detail: Option<DetachEvent>,
    },
    Stopped,
    Fatal {
        error: String,
    },
    /// Script message overflow. The count coalesces all messages dropped since
    /// the previous notification; lifecycle events are never counted here.
    MessagesDropped {
        count: u64,
    },
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum HostState {
    Idle,
    Attached,
    ScriptLoaded,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct HostStatus {
    pub frida_version: String,
    pub state: HostState,
    pub pid: Option<u32>,
    pub script_loaded: bool,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct HostReady {
    pub frida_version: String,
    /// Process initialization timings are returned with the first successful open.
    pub startup: Option<HostStartupTiming>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct HostStartupTiming {
    pub runtime_init: Duration,
    pub device_manager: Duration,
    pub local_device: Duration,
}

pub(crate) struct EventSender {
    inner: Arc<EventInner>,
}

pub(crate) struct EventReceiver {
    inner: Arc<EventInner>,
}

struct EventInner {
    state: Mutex<EventState>,
    changed: Condvar,
}

struct EventState {
    critical: VecDeque<HostEvent>,
    messages: VecDeque<HostEvent>,
    dropped: u64,
    closed: bool,
}

pub(crate) fn channel() -> (EventSender, EventReceiver) {
    let inner = Arc::new(EventInner {
        state: Mutex::new(EventState {
            critical: VecDeque::new(),
            messages: VecDeque::new(),
            dropped: 0,
            closed: false,
        }),
        changed: Condvar::new(),
    });
    (
        EventSender {
            inner: Arc::clone(&inner),
        },
        EventReceiver { inner },
    )
}

impl EventSender {
    /// Lifecycle/error events are never dropped. They are small and produced
    /// only by the actor state machine, not by arbitrary script traffic.
    pub(crate) fn send_critical(&self, event: HostEvent) {
        let Ok(mut state) = self.inner.state.lock() else {
            return;
        };
        if !state.closed {
            state.critical.push_back(event);
            self.inner.changed.notify_all();
        }
    }

    /// Script messages use a bounded queue. On overflow the newest message is
    /// dropped and a coalesced `MessagesDropped` event is delivered before
    /// the queued messages are drained, so data loss is never silent.
    pub(crate) fn send_message(&self, event: HostEvent) {
        let Ok(mut state) = self.inner.state.lock() else {
            return;
        };
        if state.closed {
            return;
        }
        if state.messages.len() < MESSAGE_CAPACITY {
            state.messages.push_back(event);
        } else {
            state.dropped = state.dropped.saturating_add(1);
        }
        self.inner.changed.notify_all();
    }
}

impl Drop for EventSender {
    fn drop(&mut self) {
        if let Ok(mut state) = self.inner.state.lock() {
            state.closed = true;
            self.inner.changed.notify_all();
        }
    }
}

impl EventReceiver {
    pub(crate) fn recv_timeout(
        &self,
        timeout: Duration,
    ) -> Result<HostEvent, std::sync::mpsc::RecvTimeoutError> {
        let start = Instant::now();
        let mut state = self
            .inner
            .state
            .lock()
            .map_err(|_| std::sync::mpsc::RecvTimeoutError::Disconnected)?;
        loop {
            if let Some(event) = pop_next(&mut state) {
                return Ok(event);
            }
            if state.closed {
                return Err(std::sync::mpsc::RecvTimeoutError::Disconnected);
            }
            let elapsed = start.elapsed();
            if elapsed >= timeout {
                return Err(std::sync::mpsc::RecvTimeoutError::Timeout);
            }
            let (next, _) = self
                .inner
                .changed
                .wait_timeout(state, timeout - elapsed)
                .map_err(|_| std::sync::mpsc::RecvTimeoutError::Disconnected)?;
            state = next;
        }
    }

    pub(crate) fn try_recv(&self) -> Result<Option<HostEvent>, std::sync::mpsc::TryRecvError> {
        use std::sync::mpsc::{RecvTimeoutError, TryRecvError};
        match self.recv_timeout(Duration::ZERO) {
            Ok(event) => Ok(Some(event)),
            Err(RecvTimeoutError::Timeout) => Err(TryRecvError::Empty),
            Err(RecvTimeoutError::Disconnected) => Err(TryRecvError::Disconnected),
        }
    }
}

fn pop_next(state: &mut EventState) -> Option<HostEvent> {
    if let Some(event) = state.critical.pop_front() {
        return Some(event);
    }
    if state.dropped > 0 {
        let count = std::mem::take(&mut state.dropped);
        return Some(HostEvent::MessagesDropped { count });
    }
    state.messages.pop_front()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn message(index: usize) -> HostEvent {
        HostEvent::Message(ScriptMessage {
            json: format!("m{index}"),
            data: None,
        })
    }

    #[test]
    fn overflow_is_bounded_and_reported_before_queued_messages() {
        let (sender, receiver) = channel();
        sender.send_critical(HostEvent::Ready {
            frida_version: "test".to_owned(),
        });
        for index in 0..MESSAGE_CAPACITY + 3 {
            sender.send_message(message(index));
        }
        assert!(matches!(
            receiver.try_recv().unwrap(),
            Some(HostEvent::Ready { .. })
        ));
        assert!(matches!(
            receiver.try_recv().unwrap(),
            Some(HostEvent::MessagesDropped { count: 3 })
        ));
        let mut received = 0;
        while let Ok(Some(_)) = receiver.try_recv() {
            received += 1;
        }
        assert_eq!(received, MESSAGE_CAPACITY);
    }

    #[test]
    fn critical_events_survive_message_flood_and_close_is_visible_after_drain() {
        let (sender, receiver) = channel();
        for index in 0..MESSAGE_CAPACITY * 2 {
            sender.send_message(message(index));
        }
        sender.send_critical(HostEvent::SessionDetached {
            expected: false,
            detail: None,
        });
        assert!(matches!(
            receiver.try_recv().unwrap(),
            Some(HostEvent::SessionDetached { .. })
        ));
        drop(sender);
        let mut saw_overflow = false;
        while let Ok(Some(event)) = receiver.try_recv() {
            if matches!(event, HostEvent::MessagesDropped { .. }) {
                saw_overflow = true;
            }
        }
        assert!(saw_overflow);
        assert!(receiver.try_recv().is_err());
    }

    #[test]
    fn wait_timeout_does_not_lose_late_events() {
        let (sender, receiver) = channel();
        let handle = std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(20));
            sender.send_critical(HostEvent::Stopped);
        });
        assert!(matches!(
            receiver.recv_timeout(Duration::from_millis(1)),
            Err(std::sync::mpsc::RecvTimeoutError::Timeout)
        ));
        assert!(matches!(
            receiver.recv_timeout(Duration::from_secs(1)).unwrap(),
            HostEvent::Stopped
        ));
        handle.join().unwrap();
    }
}
