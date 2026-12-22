use std::{collections::BTreeMap, io::{Cursor, Read, Write}, path::Path};

use base64::{Engine, engine::general_purpose::STANDARD};
use serde_json::{Map, Value, json};
use zip::ZipArchive;

use crate::{Error, Result, atomic_write, dictpack, sha256};

const SCHEMA: &str = "aeloc-dict/1";
const GLOSSARY_SCHEMA: &str = "aeloc-glossary/1";
const MAX_PACK_BYTES: usize = 20 * 1024 * 1024;
const MAX_EXPANDED_BYTES: usize = 128 * 1024 * 1024;
const MAX_ENTRIES: usize = 200_000;
const EXTRAS: [&str; 3] = ["LICENSE.txt", "README.md", "icon.png"];

#[derive(Clone, Debug)]
pub struct DictPack {
    pub manifest: Map<String, Value>,
    pub entries: Map<String, Value>,
    pub glossary: Option<Map<String, Value>>,
    pub extras: BTreeMap<String, Vec<u8>>,
}

#[derive(Default)]
pub struct PackBuildOptions {
    pub pack_id: String,
    pub name: String,
    pub version: String,
    pub author: String,
    pub license_id: String,
    pub description: String,
    pub created: String,
    pub applies_to: Option<Value>,
    pub glossary: Map<String, Value>,
    pub license_text: String,
    pub readme: String,
    pub icon_png: Option<Vec<u8>>,
    /// Raw 32-byte Ed25519 signing key supplied by the caller.
    pub signing_key: Option<[u8; 32]>,
}

impl DictPack {
    pub fn signed(&self) -> bool {
        self.manifest.contains_key("signature")
    }

    /// Validate the file hashes and verify any supplied Ed25519 signature.
    pub fn verification(&self) -> Result<&'static str> {
        let mut payload = payload(&self.entries, self.glossary.as_ref())?;
        for (name, bytes) in &self.extras {
            payload.entry(name.clone()).or_insert_with(|| bytes.clone());
        }
        let files = self.manifest.get("files").and_then(Value::as_object);
        let Some(files) = files.filter(|files| files.contains_key("dict.json")) else {
            return Err(pack_error("缺少 dict.json 的 SHA-256 校验信息"));
        };
        if self.glossary.is_some() && !files.contains_key("glossary.json") {
            return Err(pack_error("缺少 glossary.json 的 SHA-256 校验信息"));
        }
        for (name, metadata) in files {
            let data = payload.get(name.as_str())
                .ok_or_else(|| pack_error(format!("缺少文件 {name}")))?;
            let expected = metadata.get("sha256").and_then(Value::as_str).filter(|s| !s.is_empty())
                .ok_or_else(|| pack_error(format!("缺少 {name} 的 SHA-256 校验信息")))?;
            if sha256(data) != expected {
                return Err(pack_error(format!("{name} 校验失败（内容被修改）")));
            }
        }

        let Some(sig) = self.manifest.get("signature") else {
            return Ok("未签名");
        };
        if sig.get("alg").and_then(Value::as_str) != Some("ed25519") {
            return Err(pack_error("签名校验失败（签名格式或算法无效）"));
        }
        let mut unsigned = self.manifest.clone();
        unsigned.shift_remove("signature");
        let bytes = canonical(&Value::Object(unsigned))?;
        let valid = (|| {
            let key = STANDARD.decode(sig.get("publicKey")?.as_str()?).ok()?.try_into().ok()?;
            let signature = STANDARD.decode(sig.get("sig")?.as_str()?).ok()?.try_into().ok()?;
            Some(dictpack::verify(&bytes, &payload, &key, &signature))
        })();
        if valid == Some(true) {
            Ok("签名有效")
        } else {
            Err(pack_error("签名校验失败（可能被篡改或公钥不符）"))
        }
    }
}

type Payload = BTreeMap<String, Vec<u8>>;

fn payload(entries: &Map<String, Value>, glossary: Option<&Map<String, Value>>) -> Result<Payload> {
    let mut files = Payload::new();
    files.insert("dict.json".into(), canonical_entries(SCHEMA, entries)?);
    if let Some(glossary) = glossary {
        files.insert("glossary.json".into(), canonical_entries(GLOSSARY_SCHEMA, glossary)?);
    }
    Ok(files)
}

/// Read .aeloc metadata and entries. Call `DictPack::verification` before accepting them.
pub fn read_pack(bytes: &[u8]) -> Result<DictPack> {
    if bytes.len() > MAX_PACK_BYTES {
        return Err(pack_error(format!("包体积超过上限 {MAX_PACK_BYTES} 字节")));
    }
    let mut archive = ZipArchive::new(Cursor::new(bytes))
        .map_err(|_| pack_error("不是有效的 .aeloc（ZIP）文件"))?;
    let mut total = 0;
    let mut files = BTreeMap::new();
    for index in 0..archive.len() {
        let file = archive.by_index(index)?;
        let name = file.name().to_owned();
        if !matches!(name.as_str(), "manifest.json" | "dict.json" | "glossary.json") && !EXTRAS.contains(&name.as_str()) {
            return Err(pack_error(format!("包内含非法条目：{name}")));
        }
        let remaining = MAX_EXPANDED_BYTES - total;
        if file.size() > remaining as u64 {
            return Err(pack_error("解压后的词典包超过大小上限"));
        }
        let mut data = Vec::with_capacity(file.size() as usize);
        file.take(remaining as u64 + 1).read_to_end(&mut data)?;
        if data.len() > remaining {
            return Err(pack_error("解压后的词典包超过大小上限"));
        }
        total += data.len();
        if files.insert(name.clone(), data).is_some() {
            return Err(pack_error(format!("包内含重复文件：{name}")));
        }
    }

    let mut required = |name: &str| files.remove(name).ok_or_else(|| pack_error(format!("缺少 {name}")));
    let manifest = parse_object(&required("manifest.json")?, "manifest.json", SCHEMA)?;
    let entries = parse_entries(&required("dict.json")?, "dict.json", SCHEMA)?;
    validate_entries(&entries)?;
    let glossary = files.remove("glossary.json")
        .map(|bytes| parse_entries(&bytes, "glossary.json", GLOSSARY_SCHEMA)).transpose()?;
    Ok(DictPack { manifest, entries, glossary, extras: files })
}

/// Build a .aeloc ZIP compatible with the version 1 dictionary specification.
pub fn build_pack(options: &PackBuildOptions, entries: &Map<String, Value>) -> Result<Vec<u8>> {
    validate_entries(entries)?;
    let glossary = (!options.glossary.is_empty()).then_some(&options.glossary);
    let mut payload = payload(entries, glossary)?;
    for (name, bytes) in [
        ("LICENSE.txt", options.license_text.as_bytes()),
        ("README.md", options.readme.as_bytes()),
        ("icon.png", options.icon_png.as_deref().unwrap_or_default()),
    ] {
        if !bytes.is_empty() {
            payload.insert(name.into(), bytes.to_vec());
        }
    }
    let files: Map<String, Value> = payload.iter().map(|(name, data)| {
        (name.clone(), json!({"sha256": sha256(data), "bytes": data.len()}))
    }).collect();

    let mut manifest = json!({
        "schema": SCHEMA, "id": options.pack_id, "name": options.name, "version": options.version,
        "author": options.author, "license": options.license_id, "description": options.description,
        "created": options.created, "updated": options.created,
        "appliesTo": null,
        "stats": {"entries": entries.len(), "glossary": options.glossary.len()}, "files": null,
    });
    manifest["appliesTo"] = options.applies_to.clone().unwrap_or_else(|| json!({"aeVersions": [], "plugins": [], "encoding": "auto"}));
    manifest["files"] = Value::Object(files);
    if let Some(secret) = &options.signing_key {
        let (public, signature) = dictpack::sign(&canonical(&manifest)?, &payload, secret);
        manifest["signature"] = json!({
            "alg": "ed25519", "publicKey": STANDARD.encode(public), "sig": STANDARD.encode(signature),
        });
    }
    let manifest = canonical(&manifest)?;
    let expanded = manifest.len().saturating_add(payload.values().map(|data| data.len()).sum());
    if expanded > MAX_EXPANDED_BYTES {
        return Err(pack_error("解压后的词典包超过大小上限"));
    }
    let bytes = dictpack::archive(&manifest, &payload)?;
    if bytes.len() > MAX_PACK_BYTES {
        return Err(pack_error(format!("包体积超过上限 {MAX_PACK_BYTES} 字节")));
    }
    Ok(bytes)
}

pub fn write_pack(path: &Path, bytes: &[u8]) -> Result<()> {
    Ok(atomic_write(path, bytes)?)
}

fn pack_error(message: impl Into<String>) -> Error {
    Error::Pack(message.into())
}

fn parse_object(bytes: &[u8], name: &str, schema: &str) -> Result<Map<String, Value>> {
    let obj: Map<String, Value> = serde_json::from_slice(bytes)?;
    if obj.get("schema").and_then(Value::as_str) != Some(schema) {
        return Err(pack_error(format!("{name} schema 不匹配，期望 {schema}")));
    }
    Ok(obj)
}

fn parse_entries(bytes: &[u8], name: &str, schema: &str) -> Result<Map<String, Value>> {
    match parse_object(bytes, name, schema)?.shift_remove("entries") {
        Some(Value::Object(entries)) => Ok(entries),
        None | Some(Value::Null) => Ok(Map::new()),
        _ => Err(pack_error(format!("{name} 的 entries 必须是对象"))),
    }
}

fn validate_entries(entries: &Map<String, Value>) -> Result<()> {
    if entries.len() > MAX_ENTRIES {
        return Err(pack_error(format!("词条数超过上限 {MAX_ENTRIES}")));
    }
    for (key, value) in entries {
        if key.is_empty() {
            return Err(pack_error("词条键必须是非空字符串"));
        }
        let zh = value.get("zh").and_then(Value::as_str).filter(|zh| !zh.is_empty())
            .ok_or_else(|| pack_error(format!("词条 {key:?} 的 zh 必须是非空字符串")))?;
        if zh.chars().any(
            |c| matches!(c, '\0'..='\u{8}' | '\u{b}'..='\u{c}' | '\u{e}'..='\u{1f}' | '\u{fffd}'),
        ) {
            return Err(pack_error(format!("词条 {key:?} 的译名含控制字符或替换字符")));
        }
        if value.get("priority").is_some_and(|p| match p {
            Value::Bool(_) => false,
            Value::Number(n) => n.as_str().contains(['.', 'e', 'E']),
            _ => true,
        }) {
            return Err(pack_error(format!("词条 {key:?} 的 priority 必须是整数")));
        }
    }
    Ok(())
}

fn canonical_entries(schema: &str, entries: &Map<String, Value>) -> Result<Vec<u8>> {
    let mut bytes = b"{\"entries\":".to_vec();
    canonical_object(entries, &mut bytes)?;
    bytes.extend_from_slice(b",\"schema\":");
    serde_json::to_writer(&mut bytes, schema)?;
    bytes.push(b'}');
    Ok(bytes)
}

fn canonical(value: &Value) -> Result<Vec<u8>> {
    let mut bytes = Vec::new();
    canonical_value(value, &mut bytes)?;
    Ok(bytes)
}

fn canonical_object(object: &Map<String, Value>, bytes: &mut Vec<u8>) -> Result<()> {
    let mut fields: Vec<_> = object.iter().collect();
    fields.sort_unstable_by_key(|(key, _)| *key);
    bytes.push(b'{');
    for (i, (key, value)) in fields.into_iter().enumerate() {
        if i > 0 {
            bytes.push(b',');
        }
        serde_json::to_writer(&mut *bytes, key)?;
        bytes.push(b':');
        canonical_value(value, bytes)?;
    }
    bytes.push(b'}');
    Ok(())
}

fn canonical_value(value: &Value, bytes: &mut Vec<u8>) -> Result<()> {
    match value {
        Value::Object(object) => canonical_object(object, bytes)?,
        Value::Array(array) => {
            bytes.push(b'[');
            for (i, value) in array.iter().enumerate() {
                if i > 0 {
                    bytes.push(b',');
                }
                canonical_value(value, bytes)?;
            }
            bytes.push(b']');
        }
        Value::Number(number) if number.as_str().contains(['.', 'e', 'E']) => {
            // Match the Python producer's shortest float notation and padded exponents.
            let float = number.as_f64().ok_or_else(|| pack_error("词典包数字超出范围"))?;
            let scientific = format!("{float:e}");
            let (mantissa, exponent) = scientific.split_once('e').expect("scientific notation");
            let exponent: i32 = exponent.parse().expect("numeric exponent");
            if !(-4..16).contains(&exponent) {
                write!(bytes, "{mantissa}e{exponent:+03}")?;
            } else {
                write!(bytes, "{float}")?;
                if float.fract() == 0.0 {
                    bytes.extend_from_slice(b".0");
                }
            }
        }
        _ => serde_json::to_writer(bytes, value)?,
    }
    Ok(())
}
