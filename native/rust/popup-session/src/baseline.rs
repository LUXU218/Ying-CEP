//! Persistent popup baseline.
//!
//! A translated definition may still be in memory when the guard restarts.
//! The baseline records the pre-translation bytes together with the exact
//! owner (address/GUID/parent/stream pointer), so a later session can restore
//! English only when the same live record is back. A recycled pointer never
//! inherits another record's original text.

use std::{
    collections::BTreeMap,
    fs,
    io::{self, Write},
    path::{Path, PathBuf},
};

use serde::{Deserialize, Serialize};

use aelocalizer_popup_write::RecordIdentity;

pub const BASELINE_RELATIVE: &str = "guard_runtime/popup_baseline.json";

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct BaselineEntry {
    pub raw: String,
    #[serde(default)]
    pub last: String,
    #[serde(default)]
    pub capacity: u64,
    #[serde(default)]
    pub address: u64,
    #[serde(default)]
    pub guid: String,
    #[serde(default)]
    pub parent: u64,
    #[serde(default)]
    pub pointer: u64,
}

impl BaselineEntry {
    /// Legacy keys can also contain separators. Only a matching address and
    /// pointer identify the four trailing fields as a process-specific suffix.
    fn owner_process(&self, key: &str) -> Option<(u32, u64)> {
        let mut fields = key.rsplitn(5, '|');
        let pointer = u64::from_str_radix(fields.next()?, 16).ok()?;
        let address = u64::from_str_radix(fields.next()?, 16).ok()?;
        let created = fields.next()?.parse().ok()?;
        let pid = fields.next()?.parse().ok()?;
        fields.next()?;
        (address == self.address && pointer == self.pointer).then_some((pid, created))
    }

    pub fn from_identity(identity: &RecordIdentity, raw: &[u8]) -> Self {
        Self {
            raw: hex::encode(raw),
            last: String::new(),
            capacity: raw.len() as u64 + 1,
            address: identity.address,
            guid: identity.guid.clone(),
            parent: identity.parent,
            pointer: identity.pointer,
        }
    }

    pub fn matches_owner(&self, identity: &RecordIdentity) -> bool {
        self.address == identity.address
            && self.parent == identity.parent
            && self.pointer == identity.pointer
            && self.guid.eq_ignore_ascii_case(&identity.guid)
    }

    pub(crate) fn covers_hex(&self, hex: &str) -> bool {
        self.raw.eq_ignore_ascii_case(hex) || (!self.last.is_empty() && self.last.eq_ignore_ascii_case(hex))
    }
}

pub fn baseline_key(identity: &str, effect: &str, parameter: &str) -> String {
    format!("{identity}|{effect}|{parameter}")
}

#[derive(Clone, Debug)]
pub struct BaselineStore {
    path: PathBuf,
    entries: BTreeMap<String, BaselineEntry>,
    load_error: Option<String>,
}

impl BaselineStore {
    pub fn load(data_root: &Path) -> Self {
        let path = data_root.join(BASELINE_RELATIVE);
        let mut store = Self { path, entries: BTreeMap::new(), load_error: None };
        store.refresh();
        store
    }

    fn refresh(&mut self) -> bool {
        let loaded = fs::read(&self.path).and_then(|raw| serde_json::from_slice(&raw).map_err(io::Error::other));
        match loaded {
            Ok(entries) => self.entries = entries,
            // Keep originals held in memory if another guard removed the file.
            Err(error) if error.kind() == io::ErrorKind::NotFound => {}
            Err(error) => {
                eprintln!("baseline-read:{error}");
                self.load_error = Some(error.to_string());
                return false;
            }
        }
        self.load_error = None;
        true
    }

    pub fn path(&self) -> &Path {
        &self.path
    }

    pub fn get(&self, key: &str) -> Option<&BaselineEntry> {
        self.entries.get(key)
    }

    pub fn insert(&mut self, key: String, entry: BaselineEntry) {
        self.entries.insert(key, entry);
    }

    pub(crate) fn remove(&mut self, key: &str) {
        self.entries.remove(key);
    }

    pub(crate) fn discard_exited(&mut self, pid: u32, creation_time: u64) -> io::Result<()> {
        let prior_count = self.entries.len();
        self.entries
            .retain(|key, entry| entry.owner_process(key) != Some((pid, creation_time)));
        if self.entries.len() != prior_count {
            self.save()?;
        }
        Ok(())
    }

    pub fn len(&self) -> usize {
        self.entries.len()
    }

    pub fn is_empty(&self) -> bool {
        self.entries.is_empty()
    }

    /// Another guard may have published translations since binding. Legacy
    /// entries have no process identity, so only a live scan can rule them out.
    pub(crate) fn confirms_empty_for(&mut self, target: &crate::Target) -> bool {
        self.refresh() && !self.entries.iter().any(|(key, entry)| {
            !entry.last.is_empty()
                && !entry.raw.eq_ignore_ascii_case(&entry.last)
                && entry
                    .owner_process(key)
                    .is_none_or(|owner| owner == (target.pid, target.creation_time))
        })
    }

    pub fn save(&self) -> io::Result<()> {
        if let Some(error) = &self.load_error {
            return Err(io::Error::other(format!("baseline-read:{error}")));
        }
        if let Some(parent) = self.path.parent() {
            fs::create_dir_all(parent)?;
        }
        let bytes = serde_json::to_vec(&self.entries).map_err(io::Error::other)?;
        let tmp = self.path.with_extension(format!("json.{}.tmp", std::process::id()));
        let mut file = fs::File::create(&tmp)?;
        file.write_all(&bytes)?;
        file.sync_all()?;
        drop(file);
        fs::rename(&tmp, &self.path)
    }
}
