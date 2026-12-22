//! Rust ownership and effect-title localization core.
//!
//! The module separates three concerns:
//! * `registry`: read-only effect catalog (display name, match name, category);
//! * `ownership`: address/effect/parameter ownership, alias blocking and the
//!   write ledger that prevents cross-effect or duplicate writes;
//! * `title`: the effect-title state machine and an opt-in Frida backend that
//!   loads the verified native `CTopicPane` hook. The hook changes only the
//!   text returned to the UI and restores it before unload.

#![cfg(windows)]

mod agent_title;
mod frida_title;
mod ownership;
mod registry;
mod title;

pub use agent_title::{AgentTitleBackend, TITLE_AGENT_EXTENSION, TitleRpc};
pub use frida_title::{FridaTitleBackend, main_editor_window, render_title_agent, request_main_window_redraw};
pub use ownership::{
    EffectScope, LedgerError, OwnedParameter, OwnerKey, OwnershipRegistry, OwnershipReport,
    SharedLedger, WriteLedger,
};
pub use registry::{
    CatalogEntry, EffectRecord, RegistryError, RegistryLayout, fit_registry, read_effects,
};
pub use title::{
    BrokerError, EffectBroker, EffectOwner, Phase, RestoreReport, TitleBackend, TitleError,
    TitleMap, TitleRecord, TitleStats,
};

use serde::{Deserialize, Serialize};

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Target {
    pub pid: u32,
    pub creation_time: u64,
    pub image: String,
}

impl Target {
    pub fn new(pid: u32, creation_time: u64, image: impl Into<String>) -> Self {
        Self {
            pid,
            creation_time,
            image: image.into(),
        }
    }

    pub fn validate(&self) -> Result<(), String> {
        if self.pid == 0 || self.creation_time == 0 || self.image.is_empty() {
            return Err("effect-target:invalid".into());
        }
        let actual = aelocalizer_guard_core::process_identity(self.pid)
            .map_err(|_| "effect-target:gone".to_owned())?
            .ok_or_else(|| "effect-target:unknown".to_owned())?;
        if actual.ctime != self.creation_time
            || !actual.image.eq_ignore_ascii_case(
                &aelocalizer_guard_core::identity::normalize_image(&self.image),
            )
            || !actual.image.ends_with(r"\afterfx.exe")
        {
            return Err("effect-target:mismatch".into());
        }
        Ok(())
    }
}
