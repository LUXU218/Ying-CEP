//! Host identity and tri-state liveness checks.
//!
//! `dead` is only reported for a definitive process exit/PID absence.
//! Access-denied and temporary query failures stay `unknown` so callers never
//! authorize cleanup from an inconclusive probe.

use serde_json::Value;

pub use crate::process::{HostGone, HostIdentity, normalize_image, process_identity, same_identity};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum HostStatus {
    Alive,
    Dead,
    Unknown,
}

/// Python protocol: an integer, or a definite 16-hex string; decimal strings
/// must not be interpreted as hex first. Invalid values map to zero.
pub fn parse_ctime(value: Option<&Value>) -> u64 {
    match value {
        Some(Value::Number(number)) => number.as_u64().unwrap_or(0),
        Some(Value::String(text)) if !text.is_empty() => {
            let text = text.trim();
            if text.len() == 16
                && let Ok(value) = u64::from_str_radix(text, 16)
            {
                return value;
            }
            if text.bytes().all(|byte| byte.is_ascii_digit()) {
                return text.parse().unwrap_or(0);
            }
            u64::from_str_radix(text, 16).unwrap_or(0)
        }
        _ => 0,
    }
}

pub fn validate_production_host(value: &Value) -> Option<HostIdentity> {
    let pid = u32::try_from(value["pid"].as_u64()?).ok()?;
    let ctime = parse_ctime(value.get("ctime"));
    let image = value["image"].as_str()?;
    if ctime == 0 || image.is_empty() {
        return None;
    }
    let actual = process_identity(pid).ok()??;
    (actual.ctime == ctime && actual.image.ends_with(r"\afterfx.exe")
        && actual.image == normalize_image(image)).then_some(actual)
}

pub trait HostProbe: Send + Sync {
    fn validate(&self, value: &Value) -> Option<HostIdentity>;
    fn status(&self, host: &HostIdentity) -> HostStatus;
}

#[derive(Clone, Copy, Debug, Default)]
pub struct ProductionProbe;

impl HostProbe for ProductionProbe {
    fn validate(&self, value: &Value) -> Option<HostIdentity> {
        validate_production_host(value)
    }

    fn status(&self, host: &HostIdentity) -> HostStatus {
        match process_identity(host.pid) {
            Err(HostGone) => HostStatus::Dead,
            Ok(None) => HostStatus::Unknown,
            Ok(Some(actual)) if same_identity(&actual, host) => HostStatus::Alive,
            Ok(Some(_)) => HostStatus::Dead,
        }
    }
}
