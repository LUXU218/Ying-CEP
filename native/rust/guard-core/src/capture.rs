//! Capture snapshot publishing, ported from `_write_capture`.
//!
//! One session owns these five files. They are cleared when a new managed
//! session starts so the capture page cannot show a previous AE session.

use std::{fs, io, path::Path};

use serde::Serialize;
use serde_json::{Map, Value, json};

use crate::atomic::atomic_write;

pub const CAPTURE_FILES: [&str; 5] = [
    "all_param_names.json",
    "renamed_names.json",
    "rename_miss.json",
    "enum_missing.json",
    "label_diagnostics.json",
];

#[derive(Debug, thiserror::Error)]
#[error("capture publish failed: {0}")]
pub struct CaptureError(String);

pub fn write_capture(out_dir: &Path, observation: &Value) -> Result<(), CaptureError> {
    let observation = observation
        .as_object()
        .ok_or_else(|| CaptureError("observation is not an object".to_owned()))?;
    let keys = |key| -> Result<Vec<&String>, CaptureError> {
        Ok(sorted_rows(observation, key)?.into_iter().map(|(key, _)| key).collect())
    };
    let miss: Vec<Value> = sorted_rows(observation, "miss")?.into_iter().take(2000)
        .map(|(key, value)| {
            let why: String = value_text(value).chars().take(40).collect();
            json!({"en": key, "why": why})
        })
        .collect();
    let empty = json!([]);
    let array = |name: &str| observation.get(name).filter(|v| !v.is_null()).unwrap_or(&empty);
    #[derive(Serialize)]
    struct Diagnostics<'a> {
        rows: &'a Value,
        miss: &'a [Value],
        scopes: &'a Value,
        host: Option<&'a Value>,
        popup_definitions: &'a Value,
    }
    let diagnostics = Diagnostics {
        rows: array("diagnostics"),
        miss: &miss,
        scopes: array("scopes"),
        host: observation.get("host"),
        popup_definitions: array("popup_definitions"),
    };
    let payloads = [
        serde_json::to_vec(&keys("seen")?),
        serde_json::to_vec(&keys("applied")?),
        serde_json::to_vec(&miss),
        serde_json::to_vec(&keys("enum_seen")?),
        serde_json::to_vec(&diagnostics),
    ];
    let mut first_error = None;
    for (name, payload) in CAPTURE_FILES.into_iter().zip(payloads) {
        if let Err(e) = payload.map_err(io::Error::other)
            .and_then(|bytes| atomic_write(&out_dir.join(name), &bytes))
        {
            first_error.get_or_insert_with(|| CaptureError(format!("{name}: {e}")));
        }
    }
    first_error.map_or(Ok(()), Err)
}

pub fn clear_capture(out_dir: &Path) {
    for name in CAPTURE_FILES {
        if let Err(e) = fs::remove_file(out_dir.join(name))
            && e.kind() != io::ErrorKind::NotFound
        {
            eprintln!("clear {name}: {e}");
        }
    }
}

fn sorted_rows<'a>(
    object: &'a Map<String, Value>, name: &str,
) -> Result<Vec<(&'a String, &'a Value)>, CaptureError> {
    let Some(value) = object.get(name) else { return Ok(Vec::new()) };
    if value.is_null() || value.as_array().is_some_and(Vec::is_empty) {
        return Ok(Vec::new());
    }
    let rows = value.as_object().ok_or_else(|| CaptureError(format!("{name} is not an object")))?;
    let mut rows: Vec<_> = rows.iter().collect();
    rows.sort_unstable_by_key(|(key, _)| *key);
    Ok(rows)
}

fn value_text(value: &Value) -> String {
    match value {
        Value::Null => "None".to_owned(),
        Value::Bool(true) => "True".to_owned(),
        Value::Bool(false) => "False".to_owned(),
        Value::String(text) => text.clone(),
        other => other.to_string(),
    }
}
