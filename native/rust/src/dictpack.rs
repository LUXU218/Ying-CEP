//! Archive and Ed25519 operations on canonical aeloc-dict/1 bytes.

use std::{
    collections::BTreeMap,
    io::{Cursor, Write},
};

use ed25519_dalek::{Signature, Signer, SigningKey, VerifyingKey};
use sha2::{Digest, Sha256};
use zip::{CompressionMethod, ZipWriter, result::ZipResult, write::SimpleFileOptions};

type Payload = BTreeMap<String, Vec<u8>>;

pub fn archive(manifest: &[u8], payload: &Payload) -> ZipResult<Vec<u8>> {
    let mut writer = ZipWriter::new(Cursor::new(Vec::new()));
    let options = SimpleFileOptions::default()
        .compression_method(CompressionMethod::Deflated)
        .compression_level(Some(9));
    writer.start_file("manifest.json", options)?;
    writer.write_all(manifest)?;
    for (name, bytes) in payload {
        writer.start_file(name, options)?;
        writer.write_all(bytes)?;
    }
    Ok(writer.finish()?.into_inner())
}

fn signature_digest(unsigned_manifest: &[u8], payload: &Payload) -> [u8; 32] {
    let mut hash = Sha256::new();
    hash.update(unsigned_manifest);
    for (name, bytes) in payload {
        hash.update(name.as_bytes());
        hash.update(bytes);
    }
    hash.finalize().into()
}

pub fn sign(unsigned_manifest: &[u8], payload: &Payload, key: &[u8; 32]) -> ([u8; 32], [u8; 64]) {
    let key = SigningKey::from_bytes(key);
    let signature = key.sign(&signature_digest(unsigned_manifest, payload));
    (key.verifying_key().to_bytes(), signature.to_bytes())
}

pub fn verify(
    unsigned_manifest: &[u8],
    payload: &Payload,
    key: &[u8; 32],
    signature: &[u8; 64],
) -> bool {
    let Ok(key) = VerifyingKey::from_bytes(key) else {
        return false;
    };
    key.verify_strict(
        &signature_digest(unsigned_manifest, payload),
        &Signature::from_bytes(signature),
    )
    .is_ok()
}
