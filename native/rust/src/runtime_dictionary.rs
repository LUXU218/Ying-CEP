//! Native writes use the legacy dictionary format and publish a complete file at a time.

use crate::legacy_dat;
use indexmap::IndexMap;
use std::collections::HashMap;
use std::fs;
use std::io;
use std::path::Path;
use std::time::Duration;

pub type Pairs = Vec<(String, String)>;

/// Separate repeated names so each model request has one context per English label.
pub fn group_auto_requests(names: &[String]) -> Vec<Vec<usize>> {
    let mut occurrences = HashMap::new();
    let mut groups = Vec::new();
    for (row, name) in names.iter().enumerate() {
        let next = occurrences.entry(name).or_insert(0);
        if *next == groups.len() {
            groups.push(Vec::new());
        }
        groups[*next].push(row);
        *next += 1;
    }
    groups
}

pub fn publish(path: &Path, bytes: &[u8]) -> io::Result<()> {
    let directory = path.parent().filter(|p| !p.as_os_str().is_empty()).unwrap_or(Path::new("."));
    fs::create_dir_all(directory)?;
    let mut pending = crate::staged::staged_file(directory, bytes)?;
    for attempt in 1..=40 {
        match pending.persist(path) {
            Ok(_) => return Ok(()),
            Err(error) if error.error.kind() == io::ErrorKind::PermissionDenied && attempt < 40 => {
                pending = error.file;
                std::thread::sleep(Duration::from_millis(20));
            }
            Err(error) => return Err(error.error),
        }
    }
    unreachable!()
}

pub fn write_dat(path: &Path, entries: Pairs, key: &[u8]) -> io::Result<usize> {
    // Preserve the Python legacy writer's insertion order and JSON separators.
    let mut plain = vec![b'{'];
    for (index, (en, zh)) in entries.into_iter().enumerate() {
        if index > 0 {
            plain.extend_from_slice(b", ");
        }
        serde_json::to_writer(&mut plain, &en)?;
        plain.extend_from_slice(b": ");
        serde_json::to_writer(&mut plain, &zh)?;
    }
    plain.push(b'}');
    let encoded = legacy_dat::encode(plain, key)?;
    publish(path, &encoded)?;
    Ok(encoded.len())
}

pub fn write_enum_dat(path: &Path, base: Pairs, words: Pairs, key: &[u8]) -> io::Result<usize> {
    let mut entries: IndexMap<_, _> = base.into_iter().collect();
    entries.extend(
        words.into_iter().filter(|(en, zh)| !en.is_empty() && !zh.is_empty() && !en.contains('|')),
    );
    let count = entries.len();
    if count > 0 {
        write_dat(path, entries.into_iter().collect(), key)?;
    }
    Ok(count)
}
