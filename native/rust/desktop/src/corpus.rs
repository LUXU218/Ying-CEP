use std::{
    collections::{BTreeMap, BTreeSet},
    fs::File,
    io::{self, Read},
    path::{Path, PathBuf},
    sync::LazyLock,
};

use regex::Regex;
use serde_json::{Value, json};

use crate::Error;

const MAX_BYTES: u64 = 64 * 1024 * 1024;

static JUNK: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(concat!(
        r"(?i)^(?:L\d{1,4}\b|[XYZ0-9]{1,4}\s+Axis$|[XYZ]{1,3}\s*Axis$|",
        r"\d{1,3}(?:st|nd|rd|th)$|\d+(?:-\d+){1,3}$|",
        r"-?\d+(?:\.\d+)?(?:\s*%|\s*[A-Za-z]{1,6})?$|",
        r"-?\d+(?:\.\d+)?\s+(?:degrees?|px|pixels?|frames?|seconds?)$|",
        r"\d{1,3}(?:\.\d+)?\s*-\s*\d{1,3}(?:\.\d+)?\s*[A-Za-z]{0,8}$)",
    )).expect("语料过滤表达式有效")
});

struct Term {
    occurrences: usize,
    effect: String,
    kind: &'static str,
}

pub(crate) fn diff(
    root: &Path,
    version: Option<&str>,
    dictionary: &BTreeMap<String, aelocalizer_dictionary::Resolution>,
    effect_names: &BTreeSet<&str>,
) -> Result<Value, Error> {
    let Some(year) = version.filter(|year| year.len() == 4 && year.bytes().all(|b| b.is_ascii_digit()))
    else { return Ok(unavailable("请先选择 AE 版本，再使用语料全量")); };
    let home = std::env::var_os("AELOC_PARAM_DUMP_DIR").filter(|path| !path.is_empty()).map(PathBuf::from)
        .unwrap_or_else(|| root.join("param_dumps"));
    let path = home.join(format!("dump_{year}.json"));
    read_file(&path, year, dictionary, effect_names)
}

fn read_file(
    path: &Path,
    year: &str,
    dictionary: &BTreeMap<String, aelocalizer_dictionary::Resolution>,
    effect_names: &BTreeSet<&str>,
) -> Result<Value, Error> {
    let file = match File::open(path) {
        Ok(file) => file,
        Err(error) if error.kind() == io::ErrorKind::NotFound => {
            return Ok(unavailable(&format!(
                "未找到 AE {year} 的全量语料 · {}",
                path.display()
            )));
        }
        Err(error) => return Err(error.into()),
    };
    let mut source = Vec::new();
    file.take(MAX_BYTES + 1).read_to_end(&mut source)?;
    if source.len() as u64 > MAX_BYTES { return Err(Error::Input("全量语料超过 64 MB")); }
    let texts: Value = serde_json::from_slice(&source)?;
    let mut effects = 0;
    let mut terms = BTreeMap::new();
    let mut read = |effect: &str, entry: &Value| {
        effects += 1;
        for parameter in entry["params"].as_array().into_iter().flatten() {
            if let Some(value) = parameter["name"].as_str() {
                add(&mut terms, dictionary, value, effect, "param");
            }
            for item in parameter["items"].as_array().into_iter().flatten() {
                if let Some(value) = item.as_str().or_else(|| item["name"].as_str()) {
                    add(&mut terms, dictionary, value, effect, "enum");
                }
            }
        }
    };
    match &texts["effects"] {
        Value::Object(entries) => {
            for (effect, entry) in entries {
                read(effect, entry);
            }
        }
        Value::Array(entries) => {
            for entry in entries {
                read(entry["matchName"].as_str().unwrap_or("?"), entry);
            }
        }
        _ => return Err(Error::Input("全量语料缺少 effects 字段")),
    }
    let mut ordered: Vec<_> = terms.into_iter().collect();
    ordered.sort_by_cached_key(|(en, term)| {
        (effect_names.contains(en.as_str()) || JUNK.is_match(en), std::cmp::Reverse(term.occurrences))
    });
    let mut seen = 0;
    let items: Vec<_> = ordered.into_iter().map(|(en, term)| {
        seen += term.occurrences;
        json!({"en": en, "kind": term.kind, "effect": term.effect})
    }).collect();
    let mut view = json!({
        "available": true, "seen": seen, "items": null, "effects": effects,
        "message": format!("离线语料 · {effects} 个效果 · {} 条缺译", items.len()),
    });
    view["items"] = Value::Array(items);
    Ok(view)
}

fn unavailable(message: &str) -> Value {
    json!({ "available": false, "seen": 0, "items": [], "message": message })
}

fn add(
    terms: &mut BTreeMap<String, Term>,
    dictionary: &BTreeMap<String, aelocalizer_dictionary::Resolution>,
    value: &str,
    effect: &str,
    kind: &'static str,
) {
    let mut normalized = String::with_capacity(value.len());
    for word in value.split_whitespace() {
        if !normalized.is_empty() { normalized.push(' '); }
        normalized.push_str(word);
    }
    let value = normalized;
    if !(2..=60).contains(&value.chars().count()) || value.chars()
            .any(|ch| ('\u{3400}'..='\u{9fff}').contains(&ch)) || !value.chars().any(char::is_alphabetic)
        || value.chars().all(|ch| ch.is_ascii_digit() || " .-+%°/:(),xX×÷".contains(ch))
        || value.contains(['%', '{']) || value.contains("://")
        || value.rsplit_once('.').is_some_and(|(_, ext)| {
            (2..=4).contains(&ext.len()) && ext.bytes().all(|b| b.is_ascii_alphabetic())
        }) || dictionary.contains_key(&value) || (kind == "enum" && JUNK.is_match(&value)) {
        return;
    }
    terms.entry(value).or_insert_with(|| Term {
        occurrences: 0,
        effect: effect.to_owned(),
        kind,
    }).occurrences += 1;
}

#[cfg(test)]
mod tests {
    use super::*;
    use aelocalizer_dictionary::DictStore;

    #[test]
    fn reads_legacy_corpus_and_hides_labels_with_translations() {
        let folder = tempfile::tempdir().unwrap();
        let path = folder.path().join("dump_2026.json");
        let sample = json!({"effects": {
            "Effect A": {"params": [{"name": " Rotation   Angle ",
                "items": ["32nd", {"name":"Multiply"}, "sample.png", "保持原样"]}]},
            "Effect B": {"params": [{"name": "Rotation Angle"}, {"name": "Opacity"}]}
        }});
        std::fs::write(&path, serde_json::to_vec(&sample).unwrap()).unwrap();
        let mut dictionary = DictStore::default();
        dictionary.upsert_user("Opacity", "不透明度", Some(true));
        let reply = read_file(&path, "2026", dictionary.resolve(), &BTreeSet::new()).unwrap();
        assert_eq!(reply["available"], true);
        assert_eq!(reply["seen"], 3);
        assert_eq!(
            reply["items"],
            json!([
                {"en": "Rotation Angle", "kind": "param", "effect": "Effect A"},
                {"en": "Multiply", "kind": "enum", "effect": "Effect A"},
            ])
        );
    }
}
