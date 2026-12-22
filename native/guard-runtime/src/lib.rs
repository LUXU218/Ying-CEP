//! Deployment, startup and shutdown of the Windows guard.

#![cfg(windows)]

// Both standalone workspaces compile the same process and file primitives.
#[path = "../../rust/guard-core/src/process.rs"]
mod process;
#[path = "../../rust/guard-core/src/atomic.rs"]
mod atomic;

pub mod deploy;
pub mod lifecycle;
pub mod sys;

pub use deploy::{
    CurrentPointer, DeployError, Deployment, HOST_BINARY, Installed, Manifest, RuntimeStore,
};
pub use lifecycle::{
    GuardRuntime, RuntimeError, RuntimePhase, RuntimeSnapshot, StartReport, StopReport,
};
pub use sys::{
    HostGone, HostIdentity, LockRecord, LockState, RuntimePaths, StatusSnapshot, process_identity,
    runtime_in_use,
};
