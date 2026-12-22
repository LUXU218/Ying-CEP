use std::{os::windows::ffi::OsStrExt, path::Path, ptr};

use image::RgbaImage;
use windows::{
    Win32::{
        Foundation::GENERIC_READ,
        Graphics::Imaging::{
            CLSID_WICImagingFactory, GUID_WICPixelFormat32bppRGBA, IWICBitmapSource,
            IWICImagingFactory, WICBitmapDitherTypeNone, WICBitmapInterpolationModeFant,
            WICBitmapPaletteTypeCustom, WICDecodeMetadataCacheOnDemand,
        },
        System::Com::{
            CLSCTX_INPROC_SERVER, COINIT_MULTITHREADED, CoCreateInstance, CoInitializeEx,
            CoUninitialize,
        },
    },
    core::{Error, HRESULT, Interface, PCWSTR},
};

pub(super) struct Apartment;

impl Apartment {
    pub(super) fn enter() -> windows::core::Result<Self> {
        unsafe {
            CoInitializeEx(None, COINIT_MULTITHREADED).ok()?;
        }
        Ok(Self)
    }
}

impl Drop for Apartment {
    fn drop(&mut self) {
        unsafe {
            CoUninitialize();
        }
    }
}

pub(super) fn image(path: &Path) -> windows::core::Result<RgbaImage> {
    let _apartment = Apartment::enter()?;
    let filename: Vec<_> = path.as_os_str().encode_wide().chain(Some(0)).collect();
    unsafe {
        let factory: IWICImagingFactory =
            CoCreateInstance(&CLSID_WICImagingFactory, None, CLSCTX_INPROC_SERVER)?;
        let decoder = factory.CreateDecoderFromFilename(
            PCWSTR(filename.as_ptr()),
            None,
            GENERIC_READ,
            WICDecodeMetadataCacheOnDemand,
        )?;
        let bitmap: IWICBitmapSource = decoder.GetFrame(0)?.cast()?;
        let (mut width, mut height) = (0, 0);
        bitmap.GetSize(&mut width, &mut height)?;
        if width == 0 || height == 0 {
            return Err(Error::new(HRESULT(0x8007000du32 as i32), "图片尺寸无效"));
        }
        let scale = (1920.0 / f64::from(width))
            .min(1080.0 / f64::from(height))
            .min(1.0);
        let source = if scale < 1.0 {
            width = (f64::from(width) * scale).round().max(1.0) as u32;
            height = (f64::from(height) * scale).round().max(1.0) as u32;
            let scaler = factory.CreateBitmapScaler()?;
            scaler.Initialize(&bitmap, width, height, WICBitmapInterpolationModeFant)?;
            scaler.cast()?
        } else {
            bitmap
        };
        let converter = factory.CreateFormatConverter()?;
        converter.Initialize(
            &source,
            &GUID_WICPixelFormat32bppRGBA,
            WICBitmapDitherTypeNone,
            None,
            0.0,
            WICBitmapPaletteTypeCustom,
        )?;
        let mut pixels = vec![0; (width * height * 4) as usize];
        converter.CopyPixels(ptr::null(), width * 4, &mut pixels)?;
        RgbaImage::from_raw(width, height, pixels)
            .ok_or_else(|| Error::new(HRESULT(0x8007000du32 as i32), "图片像素格式无效"))
    }
}
