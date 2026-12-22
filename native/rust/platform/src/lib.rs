//! AeLocalizer platform services.

#[path = "../../src/file_names.rs"]
mod file_names;
mod files;
#[cfg(windows)]
pub mod bridge;
pub mod hosts;
pub mod maintenance;
pub mod secrets;
pub mod settings;
pub mod startup;
pub mod updater;
