//! 已部署的 .dat 格式。调用方决定 JSON 的键顺序和分隔符。
use flate2::{Compression, write::ZlibEncoder};
use sha2::{Digest, Sha256};
use std::io::{self, Write};

pub(crate) fn xor_counter(bytes: &mut [u8], key: &[u8]) {
    let mut hash = Sha256::digest(key);
    for chunk in bytes.chunks_mut(32) {
        for (byte, mask) in chunk.iter_mut().zip(hash) {
            *byte ^= mask;
        }
        hash = Sha256::digest(hash);
    }
}

pub(crate) fn encode(mut plain: Vec<u8>, key: &[u8]) -> io::Result<Vec<u8>> {
    xor_counter(&mut plain, key);
    let mut encoder = ZlibEncoder::new(Vec::new(), Compression::new(6));
    encoder.write_all(&plain)?;
    encoder.finish()
}
