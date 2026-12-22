//! Frida language session used by the opt-in Rust managed guard.
//!
//! This crate owns *transport and lifecycle* only: it loads a caller-provided
//! agent script, drives the same RPC names as the verified Python agent
//! (`ready`/`mode`/`stats`/`observe`/`setmap`), receives script messages and
//! releases the script/session. It does not build or modify the AE hook
//! profiles and never reports a localized session ready without an agent that
//! acknowledges `ready`.

#![cfg(all(windows, target_env = "msvc"))]

mod agent;
mod session;

pub use agent::{Agent, AgentError};
pub use session::{
    AgentFactory, CloseReport, FridaLanguage, LanguageConfig, LanguageTarget, Mapping,
    SessionOutcome, SessionPhase,
};
