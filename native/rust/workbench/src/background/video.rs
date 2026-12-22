use std::{os::windows::ffi::OsStrExt, path::Path, ptr, slice};

use image::RgbaImage;
use windows::{
    Win32::{
        Foundation::{FreeLibrary, HMODULE},
        Media::MediaFoundation::*,
        System::{
            Com::StructuredStorage::PROPVARIANT,
            LibraryLoader::{GetProcAddress, LOAD_LIBRARY_SEARCH_SYSTEM32, LoadLibraryExW},
            Variant::VT_I8,
        },
    },
    core::{Error, GUID, HRESULT, PCWSTR, s, w},
};

use super::wic::Apartment;

const VIDEO_STREAM: u32 = MF_SOURCE_READER_FIRST_VIDEO_STREAM.0 as u32;
const MAX_OUTPUT_SIDE: u32 = 1280;

struct Module(HMODULE);

impl Drop for Module {
    fn drop(&mut self) {
        unsafe {
            let _ = FreeLibrary(self.0);
        }
    }
}

type Startup = unsafe extern "system" fn(u32, u32) -> HRESULT;
type Shutdown = unsafe extern "system" fn() -> HRESULT;
type CreateAttributes = unsafe extern "system" fn(*mut Option<IMFAttributes>, u32) -> HRESULT;
type CreateMediaType = unsafe extern "system" fn(*mut Option<IMFMediaType>) -> HRESULT;
type CreateReader = unsafe extern "system" fn(
    PCWSTR,
    *mut core::ffi::c_void,
    *mut Option<IMFSourceReader>,
) -> HRESULT;

struct MediaFoundation {
    shutdown: Shutdown,
    attributes: CreateAttributes,
    media_type: CreateMediaType,
    reader_from_url: CreateReader,
    _reader: Module,
    _platform: Module,
    _apartment: Apartment,
}

impl MediaFoundation {
    fn start() -> windows::core::Result<Self> {
        unsafe {
            let apartment = Apartment::enter()?;
            // Media Foundation is optional on Windows N. Use the system DLLs only when opening a video.
            let platform = Module(LoadLibraryExW(
                w!("mfplat.dll"),
                None,
                LOAD_LIBRARY_SEARCH_SYSTEM32,
            )?);
            let reader = Module(LoadLibraryExW(
                w!("mfreadwrite.dll"),
                None,
                LOAD_LIBRARY_SEARCH_SYSTEM32,
            )?);
            macro_rules! resolve {
                ($module:expr, $symbol:literal, $signature:ty) => {{
                    let address =
                        GetProcAddress($module.0, s!($symbol)).ok_or_else(Error::from_thread)?;
                    std::mem::transmute::<unsafe extern "system" fn() -> isize, $signature>(address)
                }};
            }
            let startup = resolve!(platform, "MFStartup", Startup);
            let shutdown = resolve!(platform, "MFShutdown", Shutdown);
            let attributes = resolve!(platform, "MFCreateAttributes", CreateAttributes);
            let media_type = resolve!(platform, "MFCreateMediaType", CreateMediaType);
            let reader_from_url = resolve!(reader, "MFCreateSourceReaderFromURL", CreateReader);
            startup(MF_VERSION, MFSTARTUP_FULL).ok()?;
            Ok(Self {
                shutdown,
                attributes,
                media_type,
                reader_from_url,
                _reader: reader,
                _platform: platform,
                _apartment: apartment,
            })
        }
    }
}

impl Drop for MediaFoundation {
    fn drop(&mut self) {
        unsafe {
            let _ = (self.shutdown)();
        }
    }
}

pub(super) struct Decoder {
    reader: IMFSourceReader,
    size: (u32, u32),
    stride: i32,
    _runtime: MediaFoundation,
}

pub(super) enum Sample {
    Video { image: RgbaImage, timestamp: i64 },
    End,
    Pending,
}

impl Decoder {
    pub(super) fn open(path: &Path) -> Result<Self, String> {
        Self::open_native(path).map_err(|error| format!("此视频的编码当前无法播放（{error}）"))
    }

    fn open_native(path: &Path) -> windows::core::Result<Self> {
        let runtime = MediaFoundation::start()?;
        let file: Vec<_> = path.as_os_str().encode_wide().chain(Some(0)).collect();
        unsafe {
            let mut attributes = None;
            (runtime.attributes)(&mut attributes, 1).ok()?;
            let attributes = attributes.expect("successful attribute creation");
            attributes.SetUINT32(&MF_SOURCE_READER_ENABLE_ADVANCED_VIDEO_PROCESSING, 1)?;
            use windows::core::Interface;
            let mut reader = None;
            (runtime.reader_from_url)(PCWSTR(file.as_ptr()), attributes.as_raw(), &mut reader)
                .ok()?;
            let reader = reader.expect("successful source reader creation");
            reader.SetStreamSelection(MF_SOURCE_READER_ALL_STREAMS.0 as u32, false)?;
            reader.SetStreamSelection(VIDEO_STREAM, true)?;

            let requested = rgb_type(&runtime)?;
            let native = reader.GetNativeMediaType(VIDEO_STREAM, 0)?;
            let (width, height) = dimensions(&native)?;
            if let Some((width, height)) = scaled(width, height) {
                requested.SetUINT64(
                    &MF_MT_FRAME_SIZE,
                    (u64::from(width) << 32) | u64::from(height),
                )?;
            }
            if reader
                .SetCurrentMediaType(VIDEO_STREAM, None, &requested)
                .is_err()
            {
                reader.SetCurrentMediaType(VIDEO_STREAM, None, &rgb_type(&runtime)?)?;
            }
            let mut decoder = Self {
                reader,
                size: (0, 0),
                stride: 0,
                _runtime: runtime,
            };
            decoder.read_layout()?;
            Ok(decoder)
        }
    }

    fn read_layout(&mut self) -> windows::core::Result<()> {
        unsafe {
            let media_type = self.reader.GetCurrentMediaType(VIDEO_STREAM)?;
            let (width, height) = dimensions(&media_type)?;
            self.size = (width, height);
            self.stride = media_type
                .GetUINT32(&MF_MT_DEFAULT_STRIDE)
                .map_or(-(width as i32).saturating_mul(4), |value| value as i32);
        }
        Ok(())
    }

    pub(super) fn next(&mut self) -> Result<Sample, String> {
        self.next_native()
            .map_err(|error| format!("视频解码失败（{error}）"))
    }

    fn next_native(&mut self) -> windows::core::Result<Sample> {
        let (mut flags, mut timestamp, mut sample) = (0, 0, None);
        unsafe {
            self.reader.ReadSample(
                VIDEO_STREAM,
                0,
                None,
                Some(&mut flags),
                Some(&mut timestamp),
                Some(&mut sample),
            )?;
            if flags & MF_SOURCE_READERF_CURRENTMEDIATYPECHANGED.0 as u32 != 0 {
                self.read_layout()?;
            }
            if let Some(sample) = sample {
                let buffer = sample.ConvertToContiguousBuffer()?;
                let (mut address, mut length) = (ptr::null_mut(), 0);
                buffer.Lock(&mut address, None, Some(&mut length))?;
                let image = if address.is_null() {
                    None
                } else {
                    let bytes = slice::from_raw_parts(address, length as usize);
                    copy_bgra(bytes, self.size, self.stride)
                };
                buffer.Unlock()?;
                return image
                    .map(|image| Sample::Video { image, timestamp })
                    .ok_or_else(|| {
                        windows::core::Error::new(
                            windows::core::HRESULT(0x8007000du32 as i32),
                            "视频帧格式无效",
                        )
                    });
            }
        }
        if flags & MF_SOURCE_READERF_ENDOFSTREAM.0 as u32 != 0 {
            Ok(Sample::End)
        } else {
            Ok(Sample::Pending)
        }
    }

    pub(super) fn rewind(&mut self) -> Result<(), String> {
        let mut start = PROPVARIANT::default();
        unsafe {
            let value = &mut *start.Anonymous.Anonymous;
            value.vt = VT_I8;
            value.Anonymous.hVal = 0;
            self.reader
                .SetCurrentPosition(&GUID::zeroed(), &start)
                .map_err(|error| format!("无法重新播放视频（{error}）"))
        }
    }
}

fn rgb_type(runtime: &MediaFoundation) -> windows::core::Result<IMFMediaType> {
    unsafe {
        let mut media = None;
        (runtime.media_type)(&mut media).ok()?;
        let media = media.expect("successful media type creation");
        media.SetGUID(&MF_MT_MAJOR_TYPE, &MFMediaType_Video)?;
        media.SetGUID(&MF_MT_SUBTYPE, &MFVideoFormat_RGB32)?;
        Ok(media)
    }
}

fn dimensions(media: &IMFMediaType) -> windows::core::Result<(u32, u32)> {
    let packed = unsafe { media.GetUINT64(&MF_MT_FRAME_SIZE)? };
    Ok(((packed >> 32) as u32, packed as u32))
}

fn scaled(width: u32, height: u32) -> Option<(u32, u32)> {
    let side = width.max(height);
    if side <= MAX_OUTPUT_SIDE {
        return None;
    }
    let dimension = |value| {
        let scaled = (u64::from(value) * u64::from(MAX_OUTPUT_SIDE) / u64::from(side)) as u32;
        (scaled & !1).max(2)
    };
    Some((dimension(width), dimension(height)))
}

fn copy_bgra(bytes: &[u8], (width, height): (u32, u32), stride: i32) -> Option<RgbaImage> {
    let row_bytes = (width as usize).checked_mul(4)?;
    let pitch = stride.unsigned_abs() as usize;
    let rows = height as usize;
    if row_bytes == 0
        || rows == 0
        || pitch < row_bytes
        || pitch.checked_mul(rows)? > bytes.len()
        || width > 8192
        || height > 8192
    {
        return None;
    }
    let mut rgba = vec![0; row_bytes * rows];
    for (y, row) in rgba.chunks_exact_mut(row_bytes).enumerate() {
        let source_y = if stride < 0 { rows - 1 - y } else { y };
        let source = &bytes[source_y * pitch..source_y * pitch + row_bytes];
        let pixels = source.as_chunks::<4>().0;
        for (out, &[b, g, r, _]) in row.as_chunks_mut::<4>().0.iter_mut().zip(pixels) {
            *out = [r, g, b, 255];
        }
    }
    RgbaImage::from_raw(width, height, rgba)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bottom_up_video_reads_with_row_padding() {
        let frame = copy_bgra(
            &[1, 2, 3, 0, 77, 77, 77, 77, 4, 5, 6, 0, 77, 77, 77, 77],
            (1, 2),
            -8,
        )
        .unwrap();
        assert_eq!(frame.as_raw(), &[6, 5, 4, 255, 3, 2, 1, 255]);
    }

    #[test]
    fn local_fixture_decodes_and_seeks() {
        let Some(path) = std::env::var_os("AELOC_BACKGROUND_TEST_VIDEO") else {
            return;
        };
        let mut reader = Decoder::open(Path::new(&path)).unwrap();
        let mut previous = None;
        let mut frames = 0;
        for _ in 0..500 {
            match reader.next().unwrap() {
                Sample::Video { image, timestamp } => {
                    assert!(image.width() > 0 && image.height() > 0);
                    assert!(previous.is_none_or(|last| timestamp >= last));
                    previous = Some(timestamp);
                    frames += 1;
                }
                Sample::Pending => {}
                Sample::End => break,
            }
        }
        assert!(frames > 0);
        reader.rewind().unwrap();
        assert!((0..60).any(|_| matches!(reader.next().unwrap(), Sample::Video { .. })));
    }
}
