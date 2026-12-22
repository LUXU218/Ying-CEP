//! CEP only needs the plug-in names, groups and channel aliases. Enumerate
//! current paths on every connection, but reopen file contents only on a
//! cache miss. The guard and AE module checks always verify their own bytes.

use std::{
    collections::HashMap,
    fs::{self, File},
    io::{self, Write},
    path::{Path, PathBuf},
    sync::atomic::{AtomicUsize, Ordering},
    thread,
};

use aelocalizer_core::inventory::{AeInstall, Inventory, Plugin};
use aelocalizer_engine::PluginStamp;
use serde::{Deserialize, Serialize};

const INDEX: &str = "cep-plugin-index-v1.json";

#[derive(Deserialize, Serialize)]
struct Entry {
    stamp: PluginStamp,
    plugin: Plugin,
    // The panel's Plugin serialization intentionally omits secondary names.
    aliases: Vec<String>,
}

type Index = HashMap<PathBuf, Entry>;

fn load(path: &Path) -> io::Result<Index> {
    match fs::read(path) {
        Ok(bytes) => Ok(serde_json::from_slice(&bytes)?),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(Index::new()),
        Err(error) => Err(error),
    }
}

fn save(root: &Path, index: &Index) -> io::Result<()> {
    fs::create_dir_all(root)?;
    let mut pending = tempfile::NamedTempFile::new_in(root)?;
    pending.write_all(&serde_json::to_vec(index)?)?;
    pending.persist(root.join(INDEX))?;
    Ok(())
}

fn read(path: &Path, prior: Option<&Entry>, buffer: &mut [u8]) -> io::Result<(Plugin, PluginStamp, bool)> {
    let mut file = File::open(path)?;
    let stamp = PluginStamp::read(&file)?;
    if let Some(old) = prior
        && old.stamp == stamp && old.plugin.error.is_empty() && old.plugin.path == path
        && path.file_name() == Some(old.plugin.file_name.as_ref())
    {
        let mut plugin = old.plugin.clone();
        plugin.match_names.clone_from(&old.aliases);
        return Ok((plugin, stamp, true));
    }
    let plugin = Plugin::read_stream(path, &mut file, buffer)?;
    if PluginStamp::read(&file)? != stamp {
        return Err(io::Error::other("读取期间插件文件已更改"));
    }
    Ok((plugin, stamp, false))
}

pub(crate) fn scan(root: &Path, install: &AeInstall, common: bool) -> (Inventory, usize) {
    let paths = Inventory::plugin_paths(install, common);
    let old = load(&root.join(INDEX)).unwrap_or_else(|error| {
        eprintln!("Rebuilding CEP plug-in names: {error}");
        Index::new()
    });
    let next = AtomicUsize::new(0);
    let work = || {
        let mut buffer = vec![0; 1024 * 1024];
        let mut rows = Vec::new();
        loop {
            let i = next.fetch_add(1, Ordering::Relaxed);
            let Some(path) = paths.get(i) else { break };
            match read(path, old.get(path), &mut buffer) {
                Ok((plugin, stamp, hit)) => rows.push((i, plugin, Some(stamp), hit)),
                Err(error) => {
                    eprintln!("Reading {} without a cached name: {error}", path.display());
                    rows.push((i, Plugin::read(path), None, false));
                }
            }
        }
        rows
    };
    let mut rows = thread::scope(|scope| {
        let mut workers = Vec::new();
        for _ in 1..paths.len().min(6) {
            match thread::Builder::new().name("cep-plugin-names".into()).spawn_scoped(scope, &work) {
                Ok(handle) => workers.push(handle),
                Err(error) => {
                    eprintln!("Using fewer plug-in readers: {error}");
                    break;
                }
            }
        }
        let mut found = work();
        for handle in workers {
            match handle.join() {
                Ok(batch) => found.extend(batch),
                Err(_) => eprintln!("A plug-in reader stopped before returning its results"),
            }
        }
        found
    });
    if rows.len() != paths.len() {
        eprintln!("Incomplete plug-in inventory, repeating the scan without the index");
        return (Inventory::scan(install, common), 0);
    }
    // Preserve the previous tie order for identical localized display names.
    rows.sort_unstable_by_key(|row| row.0);
    let hits = rows.iter().filter(|row| row.3).count();
    if hits != rows.len() || hits != old.len() {
        let mut updated = Index::new();
        for (_, plugin, stamp, _) in &rows {
            if let Some(stamp) = stamp {
                let mut entry = plugin.clone();
                let aliases = std::mem::take(&mut entry.match_names);
                updated.insert(entry.path.clone(), Entry { stamp: stamp.clone(), plugin: entry, aliases });
            }
        }
        if let Err(error) = save(root, &updated) {
            eprintln!("Could not save CEP plug-in names: {error}");
        }
    }
    let plugins = rows.into_iter().map(|(_, plugin, _, _)| plugin).collect();
    (Inventory::from_scan(install, plugins), hits)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::SystemTime;

    fn pipl(tag: &[u8], name: &[u8]) -> Vec<u8> {
        let mut data = b"MIB8".to_vec();
        data.extend_from_slice(tag);
        data.extend_from_slice(&[0; 4]);
        data.extend_from_slice(&(name.len() as u32).to_le_bytes());
        data.push(name.len() as u8);
        data.extend_from_slice(name);
        data
    }

    #[test]
    fn records_crossing_every_buffer_edge_preserve_all_aliases_in_order() {
        let path = Path::new("demo.aex");
        for at in 0..=288 {
            let mut bytes = vec![0; at];
            bytes.extend(pipl(b"eman", b"Title"));
            bytes.extend(pipl(b"ANMe", &[b'x'; 255]));
            bytes.extend(pipl(b"gtac", b"Group"));
            bytes.extend(pipl(b"ANMe", b"Second"));
            bytes.extend_from_slice(b"MIB8");
            let normal = Plugin::from_metadata(path, &bytes);
            let chunked = Plugin::read_stream(path, &mut &bytes[..], &mut [0; 289]).unwrap();
            assert_eq!(normal.match_names.len(), 2);
            assert_eq!(normal.match_names, chunked.match_names);
            assert_eq!(serde_json::to_value(&normal).unwrap(), serde_json::to_value(&chunked).unwrap());
        }
    }

    #[test]
    fn cache_detects_same_size_edits_replacement_addition_deletion_and_corruption() {
        let tmp = tempfile::tempdir().unwrap();
        let cache = tmp.path().join("data");
        let install = AeInstall { version: "2025".into(), root: tmp.path().join("test") };
        let plugins = install.root.join("Support Files/Plug-ins");
        fs::create_dir_all(&plugins).unwrap();
        let a = plugins.join("A.aex");
        let b = plugins.join("B.aex");
        let c = plugins.join("C.aex");
        let data = [pipl(b"eman", b"Name1"), pipl(b"ANMe", b"One"), pipl(b"ANMe", b"Two")].concat();
        fs::write(&a, &data).unwrap();
        fs::write(&b, &data).unwrap();
        let compare = |hits| {
            let (cached, n) = scan(&cache, &install, false);
            let direct = Inventory::scan(&install, false);
            assert_eq!(hits, n);
            assert_eq!(serde_json::to_value(&cached).unwrap(), serde_json::to_value(&direct).unwrap());
            let aliases = |inv: &Inventory| inv.groups.iter().flat_map(|g| g.files.iter())
                .map(|file| file.match_names.clone()).collect::<Vec<_>>();
            assert_eq!(aliases(&cached), aliases(&direct));
        };
        compare(0);
        compare(2);
        let fixed = SystemTime::UNIX_EPOCH + std::time::Duration::from_secs(1_700_000_000);
        let replace = |path: &Path, bytes: &[u8]| {
            let mut file = File::create(path).unwrap();
            file.write_all(bytes).unwrap();
            file.set_modified(fixed).unwrap();
        };
        replace(&a, &data);
        compare(1);
        let mut other = data.clone();
        other[21] = b'2';
        replace(&a, &other);
        compare(1);
        fs::remove_file(&a).unwrap();
        replace(&a, &data);
        fs::write(&c, &data).unwrap();
        compare(1);
        fs::remove_file(&b).unwrap();
        compare(2);
        fs::write(cache.join(INDEX), b"truncated").unwrap();
        compare(0);
        compare(2);
    }
}
