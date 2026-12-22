use encoding_rs::{BIG5, EUC_KR, GBK, SHIFT_JIS, WINDOWS_1252};

use crate::win::ansi_code_page;

fn cut(raw: &[u8]) -> &[u8] { raw.split(|&b| b == 0).next().unwrap_or_default() }

fn latin1(raw: &[u8]) -> String { raw.iter().map(|byte| char::from(*byte)).collect() }

fn codec() -> &'static encoding_rs::Encoding {
    match ansi_code_page() {
        936 => GBK,
        950 => BIG5,
        932 => SHIFT_JIS,
        949 => EUC_KR,
        _ => WINDOWS_1252,
    }
}

/// Decode a NUL-terminated registry name. Bytes that cannot be decoded with
/// the build's encoding fall back to one character per byte, matching AE.
pub fn decode_name(raw: &[u8], encoding: &str) -> String {
    let raw = cut(raw);
    decode(raw, encoding).map_or_else(|| latin1(raw), |name| name.into_owned())
}

fn decode<'a>(raw: &'a [u8], encoding: &str) -> Option<std::borrow::Cow<'a, str>> {
    if encoding == "utf8" || raw.is_ascii() {
        std::str::from_utf8(raw).ok().map(Into::into)
    } else {
        codec().decode_without_bom_handling_and_without_replacement(raw)
    }
}

/// An unreadable internal name cannot identify an effect.
pub fn nameless(raw: &[u8], encoding: &str) -> bool {
    let raw = cut(raw);
    raw.is_empty() || (!raw.is_ascii() && decode(raw, encoding).is_none())
}

pub fn decode_utf16le(raw: &[u8]) -> String {
    let units = raw.as_chunks::<2>().0.iter().copied().map(u16::from_le_bytes).take_while(|&u| u != 0);
    char::decode_utf16(units).map(|ch| ch.unwrap_or(char::REPLACEMENT_CHARACTER)).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn utf8_names_cut_at_nul_and_fall_back_per_byte() {
        assert_eq!(decode_name(b"Glow\0tail", "utf8"), "Glow");
        assert_eq!(decode_name(&[0xff, b'A', 0], "utf8"), "\u{ff}A");
        assert!(nameless(&[0xff, 0], "utf8"));
        assert!(!nameless(b"Glow\0", "utf8"));
    }

    #[test]
    fn utf16_names_stop_at_the_terminator() {
        let raw: Vec<u8> = "模糊\0后"
            .encode_utf16()
            .flat_map(u16::to_le_bytes)
            .collect();
        assert_eq!(decode_utf16le(&raw), "模糊");
    }
}
