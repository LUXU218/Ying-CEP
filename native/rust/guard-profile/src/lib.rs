pub mod adapt;
pub mod agent;
pub mod difflib;
pub mod disasm;
pub mod pe;
pub mod profile;

pub use agent::{ProductionProfiles, derive_adopted_production, derive_production, render_agent};
pub use pe::{ProfileError, Result};
pub use profile::{
    checkbox_draw_candidate, draw_candidate, effect_title_owner_profile, known_version,
    parade_vtable, popup_profile, require_verified,
};
