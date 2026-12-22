//! Dictionary mapping validation and byte-based cache, ported from
//! `LanguageEngine._map` / `_refresh_mapping`.
//!
//! The cache compares source bytes rather than mtimes because AE settings
//! editors can replace a file while preserving size and timestamp.

use std::{
    collections::BTreeMap,
    fs, io,
    path::{Path, PathBuf},
};

use serde_json::Value;

pub const SCOPE_KEY: &str = "\u{1f}plugin_scope";
pub const TITLE_KEY: &str = "\u{1f}effect_titles";
pub const SCOPED_FLAG: &str = "\u{1f}scoped_popup_in_payload";

pub type Mapping = BTreeMap<String, Value>;

#[derive(PartialEq, Eq)]
struct Sources {
    base: Vec<u8>,
    scoped: Option<Vec<u8>>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct MappingRefresh {
    pub ready: bool,
    pub changed: bool,
}

#[derive(Debug, thiserror::Error)]
pub enum MappingError {
    #[error("map-read:{0}")]
    Read(String),
    #[error("not-dict")]
    NotDict,
    #[error("invalid-plugin-scope")]
    InvalidPluginScope,
}

pub struct MappingLoader {
    paths: (PathBuf, PathBuf),
    mapping: Mapping,
    map_error: String,
    sources: Option<Sources>,
    parse_count: u64,
}

impl MappingLoader {
    pub fn new(engine_dict: impl Into<PathBuf>) -> Self {
        Self {
            paths: mapping_paths(&engine_dict.into()),
            mapping: Mapping::new(),
            map_error: String::new(),
            sources: None,
            parse_count: 0,
        }
    }

    pub fn mapping(&self) -> &Mapping {
        &self.mapping
    }

    pub fn map_error(&self) -> &str {
        &self.map_error
    }

    /// Number of JSON documents parsed. Exposed for cache regression tests.
    pub fn parse_count(&self) -> u64 {
        self.parse_count
    }

    /// Only commit a validated base. A failed optional overlay is retried next poll.
    pub fn refresh(&mut self) -> MappingRefresh {
        match self.reload() {
            Ok(changed) => {
                self.map_error.clear();
                MappingRefresh { ready: true, changed }
            }
            Err(error) => {
                self.map_error = error;
                MappingRefresh { ready: false, changed: false }
            }
        }
    }

    fn reload(&mut self) -> Result<bool, String> {
        let base = fs::read(&self.paths.0).map_err(|e| read_error(&e))?;
        let scoped = match fs::read(&self.paths.1) {
            Ok(data) => Some(data),
            Err(e) if e.kind() == io::ErrorKind::NotFound => None,
            Err(e) => {
                eprintln!("read {}: {e}", self.paths.1.display());
                None
            }
        };
        let sources = Sources { base, scoped };
        if self.sources.as_ref() == Some(&sources) {
            return Ok(false);
        }

        let Value::Object(base) = self.parse(&sources.base).map_err(|e| e.to_string())? else {
            return Err(MappingError::NotDict.to_string());
        };
        let embedded = base.get(SCOPED_FLAG) == Some(&Value::Bool(true));
        let mut mapping = Mapping::new();
        for (key, value) in base {
            match key.as_str() {
                TITLE_KEY => {
                    let translations = value["translations"].as_object();
                    if !translations.is_some_and(|items| items.iter().all(|(k, v)| {
                        !k.is_empty() && v.as_str().is_some_and(|s| !s.is_empty())
                    })) || !(value["scope"].is_null() || valid_scope(&value["scope"])) {
                        return Err("invalid-effect-titles".into());
                    }
                }
                SCOPE_KEY if !valid_scope(&value) => {
                    return Err(MappingError::InvalidPluginScope.to_string());
                }
                SCOPE_KEY => {}
                _ if !valid_entry(&key, &value, false) => continue,
                _ => {}
            }
            mapping.insert(key, value);
        }
        let mut cacheable = true;
        if !embedded && let Some(bytes) = &sources.scoped {
            match self.parse(bytes) {
                Ok(Value::Object(rows)) => mapping.extend(rows.into_iter().take(3000)
                    .filter(|(key, value)| valid_entry(key, value, true))),
                Ok(_) => eprintln!("scoped_popup.json: expected an object"),
                Err(error) => {
                    eprintln!("scoped_popup.json: {error}");
                    cacheable = false;
                }
            }
        }
        self.sources = cacheable.then_some(sources);
        let changed = mapping != self.mapping;
        if changed {
            self.mapping = mapping;
        }
        Ok(changed)
    }

    fn parse(&mut self, bytes: &[u8]) -> Result<Value, MappingError> {
        self.parse_count += 1;
        serde_json::from_slice(bytes).map_err(|error| MappingError::Read(short(&error.to_string())))
    }
}

fn valid_scope(value: &Value) -> bool {
    value.as_array().is_some_and(|names| names.iter().all(|name| {
        name.as_str().is_some_and(|s| !s.is_empty() && !s.contains('\u{1f}'))
    }))
}

fn valid_entry(key: &str, value: &Value, scoped: bool) -> bool {
    let Some(text) = value.as_str().filter(|s| !s.is_empty()) else {
        return false;
    };
    if !key.contains('\u{1f}') {
        return !scoped && !key.is_empty();
    }
    let mut count = 0;
    for part in key.split('\u{1f}') {
        if part.is_empty() {
            return false;
        }
        count += 1;
    }
    (count == 3 || (!scoped && count == 4 && key.starts_with("param\u{1f}")))
        && text.chars().count() <= 120
        && !text.contains(['|', '\n', '\r', '\0', '\u{1f}'])
}

fn read_error(error: &std::io::Error) -> String {
    MappingError::Read(short(&error.to_string())).to_string()
}

fn short(value: &str) -> String {
    value.chars().take(120).collect()
}

pub fn mapping_paths(engine_dict: &Path) -> (PathBuf, PathBuf) {
    (
        engine_dict.join("extra_overrides.json"),
        engine_dict.join("scoped_popup.json"),
    )
}
