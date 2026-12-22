use std::{
    fs::{self, File},
    io::{self, Read},
    path::{Path, PathBuf},
};

use crate::Error;

const IMAGE_EXTENSIONS: &[&str] = &["jpg", "jpeg", "png", "webp", "gif", "bmp", "avif"];
const VIDEO_EXTENSIONS: &[&str] = &["mp4", "webm", "mkv", "avi", "mov"];
const IMAGE_HEADER_LIMIT: u64 = 1024 * 1024;

pub(crate) enum MediaKind {
    Image,
    Video,
}

pub(crate) fn local_media(path: &Path) -> Result<(PathBuf, MediaKind), Error> {
    let path = normalized_path(path).map_err(read_error)?;
    if path.is_file() {
        let ext = extension(&path);
        if IMAGE_EXTENSIONS.contains(&ext.as_str()) && valid_image(&path).map_err(read_error)? {
            return Ok((path, MediaKind::Image));
        }
        if VIDEO_EXTENSIONS.contains(&ext.as_str()) { return Ok((path, MediaKind::Video)); }
    }
    Err(Error::Settings("不支持的壁纸文件".into()))
}

fn read_error(error: io::Error) -> Error {
    Error::Settings(format!("无法读取壁纸文件：{error}"))
}

fn valid_image(path: &Path) -> io::Result<bool> {
    let mut header = Vec::new();
    File::open(path)?.take(IMAGE_HEADER_LIMIT).read_to_end(&mut header)?;
    if ["jpg", "png", "webp", "gif", "bmp"].iter()
        .any(|extension| image_dimensions(extension, &header).is_some()) {
        return Ok(true);
    }
    if header.get(4..8) == Some(b"ftyp") {
        let ftyp_len = u32::from_be_bytes(header[..4].try_into().expect("four-byte ftyp size")) as usize;
        return Ok(header.get(8..ftyp_len).is_some_and(|brands| {
            brands.as_chunks::<4>().0.iter().any(|brand| matches!(brand, b"avif" | b"avis"))
        }));
    }
    Ok(false)
}

fn normalized_path(path: &Path) -> io::Result<PathBuf> {
    let resolved = fs::canonicalize(path)?;
    #[cfg(windows)] {
        // The renderer accepts ordinary Windows paths.
        let raw = resolved.to_string_lossy();
        if let Some(unc) = raw.strip_prefix(r"\\?\UNC\") {
            return Ok(PathBuf::from(format!(r"\\{unc}")));
        }
        if let Some(local) = raw.strip_prefix(r"\\?\") && local.as_bytes().get(1) == Some(&b':') {
            return Ok(PathBuf::from(local));
        }
    }
    Ok(resolved)
}

fn extension(path: &Path) -> String {
    path.extension().and_then(|ext| ext.to_str()).unwrap_or_default().to_ascii_lowercase()
}

fn image_dimensions(extension: &str, bytes: &[u8]) -> Option<(u32, u32)> {
    let dimensions = match extension {
        "png" if bytes.starts_with(b"\x89PNG\r\n\x1a\n\0\0\0\x0dIHDR") && bytes.len() >= 33 => (
            read_be_32(bytes.get(16..20)?)?,
            read_be_32(bytes.get(20..24)?)?,
        ),
        "jpg" => jpeg_dimensions(bytes)?,
        "gif" if bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a") => (
            u32::from(read_le_16(bytes.get(6..8)?)?),
            u32::from(read_le_16(bytes.get(8..10)?)?),
        ),
        "bmp" if bytes.starts_with(b"BM") => bmp_dimensions(bytes)?,
        "webp" if bytes.starts_with(b"RIFF") && bytes.get(8..12) == Some(b"WEBP") => {
            webp_dimensions(bytes)?
        }
        _ => return None,
    };
    let (width, height) = dimensions;
    (width > 0 && height > 0 && width <= i32::MAX as u32 && height <= i32::MAX as u32)
        .then_some(dimensions)
}

fn jpeg_dimensions(mut bytes: &[u8]) -> Option<(u32, u32)> {
    bytes = bytes.strip_prefix(b"\xff\xd8")?;
    while let Some(rest) = bytes.strip_prefix(b"\xff") {
        let (&marker, rest) = rest.split_first()?;
        bytes = rest;
        match marker {
            0xff | 0xd0..=0xd7 | 0x01 => continue,
            0x00 | 0xd8..=0xda => return None,
            _ => {}
        }
        let length = usize::from(u16::from_be_bytes(bytes.get(..2)?.try_into().ok()?));
        if length < 2 { return None; }
        let (segment, rest) = bytes.split_at_checked(length)?;
        if matches!(marker, 0xc0..=0xc3 | 0xc5..=0xc7 | 0xc9..=0xcb | 0xcd..=0xcf) {
            let height = u16::from_be_bytes(segment.get(3..5)?.try_into().ok()?);
            let width = u16::from_be_bytes(segment.get(5..7)?.try_into().ok()?);
            return Some((u32::from(width), u32::from(height)));
        }
        bytes = rest;
    }
    None
}

fn bmp_dimensions(bytes: &[u8]) -> Option<(u32, u32)> {
    let dib_size = u32::from_le_bytes(bytes.get(14..18)?.try_into().ok()?);
    if dib_size == 12 {
        return Some((
            u32::from(read_le_16(bytes.get(18..20)?)?),
            u32::from(read_le_16(bytes.get(20..22)?)?),
        ));
    }
    if dib_size < 40 { return None; }
    Some((
        u32::try_from(i32::from_le_bytes(bytes.get(18..22)?.try_into().ok()?)).ok()?,
        i32::from_le_bytes(bytes.get(22..26)?.try_into().ok()?).unsigned_abs(),
    ))
}

fn webp_dimensions(bytes: &[u8]) -> Option<(u32, u32)> {
    match bytes.get(12..16)? {
        b"VP8X" => {
            let [w0, w1, w2, h0, h1, h2]: [u8; 6] = bytes.get(24..30)?.try_into().ok()?;
            Some((u32::from_le_bytes([w0, w1, w2, 0]) + 1, u32::from_le_bytes([h0, h1, h2, 0]) + 1))
        }
        b"VP8L" if bytes.get(20) == Some(&0x2f) => {
            let packed = u32::from_le_bytes(bytes.get(21..25)?.try_into().ok()?);
            Some(((packed & 0x3fff) + 1, ((packed >> 14) & 0x3fff) + 1))
        }
        b"VP8 " if bytes.get(23..26) == Some(b"\x9d\x01\x2a") => Some((
            u32::from(read_le_16(bytes.get(26..28)?)? & 0x3fff),
            u32::from(read_le_16(bytes.get(28..30)?)? & 0x3fff),
        )),
        _ => None,
    }
}

fn read_be_32(bytes: &[u8]) -> Option<u32> {
    Some(u32::from_be_bytes(bytes.try_into().ok()?))
}

fn read_le_16(bytes: &[u8]) -> Option<u16> {
    Some(u16::from_le_bytes(bytes.try_into().ok()?))
}
