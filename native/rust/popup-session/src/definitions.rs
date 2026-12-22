//! AE duplicates the bytes before the first NUL into a new allocation.
//! Preserve the definition's byte length without adding or removing options.

use std::collections::HashMap;

use aelocalizer_popup_write::RecordIdentity;

use crate::{BackendRecord, PopupSession, Result, SessionError, baseline};

// GBK permits 0x7c as the second byte of a character. A byte-wise split can
// insert padding inside a Chinese label. UTF-8 continuation bytes are never '|'.
fn labels<'a>(bytes: &'a [u8], encoding: &str) -> impl Iterator<Item = &'a [u8]> {
    let gbk = matches!(encoding, "mbcs" | "gbk");
    let mut second = false;
    bytes.split(move |&byte| {
        if second {
            second = false;
            return false;
        }
        second = gbk && (0x81..=0xfe).contains(&byte);
        byte == b'|'
    })
}

pub(super) fn fixed_width(original: &[u8], translated: Vec<u8>, encoding: &str) -> Result<Vec<u8>> {
    if translated.len() >= original.len() || translated.is_empty() {
        return Ok(translated);
    }
    let mut remaining = original.len() - translated.len();
    let mut output = Vec::with_capacity(original.len());
    let mut parts = labels(&translated, encoding);
    for (index, old) in labels(original, encoding).enumerate() {
        let label = parts.next().ok_or_else(|| SessionError::Message("下拉选项数量不一致".into()))?;
        if index != 0 { output.push(b'|') }
        output.extend_from_slice(label);
        // Spaces follow shortened labels only. Unchanged alternatives and
        // separators keep their original bytes, including empty alternatives.
        let pad = remaining.min(old.len().saturating_sub(label.len()));
        output.resize(output.len() + pad, b' ');
        remaining -= pad;
    }
    if parts.next().is_some() || remaining != 0 {
        return Err(SessionError::Message("下拉选项长度不一致".into()));
    }
    Ok(output)
}

#[derive(PartialEq, Eq, Hash)]
struct Definition {
    effect: String,
    parameter: String,
    guid: String,
    bytes: Vec<u8>,
}

impl Definition {
    fn new(id: &RecordIdentity, text: &[u8]) -> Self {
        Self {
            effect: id.effect_match_name.clone(),
            parameter: id.match_name.clone(),
            guid: id.guid.to_ascii_lowercase(),
            bytes: text.to_vec(),
        }
    }
}

// A copy can inherit the original *text*, never the parent's address or capacity.
// Only a live, independently verified source in this same scan supplies evidence.
pub(super) struct CopySources {
    definitions: HashMap<Definition, Option<Vec<u8>>>,
    owners: std::collections::HashSet<u64>,
    pointers: std::collections::HashSet<u64>,
}

impl CopySources {
    pub(super) fn collect(session: &PopupSession, rows: &[BackendRecord], previous: &HashMap<u64, usize>) -> Result<Self> {
        let mut sources = Self {
            definitions: HashMap::new(),
            owners: previous.values().map(|&i| session.records[i].identity.address).collect(),
            pointers: previous.keys().copied().collect(),
        };
        let encoding = session.scan_meta.diagnostics["encoding"].as_str().unwrap_or("");
        for row in rows {
            let id = &row.identity;
            let active = previous.get(&id.pointer).map(|&i| &session.records[i])
                .filter(|r| r.written && !r.recovery && r.identity.match_name == id.match_name
                    && r.identity.effect_match_name == id.effect_match_name)
                .map(|r| &r.baseline);
            let stored = || {
                let store = session.store.as_ref()?;
                let prefix = baseline::baseline_key(&session.scan_meta.identity, &id.effect_match_name, &id.match_name);
                store.get(&format!("{prefix}|{}|{}|{:x}|{:x}",
                    session.target.pid, session.target.creation_time, id.address, id.pointer))
            };
            let Some(entry) = active.or_else(stored).filter(|entry|
                entry.matches_owner(id) && !entry.last.is_empty() && entry.last == hex::encode(&row.original)
            ) else { continue };
            sources.owners.insert(id.address);
            sources.pointers.insert(id.pointer);
            let raw = hex::decode(&entry.raw)?;
            if raw == row.original || raw.len() != row.original.len() || raw.contains(&0)
                || labels(&raw, encoding).count() != labels(&row.original, encoding).count()
            {
                continue;
            }
            sources.definitions.entry(Definition::new(id, &row.original))
                .and_modify(|source| {
                    if source.as_ref() != Some(&raw) { *source = None }
                }).or_insert(Some(raw));
        }
        Ok(sources)
    }

    pub(super) fn original(&self, id: &RecordIdentity, current: &[u8]) -> Result<Option<&[u8]>> {
        if self.definitions.is_empty() || self.owners.contains(&id.address)
            || self.pointers.contains(&id.pointer) || current.len() as u64 + 1 != id.capacity {
            return Ok(None);
        }
        match self.definitions.get(&Definition::new(id, current)) {
            Some(Some(bytes)) => Ok(Some(bytes)),
            Some(None) => Err(SessionError::Message(format!("{} 复制菜单存在多个原文，未覆盖", id.match_name))),
            None => Ok(None),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn padding_preserves_separators_unchanged_options_and_empty_entries() {
        let bytes = fixed_width(b"Union||ABC|Only", b"U||Long|Only".to_vec(), "utf8").unwrap();
        assert_eq!(bytes, b"U   ||Long|Only");
        assert_eq!(fixed_width(b"A|B", b"Long|B".to_vec(), "utf8").unwrap(), b"Long|B");
        assert!(fixed_width(b"Union|Only", b"U".to_vec(), "utf8").is_err());
    }

    #[test]
    fn gbk_trailing_byte_7c_is_not_a_menu_separator() {
        let translated = b"\x81\x7C|Only";
        assert_eq!(fixed_width(b"Union|Only", translated.to_vec(), "mbcs").unwrap(), b"\x81\x7C   |Only");
        assert_eq!(labels(translated, "gbk").count(), 2);
    }
}
