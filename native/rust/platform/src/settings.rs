use std::{env, fs, io, path::{Path, PathBuf}};

use serde_json::{Map, Value};

use crate::files::{atomic_write, lock_file, read_json, read_optional};

pub const FILE_NAME: &str = "settings.json";
const LEGACY_PROFILE: &str = "AeLocalizer";
const RUST_PROFILE: &str = "AeLocalizer-Rust";
const REMOVED_WALLPAPER_SETTINGS: &[&str] = &[
    "bg_we_id", "bg_scene_we_id", "bg_scene_dir", "we_tune",
    "we_scene_fail", "we_scene_props", "we_props_pending",
];

fn remove_old_wallpaper(settings: &mut Map<String, Value>) -> bool {
    let present = |key| settings.get(key).and_then(Value::as_str).is_some_and(|s| !s.trim().is_empty());
    let scene = present("bg_scene_we_id") || present("bg_scene_dir");
    let video = scene || present("bg_we_id");
    let before = settings.len();
    settings.retain(|k, _| !(REMOVED_WALLPAPER_SETTINGS.contains(&k.as_str())
        || (scene && k == "bg_image") || (video && k == "bg_video")));
    before != settings.len()
}

pub(crate) fn local_app_data() -> PathBuf {
    env::var_os("LOCALAPPDATA").filter(|value| !value.is_empty()).map(PathBuf::from)
        .or_else(env::home_dir).unwrap_or_else(|| PathBuf::from("."))
}

fn override_root() -> Option<PathBuf> {
    let override_root = env::var("AELOC_DATA_ROOT").unwrap_or_default();
    let override_root = override_root.trim();
    (!override_root.is_empty()).then(|| PathBuf::from(override_root))
}

pub(crate) fn is_rust_portable(exe: &Path) -> bool {
    exe.parent().is_some_and(|folder| folder.join("resources/rust-portable").is_file())
}

pub fn data_root() -> PathBuf {
    if let Some(root) = override_root() {
        return root;
    }
    if let Ok(exe) = env::current_exe() {
        if is_rust_portable(&exe) {
            return local_app_data().join(RUST_PROFILE);
        }
        if exe.parent().is_some_and(|dir| dir.join("resources/rust-preview").is_file()) {
            return local_app_data().join("AeLocalizer-RustPreview");
        }
    }
    local_app_data().join(LEGACY_PROFILE)
}

/// Seed the Rust profile once. Keep runtime locks, active sessions and derived files in their original profile.
pub fn prepare_data_root() -> io::Result<PathBuf> {
    let root = data_root();
    if override_root().is_none() && env::current_exe().is_ok_and(|exe| is_rust_portable(&exe)) {
        migrate_profile(&local_app_data().join(LEGACY_PROFILE), &root)?;
    }
    Ok(root)
}

pub fn legacy_peer(root: &Path) -> Option<PathBuf> {
    let local = local_app_data();
    (root == local.join(RUST_PROFILE)).then(|| local.join(LEGACY_PROFILE))
}

fn migrate_profile(source: &Path, destination: &Path) -> io::Result<()> {
    if destination.is_dir() || !source.is_dir() {
        return Ok(());
    }
    let parent = destination.parent().ok_or_else(|| io::Error::other("找不到配置目录"))?;
    let _lock = lock_file(parent, "AeLocalizer-Rust-migration.lock")?;
    if destination.is_dir() {
        return Ok(());
    }
    let stage = tempfile::Builder::new().prefix("AeLocalizer-Rust-migration-").tempdir_in(parent)?;
    let paths = [
        "settings.json",
        "store.json",
        "store-state.json",
        "dictionary-clear-undo.json",
        "quick-effects.ini",
        "adapter_profiles.json",
        "module_baseline.json",
        "fixer_backup/00_UTF8_Fixer.aex",
        "ai_key.dat",
        "ai_key.dat.bak",
        "engine_dict/scoped_popup.json",
        "panels/locations.json",
    ];
    for path in paths {
        copy_config(source, stage.path(), Path::new(path))?;
    }
    for entry in fs::read_dir(source)? {
        let name = entry?.file_name();
        if name.to_str().is_some_and(|name| {
            name.strip_prefix("selection-").and_then(|year| year.strip_suffix(".json"))
                .is_some_and(|year| year.len() == 4 && year.bytes().all(|ch| ch.is_ascii_digit()))
        }) {
            copy_config(source, stage.path(), Path::new(&name))?;
        }
    }
    fs::rename(stage.path(), destination)
}

fn copy_config(source: &Path, destination: &Path, path: &Path) -> io::Result<()> {
    if let Some(bytes) = read_optional(&source.join(path))? {
        let target = destination.join(path);
        fs::create_dir_all(target.parent().expect("configuration parent"))?;
        fs::write(target, bytes)?;
    }
    Ok(())
}

pub fn load(data_root: &Path) -> Map<String, Value> {
    let mut settings = read_json(&data_root.join(FILE_NAME)).unwrap_or_else(|error| {
        eprintln!("读取设置失败，使用默认值：{error}");
        None
    }).unwrap_or_default();
    remove_old_wallpaper(&mut settings);
    settings
}

pub fn get(data_root: &Path, key: &str) -> Option<Value> {
    load(data_root).swap_remove(key)
}

pub fn put(data_root: &Path, key: &str, value: Value) -> bool {
    update(data_root, [(key.to_owned(), value)]).is_ok()
}

/// Updates the supplied keys in one write while keeping the other stored keys.
pub fn save(data_root: &Path, values: &Map<String, Value>) -> bool {
    merge(data_root, values)
}

pub fn merge(data_root: &Path, values: &Map<String, Value>) -> bool {
    update(data_root, values.iter().map(|(k, v)| (k.clone(), v.clone()))).is_ok()
}

fn update(data_root: &Path, entries: impl IntoIterator<Item = (String, Value)>) -> io::Result<()> {
    let _lock = lock_file(data_root, "settings.json.lock")?;
    let path = data_root.join(FILE_NAME);
    let mut existing = read_json(&path)?.unwrap_or_default();
    let mut changed = remove_old_wallpaper(&mut existing);
    for (key, value) in entries {
        if existing.get(&key) != Some(&value) {
            existing.insert(key, value);
            changed = true;
        }
    }
    if changed {
        let json = serde_json::to_vec_pretty(&existing)?;
        atomic_write(&path, &json)?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn obsolete_scene_falls_back_and_settings_writes_preserve_local_media() {
        let folder = tempfile::tempdir().unwrap();
        let root = folder.path();
        let path = root.join(FILE_NAME);
        let original = json!({
            "ui_theme": "paper",
            "unknown": true,
            "bg_scene_dir": "legacy-scene",
            "bg_video": "cached-preview.mp4",
            "we_scene_props": {"legacy-scene": {"amount": 2}}
        });
        fs::write(&path, original.to_string()).unwrap();
        assert!(load(root).get("bg_video").is_none());
        assert_eq!(fs::read_to_string(&path).unwrap(), original.to_string());

        assert!(put(root, "bg_video", json!("local.mp4")));
        let saved: Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
        assert_eq!(saved["bg_video"], "local.mp4");
        assert_eq!(saved["ui_theme"], "paper");
        assert_eq!(saved["unknown"], true);
        assert!(saved.get("bg_scene_dir").is_none());
        assert!(saved.get("we_scene_props").is_none());

        fs::write(
            &path,
            r#"{"bg_image":"photo.png","bg_we_id":"old-library-id"}"#,
        )
        .unwrap();
        assert_eq!(load(root)["bg_image"], "photo.png");
        fs::write(
            &path,
            r#"{"bg_video":"workshop.mp4","bg_we_id":"old-library-id"}"#,
        )
        .unwrap();
        assert!(load(root).get("bg_video").is_none());
        fs::write(&path, r#"{"bg_video":"local.mp4","bg_we_id":""}"#).unwrap();
        assert_eq!(load(root)["bg_video"], "local.mp4");
    }

    #[test]
    fn migration_copies_persistent_configuration_once() {
        let folder = tempfile::tempdir().unwrap();
        let old = folder.path().join(LEGACY_PROFILE);
        let new = folder.path().join(RUST_PROFILE);
        fs::create_dir(&old).unwrap();
        for name in [
            "settings.json",
            "store.json",
            "store-state.json",
            "selection-2025.json",
            "ai_key.dat",
        ] {
            fs::write(old.join(name), name).unwrap();
        }
        fs::create_dir(old.join("guard_runtime")).unwrap();
        fs::write(old.join("guard_runtime/guard.lock"), "runtime").unwrap();
        migrate_profile(&old, &new).unwrap();
        assert_eq!(
            fs::read(new.join("store-state.json")).unwrap(),
            b"store-state.json"
        );
        assert_eq!(
            fs::read(new.join("selection-2025.json")).unwrap(),
            b"selection-2025.json"
        );
        assert_eq!(fs::read(new.join("ai_key.dat")).unwrap(), b"ai_key.dat");
        assert!(!new.join("guard_runtime").exists());
        fs::write(new.join("settings.json"), "new settings").unwrap();
        migrate_profile(&old, &new).unwrap();
        assert_eq!(
            fs::read(new.join("settings.json")).unwrap(),
            b"new settings"
        );
        assert_eq!(
            fs::read(old.join("settings.json")).unwrap(),
            b"settings.json"
        );
    }
}
