//! Safe wrappers for the Windows Frida Core C API.

#[cfg(all(windows, target_env = "msvc"))]
mod cancel;
#[cfg(all(windows, target_env = "msvc"))]
mod device;
#[cfg(all(windows, target_env = "msvc"))]
mod error;
#[cfg(all(windows, target_env = "msvc"))]
mod ffi;
#[cfg(all(windows, target_env = "msvc"))]
mod rpc;
#[cfg(all(windows, target_env = "msvc"))]
mod runtime;
#[cfg(all(windows, target_env = "msvc"))]
mod script;
#[cfg(all(windows, target_env = "msvc"))]
mod session;
#[cfg(all(windows, target_env = "msvc"))]
mod util;

#[cfg(all(windows, target_env = "msvc"))]
pub use {
    cancel::Cancellable, device::{Device, DeviceManager}, error::Error, rpc::RpcClient,
    runtime::Runtime, script::{Script, ScriptMessage}, session::{DetachEvent, Session},
};

/// The single Rust-side Frida version declaration.
///
/// `build.rs` copies this from `version.txt`; `Runtime::new` rejects a linked
/// Frida core whose runtime version differs. Update `version.txt` and the
/// matching DevKit together when upgrading.
pub const FRIDA_VERSION: &str = env!("AELOCALIZER_FRIDA_VERSION");

/// Pump the default GLib main context once without blocking.
#[cfg(all(windows, target_env = "msvc"))]
pub fn pump_once() -> bool {
    util::pump_once()
}
