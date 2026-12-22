use std::{
    borrow::Cow,
    collections::{BTreeMap, BTreeSet},
    env, fs,
    path::{Path, PathBuf},
    sync::LazyLock,
};

use aelocalizer_core::{
    inventory::{Inventory, PluginGroup},
    runtime_dictionary,
};
use aelocalizer_dictionary::{AutoKind, AutoRow, DictStore, LayerEntries};
use aelocalizer_engine_api::PROTOCOL;
use aelocalizer_guard_runtime::HOST_BINARY;
use serde::{Deserialize, Serialize};

use crate::Error;

pub(crate) struct GuardPackage {
    pub(crate) binary: PathBuf,
    pub(crate) version: String,
}

pub(crate) type GuardCheck = std::thread::JoinHandle<std::io::Result<aelocalizer_engine::PinnedDigest>>;

#[derive(Deserialize)]
struct GuardManifest {
    schema: u32,
    runtime: String,
    protocol: String,
    target: String,
    binary: String,
    version: String,
    sha256: String,
}

impl GuardPackage {
    pub(crate) fn directory() -> Option<PathBuf> {
        Some(env::current_exe().ok()?.parent()?.join("resources/rust-guard"))
    }

    pub(crate) fn begin_check() -> Option<GuardCheck> {
        let path = Self::directory()?.join(HOST_BINARY);
        std::thread::Builder::new().name("cep-guard-check".into())
            .spawn(move || aelocalizer_engine::PinnedDigest::read(&path))
            .inspect_err(|error| eprintln!("Guard check deferred until launch: {error}")).ok()
    }

    pub(crate) fn verify(directory: &Path, checked: Option<&aelocalizer_engine::PinnedDigest>) -> Result<Self, Error> {
        let manifest: GuardManifest = serde_json::from_slice(&fs::read(directory.join("version.json"))?)?;
        if manifest.schema != 1 || manifest.runtime != "rust-guard" || manifest.protocol != PROTOCOL
            || manifest.target != "x86_64-pc-windows-msvc" || manifest.binary != HOST_BINARY
            || manifest.version.is_empty() {
            return Err(Error::Input("便携包的 Rust 引擎清单无效"));
        }
        let binary = directory.join(HOST_BINARY);
        // Always read the current manifest. Only reuse a hash while the
        // original file is locked against replacement and still at this path.
        let digest = match checked.map(|file| file.for_path(&binary)) {
            Some(Ok(hash)) => hash.to_owned(),
            Some(Err(error)) => {
                eprintln!("Rechecking guard binary at launch: {error}");
                aelocalizer_engine::digest_file(&binary)?
            }
            None => aelocalizer_engine::digest_file(&binary)?,
        };
        if !digest.eq_ignore_ascii_case(&manifest.sha256) {
            return Err(Error::Input("便携包的 Rust 引擎文件校验失败"));
        }
        Ok(Self { binary, version: manifest.version })
    }
}

// Only generated short aliases need new keys. Both channels borrow the translations.
type Words<'a> = BTreeMap<Cow<'a, str>, &'a str>;

fn borrowed(entries: &LayerEntries) -> impl Iterator<Item = (Cow<'_, str>, &str)> {
    entries.iter().map(|(en, zh)| (Cow::Borrowed(en.as_str()), zh.as_str()))
}

#[derive(Serialize)]
struct TitleMap<'a> {
    scope: Option<BTreeSet<&'a str>>,
    translations: Words<'a>,
}

#[derive(Serialize)]
struct EngineDictionary<'a> {
    #[serde(flatten)]
    language: Words<'a>,
    #[serde(rename = "\u{1f}scoped_popup_in_payload", skip_serializing_if = "Option::is_none")]
    popup: Option<bool>,
    #[serde(rename = "\u{1f}plugin_scope", skip_serializing_if = "Option::is_none")]
    scope: Option<BTreeSet<&'a str>>,
    #[serde(rename = "\u{1f}effect_titles")]
    titles: TitleMap<'a>,
}

pub(crate) fn publish(root: &Path, inventory: &Inventory, store: &DictStore) -> Result<(), Error> {
    publish_payload(root, &dictionary_payload(inventory, store)?)
}

pub(crate) fn dictionary_payload(inventory: &Inventory, store: &DictStore) -> Result<Vec<u8>, Error> {
    let aliases = EffectAliases::from_inventory(inventory);
    let package = packaged()?;
    let mut language = Words::new();
    let mut titles = Words::new();
    for (en, row) in store.resolve().iter().filter(|(_, row)| !row.zh.is_empty()) {
        language.insert(Cow::Borrowed(en), &row.zh);
        if valid_pair(en, &row.zh) {
            titles.insert(Cow::Borrowed(en), &row.zh);
        }
    }
    if store.include_packaged_effect_names() {
        let normalized: BTreeSet<_> = language.keys().map(|key| key.trim().to_lowercase()).collect();
        titles.extend(borrowed(&package.titles).filter(|(en, zh)| {
            !normalized.contains(&en.trim().to_lowercase()) && valid_pair(en, zh)
        }));
        titles.extend(borrowed(&package.scoped_titles));
    }
    let auto_terms = |kind| store.scoped_terms(Some(kind)).map(|(key, zh, _)| (key, zh));
    titles.extend(auto_terms(AutoKind::Effect));
    aliases.add_runtime_keys(&mut titles);

    language.extend(borrowed(&package.language));
    language.extend(auto_terms(AutoKind::Param));
    language.extend(auto_terms(AutoKind::Enum));
    let popup = store.scoped_popup_overrides();
    if let Some(overrides) = popup {
        language.extend(borrowed(overrides));
    }
    aliases.add_runtime_keys(&mut language);
    let payload = EngineDictionary {
        language,
        popup: popup.map(|_| true),
        scope: scope(inventory, &aliases, |g| g.channels.language),
        titles: TitleMap { scope: scope(inventory, &aliases, |g| g.channels.effect), translations: titles },
    };
    Ok(serde_json::to_vec(&payload)?)
}

pub(crate) fn publish_payload(root: &Path, bytes: &[u8]) -> Result<(), Error> {
    let dir = root.join("engine_dict");
    runtime_dictionary::publish(&dir.join("extra_overrides.json"), bytes)?;
    Ok(())
}

pub(super) struct Packaged {
    pub builtin: LayerEntries,
    pub titles: LayerEntries,
    pub scoped_titles: LayerEntries,
    pub language: LayerEntries,
    pub effects: Vec<AutoRow>,
}

pub(super) fn packaged() -> Result<&'static Packaged, Error> {
    static DATA: LazyLock<Result<Packaged, Error>> = LazyLock::new(load_packaged);
    DATA.as_ref().map_err(|e| Error::Settings(e.to_string()))
}

fn load_packaged() -> Result<Packaged, Error> {
    let builtin: LayerEntries = serde_json::from_str(include_str!("../../../../data/effect_names.json"))?;
    let titles = builtin.iter().map(|(en, zh)| (sapphire_prefix(en), sapphire_prefix(zh))).collect();
    let effects: Vec<_> = packaged_scoped_titles()?.collect();
    let scoped_titles = effects.iter().map(|row| (row.scope_key(), row.zh.clone())).collect();

    type Parameters = BTreeMap<String, BTreeMap<String, LayerEntries>>;
    let labels: BTreeMap<String, Parameters> =
        serde_json::from_str(include_str!("../../../../data/cep_effect_language.json"))?;
    let mut language = LayerEntries::new();
    for (effect, parameters) in labels {
        for (parameter, kinds) in parameters {
            for (kind, entries) in kinds {
                let kind = match kind.as_str() {
                    "param" => AutoKind::Param,
                    "enum" => AutoKind::Enum,
                    _ => return Err(Error::Input("随包专属译名类型无效")),
                };
                for (en, zh) in entries {
                    language.insert(kind.scope_key(&effect, &parameter, &en), zh);
                }
            }
        }
    }
    Ok(Packaged { builtin, titles, scoped_titles, effects, language })
}

pub(crate) fn packaged_scoped_titles() -> Result<impl Iterator<Item = AutoRow>, Error> {
    let names: BTreeMap<String, (String, String)> =
        serde_json::from_str(include_str!("../../../../data/cep_effect_titles.json"))?;
    Ok(names.into_iter().map(|(effect, (en, zh))| AutoRow {
        kind: AutoKind::Effect, effect, parameter: "name".into(), en, zh,
    }))
}

fn sapphire_prefix(text: &str) -> String {
    if text.starts_with("S_") {
        text.into()
    } else {
        format!("S_{text}")
    }
}

fn valid_pair(en: &str, zh: &str) -> bool {
    en != zh && !en.contains('|') && valid_title(en) && valid_title(zh)
}

fn valid_title(text: &str) -> bool {
    !text.is_empty() && !text.contains('\0') && text.encode_utf16().count() <= 512
}

fn scope<'a>(
    inventory: &'a Inventory,
    aliases: &EffectAliases<'a>,
    channel: impl Fn(&PluginGroup) -> bool,
) -> Option<BTreeSet<&'a str>> {
    if !inventory.groups.is_empty() && aliases.ambiguous.is_empty()
        && inventory.groups.iter().all(|group| group.selected && channel(group)) {
        return None;
    }
    let mut names = channel_effects(inventory, channel);
    for short in &aliases.ambiguous {
        names.remove(short);
    }
    for (&short, &full) in &aliases.canonical {
        if names.contains(full) {
            names.insert(short);
        }
    }
    Some(names)
}

pub(crate) fn channel_effects(
    inventory: &Inventory,
    channel: impl Fn(&PluginGroup) -> bool,
) -> BTreeSet<&str> {
    let mut included = BTreeSet::new();
    let mut excluded = BTreeSet::new();
    for group in &inventory.groups {
        let target = if group.selected && channel(group) {
            &mut included
        } else {
            &mut excluded
        };
        target.extend(group.files.iter().flat_map(|file| file.match_names.iter()).map(String::as_str));
    }
    included.retain(|name| !excluded.contains(name));
    included
}

#[derive(Default)]
pub(crate) struct EffectAliases<'a> {
    pub canonical: BTreeMap<&'a str, &'a str>,
    pub ambiguous: BTreeSet<&'a str>,
}

impl<'a> EffectAliases<'a> {
    pub fn from_inventory(inventory: &'a Inventory) -> Self {
        let names: BTreeSet<_> = inventory.groups.iter().flat_map(|group| &group.files)
            .flat_map(|file| file.match_names.iter().map(String::as_str)).collect();
        Self::from_names(&names)
    }

    fn from_names(names: &BTreeSet<&'a str>) -> Self {
        let mut aliases = Self::default();
        for &name in names {
            // AE retains 31 bytes plus the terminator in its native match-name field.
            // Only infer a prefix whose bytes are unchanged across native encodings.
            if !name.is_ascii() || name.len() <= 31 { continue; }
            let short = &name[..31];
            if names.contains(short) || aliases.canonical.insert(short, name).is_some() {
                aliases.ambiguous.insert(short);
            }
        }
        aliases.canonical.retain(|short, _| !aliases.ambiguous.contains(short));
        aliases
    }

    fn add_runtime_keys<K: AsRef<str> + From<String> + Ord, V: Clone>(&self, words: &mut BTreeMap<K, V>) {
        if self.canonical.is_empty() { return; }
        let generated: Vec<_> = words.iter().filter_map(|(key, zh)| {
            let mut parts = key.as_ref().rsplit('\x1f');
            let en = parts.next()?;
            let parameter = parts.next()?;
            let full = parts.next()?;
            let prefix = match (parts.next(), parts.next()) {
                (None, _) => "",
                (Some("title"), None) => "title\x1f",
                (Some("param"), None) => "param\x1f",
                _ => return None,
            };
            let short = full.get(..31)?;
            if self.canonical.get(short).copied() != Some(full) { return None; }
            let alias = match parameter.strip_prefix(full) {
                Some(suffix) if suffix.starts_with('-') => format!("{prefix}{short}\x1f{short}{suffix}\x1f{en}"),
                _ => format!("{prefix}{short}\x1f{parameter}\x1f{en}"),
            };
            Some((alias, zh.clone()))
        }).collect();
        for (alias, zh) in generated {
            words.entry(alias.into()).or_insert(zh);
        }
    }
}

#[cfg(test)]
use serde_json::{Value, json};

#[cfg(test)]
mod tests {
    use super::*;
    use aelocalizer_core::inventory::{Channels, Plugin};

    #[test]
    fn preflight_still_checks_the_current_manifest_and_the_actual_file() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join(HOST_BINARY);
        let other = dir.path().join("different");
        fs::write(&file, b"guest").unwrap();
        fs::write(&other, b"other").unwrap();
        let save = |path: &Path| {
            let data = json!({"schema":1,"runtime":"rust-guard","protocol":PROTOCOL,
                "target":"x86_64-pc-windows-msvc","binary":HOST_BINARY,"version":"1.0.0",
                "sha256":aelocalizer_engine::digest_file(path).unwrap()});
            fs::write(dir.path().join("version.json"), data.to_string()).unwrap();
        };
        let checked = aelocalizer_engine::PinnedDigest::read(&file).unwrap();
        save(&file);
        GuardPackage::verify(dir.path(), Some(&checked)).unwrap();
        save(&other);
        assert!(GuardPackage::verify(dir.path(), Some(&checked)).is_err());
        let foreign = aelocalizer_engine::PinnedDigest::read(&other).unwrap();
        assert!(GuardPackage::verify(dir.path(), Some(&foreign)).is_err());
        assert!(GuardPackage::verify(dir.path(), None).is_err());
    }

    #[test]
    fn publishes_the_short_effect_scope_and_language_keys_without_touching_its_namesake() {
        let full = "com.FXHOME.HitFilm.ColorDifferenceKey";
        let short = "com.FXHOME.HitFilm.ColorDiffere";
        let adobe = "ADBE Color Difference Key";
        let group = |id: &str, match_name: &str, selected: bool| PluginGroup {
            id: id.to_owned(),
            label: id.to_owned(),
            vendor: id.to_owned(),
            selected,
            files: vec![Plugin {
                match_names: vec![match_name.to_owned()],
                ..Plugin::default()
            }],
            channels: Channels {
                effect: true,
                language: true,
            },
        };
        let mut inventory = Inventory {
            groups: vec![group("Adobe", adobe, false), group("Ignite", full, true)],
            ..Inventory::default()
        };
        let dir = tempfile::tempdir().unwrap();
        let raw_path = dir.path().join("engine_dict/extra_overrides.json");
        publish(dir.path(), &inventory, &DictStore::default()).unwrap();
        let payload: Value = serde_json::from_slice(&fs::read(&raw_path).unwrap()).unwrap();
        assert_eq!(payload["\u{1f}plugin_scope"], json!([short, full]));
        let titles = &payload["\u{1f}effect_titles"];
        assert_eq!(titles["scope"], json!([short, full]));
        assert_eq!(
            titles["translations"]
                [format!("title\u{1f}{short}\u{1f}name\u{1f}Color Difference Key")],
            "色差键控"
        );
        assert!(titles["translations"].get("Color Difference Key").is_none());
        for effect in [full, short] {
            let prefix = format!("{effect}\u{1f}{effect}-0001\u{1f}");
            assert_eq!(
                payload[format!("param\u{1f}{prefix}Screen Color")],
                "背景色"
            );
            let options = ["Red", "Green", "Blue"]
                .map(|en| payload[format!("{prefix}{en}")].as_str().unwrap());
            assert_eq!(options, ["红", "绿", "蓝"]);
            assert_eq!(options.join("|").len() + 1, 12);
        }
        inventory.groups[1].selected = false;
        publish(dir.path(), &inventory, &DictStore::default()).unwrap();
        let payload: Value = serde_json::from_slice(&fs::read(&raw_path).unwrap()).unwrap();
        assert_eq!(payload["\u{1f}plugin_scope"], json!([]));
        assert_eq!(payload["\u{1f}effect_titles"]["scope"], json!([]));
    }

    #[test]
    fn native_prefix_is_rejected_when_another_installed_effect_has_the_same_key() {
        let full = "com.FXHOME.HitFilm.ColorDifferenceKey";
        let short = "com.FXHOME.HitFilm.ColorDiffere";
        for collision in [short, "com.FXHOME.HitFilm.ColorDifferenceOther"] {
            let aliases = EffectAliases::from_names(&BTreeSet::from([full, collision]));
            assert!(!aliases.canonical.contains_key(short));
            assert!(aliases.ambiguous.contains(short));
            let key = format!("param\u{1f}{full}\u{1f}{full}-0001\u{1f}Screen Color");
            let mut words = BTreeMap::from([(key, "背景色".to_owned())]);
            aliases.add_runtime_keys(&mut words);
            assert_eq!(words.len(), 1);
        }
    }
}
