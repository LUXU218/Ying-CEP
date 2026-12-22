use std::collections::{BTreeMap, BTreeSet};
use std::io;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use crate::files::{atomic_write, lock_file, parent_directory, read_json};

use crate::prompt::python_json;
use crate::{Glossary, PROMPT_VERSION, TermContext};

#[derive(Default)]
struct CacheData {
    entries: BTreeMap<String, Value>,
    dirty: BTreeSet<String>,
}

#[derive(Clone, Default)]
pub struct Cache {
    path: Option<PathBuf>,
    data: Arc<Mutex<CacheData>>,
}

impl Cache {
    pub fn open(path: impl AsRef<Path>) -> Self {
        let path = path.as_ref();
        if path.as_os_str().is_empty() {
            return Self::default();
        }
        let entries = read_json(path).unwrap_or_else(|error| {
            eprintln!("读取翻译缓存失败：{error}");
            None
        }).unwrap_or_default();
        Self {
            path: Some(path.into()),
            data: Arc::new(Mutex::new(CacheData { entries, dirty: BTreeSet::new() })),
        }
    }

    pub fn key(
        en: &str,
        plugin: &str,
        glossary: &str,
        model: &str,
        effect: &str,
        context: Option<&TermContext>,
    ) -> String {
        let mut hash = Sha256::new();
        let context = match context {
            Some(row) => {
                let mut value = json!(row);
                value.sort_all_objects();
                python_json(&value)
            }
            None => "{}".into(),
        };
        for part in [
            en,
            plugin,
            glossary,
            model,
            PROMPT_VERSION,
            effect,
            &context,
        ] {
            hash.update(part.as_bytes());
            hash.update([0]);
        }
        format!("{:x}", hash.finalize())[..32].into()
    }

    pub fn get(&self, key: &str) -> Option<String> {
        let mut data = self.data.lock().expect("cache data lock");
        match data.entries.get(key) {
            Some(Value::String(text)) => Some(text.clone()),
            Some(value) if !value.is_null() => {
                data.entries.remove(key);
                data.dirty.insert(key.into());
                None
            }
            _ => None,
        }
    }

    pub fn put(&self, key: String, zh: String) {
        let mut data = self.data.lock().expect("cache data lock");
        data.dirty.insert(key.clone());
        data.entries.insert(key, Value::String(zh));
    }

    pub fn pop(&self, key: &str) {
        let mut data = self.data.lock().expect("cache data lock");
        if data.entries.remove(key).is_some() {
            data.dirty.insert(key.into());
        }
    }

    pub fn len(&self) -> usize {
        self.data.lock().expect("cache data lock").entries.len()
    }

    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }

    pub fn flush(&self) -> io::Result<()> {
        let mut data = self.data.lock().expect("cache data lock");
        let Some(path) = self.path.as_ref().filter(|_| !data.dirty.is_empty()) else {
            return Ok(());
        };
        let mut name = path.file_name().ok_or(io::ErrorKind::InvalidInput)?.to_owned();
        name.push(".lock");
        let _lock = lock_file(parent_directory(path), name)?;
        let mut combined: BTreeMap<String, Value> = read_json(path)?.unwrap_or_default();
        for key in &data.dirty {
            if let Some(value) = data.entries.get(key) {
                combined.insert(key.clone(), value.clone());
            } else {
                combined.remove(key);
            }
        }
        atomic_write(path, &serde_json::to_vec(&combined)?)?;
        data.entries = combined;
        data.dirty.clear();
        Ok(())
    }
}

pub fn glossary_version(glossary: &Glossary) -> String {
    let mut hash = Sha256::new();
    for (key, term) in glossary {
        hash.update(key.as_bytes());
        hash.update([0]);
        hash.update(term.zh.as_bytes());
        hash.update([u8::from(term.strict)]);
    }
    format!("{:x}", hash.finalize())[..16].into()
}
