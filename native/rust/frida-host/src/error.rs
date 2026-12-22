use std::{io, time::Duration};

/// Errors crossing the host actor boundary. Frida errors from the actor are
/// preserved so callers can distinguish an RPC timeout from a dead actor.
#[derive(Debug, thiserror::Error)]
pub enum HostError {
    #[error("Frida error: {0}")]
    Frida(#[from] aelocalizer_frida::Error),
    #[error("Frida host actor is not running")]
    ActorStopped,
    #[error("Frida host actor failed: {0}")]
    ActorFailed(String),
    #[error("Frida host actor panicked: {0}")]
    ActorPanicked(String),
    #[error("Frida host {0} timed out")]
    Timeout(&'static str),
    #[error("Frida RPC timed out before dispatch (not submitted)")]
    RpcQueueTimeout,
    #[error("invalid host state: {0}")]
    InvalidState(String),
    #[error("Frida host command queue is full")]
    Busy,
    #[error("Frida host reply channel closed")]
    ReplyClosed,
    #[error("failed to start Frida host thread: {0}")]
    Spawn(#[source] io::Error),
}

impl HostError {
    /// These queue failures guarantee that the script never received the RPC.
    pub fn rpc_not_submitted(&self) -> bool {
        matches!(self, Self::RpcQueueTimeout | Self::Busy)
    }
}

/// Timeouts and retry policy for one host actor.
#[derive(Clone, Copy, Debug)]
pub struct HostConfig {
    /// Maximum time a normal command waits for the actor reply.
    pub command_timeout: Duration,
    /// Maximum time shutdown waits for unload/detach/deinit to finish.
    pub shutdown_timeout: Duration,
    /// Attach attempts before reporting the Frida error.
    pub attach_retries: usize,
    /// Delay between attach attempts.
    pub attach_retry_delay: Duration,
    /// Maximum time the actor blocks waiting for a command between GLib pumps.
    pub poll_interval: Duration,
}

impl Default for HostConfig {
    fn default() -> Self {
        Self {
            command_timeout: Duration::from_secs(15),
            shutdown_timeout: Duration::from_secs(15),
            attach_retries: 20,
            attach_retry_delay: Duration::from_millis(100),
            poll_interval: Duration::from_millis(10),
        }
    }
}
