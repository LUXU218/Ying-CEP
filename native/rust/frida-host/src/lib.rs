//! Single-actor native host for the Rust Frida engine.
//!
//! All Frida objects live on one dedicated thread. Callers only hold a bounded
//! command channel and an event receiver; no `Device`, `Session`, `Script`, or
//! `Runtime` is `Send`. This is the P2.2 lifecycle boundary. It is intentionally
//! not wired into the UI or the default EngineBackend.

#![cfg(all(windows, target_env = "msvc"))]

mod actor;
mod cancel;
mod error;
mod event;
mod host;

pub use aelocalizer_frida::{DetachEvent, FRIDA_VERSION, ScriptMessage};
pub use error::{HostConfig, HostError};
pub use event::{HostEvent, HostReady, HostStartupTiming, HostState, HostStatus};
pub use host::{Host, HostRpcHandle};
