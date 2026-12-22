//! Standalone control-plane host for the AeLocalizer managed guard.
//!
//! The Python/Frida guard remains the default backend. This crate is the
//! process and protocol half needed for an opt-in Rust host; the language
//! implementation is injected through `host::LanguagePort` and the built-in
//! port reports unavailable until the Frida paint/popup port is connected.

#![cfg(all(windows, target_env = "msvc"))]

mod adaptation;
mod catalog_picker;
mod catalog_probe;
pub mod host;
pub mod io;
pub mod language;
pub mod mutex;
pub mod popup;
pub mod title;

pub use host::{
    DiscoveryOutcome, EXIT_IDENTITY, EXIT_LOCK_WRITE, EXIT_LOCKED, EXIT_STATUS_WRITE, GuardHost,
    HostConfig, HostExit, LanguageOutcome, LanguagePort, PopupOutcome, PopupPort, TitleOutcome,
    TitlePort, UnavailableLanguage,
};
pub use io::{ControlIoError, ControlPaths};
pub use language::FridaGuardLanguage;
pub use mutex::NamedMutex;
