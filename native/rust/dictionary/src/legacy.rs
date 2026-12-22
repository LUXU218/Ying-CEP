use std::{collections::BTreeMap, env, fs, io::Read, path::Path};

use aes_gcm::{Aes256Gcm, KeyInit, Nonce, aead::{Aead, Payload}};
use flate2::read::ZlibDecoder;
use serde_json::{Map, Value};
use sha2::{Digest, Sha256};

use crate::{Error, Result, atomic_write, legacy_dat};

const COUNTER_KEY: &[u8] = b"AeLocalizer-dictionary-format-v1";
const MAX_DICTIONARY_BYTES: usize = 128 * 1024 * 1024;

pub type LayerEntries = BTreeMap<String, String>;

/// Legacy format parameters. LXAE2 files require a caller-supplied AES master key.
pub struct LegacyKeys {
    counter_key: Vec<u8>,
    aes_master: Option<[u8; 32]>,
}

impl LegacyKeys {
    pub fn new(counter_key: Option<Vec<u8>>, aes_master: Option<[u8; 32]>) -> Self {
        Self {
            counter_key: counter_key.filter(|key| !key.is_empty())
                .unwrap_or_else(|| COUNTER_KEY.to_vec()),
            aes_master,
        }
    }

    /// Read the same optional legacy key variables as the original desktop.
    pub fn from_environment() -> Self {
        let counter = env::var("AELOC_LEGACY_DICT_KEY").ok().map(String::into_bytes);
        let aes = env::var("AELOC_LEGACY_AES_MASTER_HEX").ok()
            .and_then(|hex| {
                let digits: String = hex.chars().filter(|c| !c.is_ascii_whitespace()).collect();
                hex::decode(digits).ok()?.try_into().ok()
            });
        Self::new(counter, aes)
    }
}

impl Default for LegacyKeys {
    fn default() -> Self {
        Self::new(None, None)
    }
}

/// Read a plain JSON dictionary, counter-stream .dat, LXDC2, or LXAE2.
pub fn read_legacy_dict(path: &Path, keys: &LegacyKeys) -> Result<LayerEntries> {
    let blob = fs::read(path)?;
    let stream_id = path.file_stem().and_then(|name| name.to_str()).unwrap_or_default();
    let decoded;
    let raw = if blob.starts_with(b"LXAE2") {
        decoded = decrypt_lxae2(&blob, stream_id, keys)
            .ok_or_else(|| legacy_error(path, "LXAE2 解密失败（文件损坏或本机密钥不可用）"))?;
        &decoded
    } else if blob.starts_with(b"LXDC2") {
        decoded = decrypt_lxdc2(&blob, stream_id, keys)
            .ok_or_else(|| legacy_error(path, "LXDC2 解密失败（文件损坏或 stream_id 不符）"))?;
        &decoded
    } else if let Some(mut bytes) = decompress(&blob, MAX_DICTIONARY_BYTES) {
        legacy_dat::xor_counter(&mut bytes, &keys.counter_key);
        decoded = bytes;
        &decoded
    } else {
        &blob
    };
    let object: Map<String, Value> =
        serde_json::from_slice(raw).map_err(|_| legacy_error(path, "无法读取词典 JSON 对象"))?;
    Ok(string_entries(object))
}

pub(crate) fn string_entries(entries: Map<String, Value>) -> LayerEntries {
    entries.into_iter().filter_map(|(key, value)| match value {
        Value::String(zh) => Some((key, zh)),
        _ => None,
    }).collect()
}

/// Load a named layer. An existing .dat is authoritative even if it cannot be decoded.
pub fn load_legacy_layer(directory: &Path, name: &str, keys: &LegacyKeys) -> Result<LayerEntries> {
    if !crate::file_names::ordinary_component(name) {
        return Err(legacy_error(directory, "词典层名称无效"));
    }
    for extension in ["dat", "json"] {
        let path = directory.join(format!("{name}.{extension}"));
        if path.try_exists()? {
            return read_legacy_dict(&path, keys);
        }
    }
    Ok(LayerEntries::new())
}

/// Atomically write the counter-stream .dat format read by deployed engines.
pub fn write_legacy_dat(path: &Path, terms: &LayerEntries, keys: &LegacyKeys) -> Result<usize> {
    let plain = serde_json::to_vec(terms)?;
    if plain.len() > MAX_DICTIONARY_BYTES {
        return Err(legacy_error(path, "词典超过大小上限"));
    }
    let blob = legacy_dat::encode(plain, &keys.counter_key)?;
    atomic_write(path, &blob)?;
    Ok(blob.len())
}

fn legacy_error(path: &Path, reason: &'static str) -> Error {
    Error::Legacy { path: path.to_owned(), reason }
}

fn decompress(blob: &[u8], limit: usize) -> Option<Vec<u8>> {
    let mut output = Vec::new();
    ZlibDecoder::new(blob).take(limit as u64 + 1).read_to_end(&mut output).ok()?;
    (output.len() <= limit).then_some(output)
}

fn decrypt_lxdc2(blob: &[u8], stream_id: &str, keys: &LegacyKeys) -> Option<Vec<u8>> {
    let size = u32::from_le_bytes(blob.get(5..9)?.try_into().ok()?) as usize;
    if size > MAX_DICTIONARY_BYTES {
        return None;
    }
    let digest = blob.get(9..41)?;
    let mut body = decompress(blob.get(41..)?, size)?;
    if body.len() != size {
        return None;
    }
    let prefix = Sha256::new().chain_update(&keys.counter_key).chain_update(b"|")
        .chain_update(stream_id.as_bytes()).chain_update(b"|");
    for (index, chunk) in body.chunks_mut(32).enumerate() {
        let hash = prefix.clone().chain_update((index as u64).to_le_bytes());
        for (byte, term) in chunk.iter_mut().zip(hash.finalize()) {
            *byte ^= term;
        }
    }
    (Sha256::digest(&body).as_slice() == digest).then_some(body)
}

fn decrypt_lxae2(blob: &[u8], stream_id: &str, keys: &LegacyKeys) -> Option<Vec<u8>> {
    let size = u32::from_le_bytes(blob.get(17..21)?.try_into().ok()?) as usize;
    let body = blob.get(21..)?;
    if size > MAX_DICTIONARY_BYTES || body.len() != size + 16 {
        return None;
    }
    let mut hash = Sha256::new();
    hash.update(keys.aes_master.as_ref()?);
    hash.update(b"||");
    hash.update(stream_id.as_bytes());
    let cipher = Aes256Gcm::new_from_slice(&hash.finalize()).ok()?;
    let nonce = Nonce::from_slice(blob.get(5..17)?);
    cipher.decrypt(nonce, Payload { msg: body, aad: stream_id.as_bytes(), }).ok()
}
