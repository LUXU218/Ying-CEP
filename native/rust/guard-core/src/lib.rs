//! Pure business core extracted from the Python managed guard.
//!
//! This crate owns the control protocol, host identity validation, dictionary
//! mapping/cache, capture publishing and the UI-side engine session state
//! machine. It does not open Frida, touch AE windows, build JavaScript
//! payloads, or replace the Python default backend.

#[cfg(all(windows, target_env = "msvc"))]
mod process;
#[cfg(all(windows, target_env = "msvc"))]
pub mod atomic;
#[cfg(all(windows, target_env = "msvc"))]
pub mod capture;
#[cfg(all(windows, target_env = "msvc"))]
pub mod control;
#[cfg(all(windows, target_env = "msvc"))]
pub mod identity;
#[cfg(all(windows, target_env = "msvc"))]
pub mod mapping;
pub mod session;

#[cfg(all(windows, target_env = "msvc"))]
pub use control::{CONTROL_VERSION, ControlState, EngineMode, PROTOCOL, RequestOutcome};
#[cfg(all(windows, target_env = "msvc"))]
pub use identity::{
    HostGone, HostIdentity, HostProbe, HostStatus, ProductionProbe, process_identity,
    validate_production_host,
};
