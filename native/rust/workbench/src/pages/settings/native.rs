#[cfg(windows)]
pub(super) fn fonts() -> Vec<String> {
    use std::{collections::BTreeSet, ptr::null_mut};
    use windows_sys::Win32::Graphics::Gdi::{
        DEFAULT_CHARSET, EnumFontFamiliesExW, GetDC, LOGFONTW, ReleaseDC, TEXTMETRICW,
    };

    unsafe extern "system" fn record(
        font: *const LOGFONTW,
        _: *const TEXTMETRICW,
        _: u32,
        output: isize,
    ) -> i32 {
        let face = unsafe { &(*font).lfFaceName };
        let length = face
            .iter()
            .position(|&character| character == 0)
            .unwrap_or(face.len());
        let name = String::from_utf16_lossy(&face[..length]);
        if !name.is_empty() && !name.starts_with('@') {
            unsafe { &mut *(output as *mut BTreeSet<String>) }.insert(name);
        }
        1
    }

    let mut output = BTreeSet::new();
    unsafe {
        let dc = GetDC(null_mut());
        if !dc.is_null() {
            let filter = LOGFONTW {
                lfCharSet: DEFAULT_CHARSET,
                ..Default::default()
            };
            EnumFontFamiliesExW(dc, &filter, Some(record), &mut output as *mut _ as isize, 0);
            ReleaseDC(null_mut(), dc);
        }
    }
    output.into_iter().collect()
}

#[cfg(windows)]
pub(super) fn choose_color(window: &slint::Window, initial: &str) -> Option<String> {
    use raw_window_handle::{HasWindowHandle, RawWindowHandle};
    use windows_sys::Win32::UI::Controls::Dialogs::{
        CC_FULLOPEN, CC_RGBINIT, CHOOSECOLORW, ChooseColorW,
    };

    let handle = window.window_handle();
    let RawWindowHandle::Win32(owner) = handle.window_handle().ok()?.as_raw() else {
        return None;
    };
    let color = super::color_rgb(initial).unwrap_or(0);
    let [_, red, green, blue] = color.to_be_bytes();
    let mut custom = [0xffffff; 16];
    let mut chooser = CHOOSECOLORW {
        lStructSize: size_of::<CHOOSECOLORW>() as u32,
        hwndOwner: owner.hwnd.get() as _,
        rgbResult: u32::from_le_bytes([red, green, blue, 0]),
        lpCustColors: custom.as_mut_ptr(),
        Flags: CC_FULLOPEN | CC_RGBINIT,
        ..Default::default()
    };
    (unsafe { ChooseColorW(&mut chooser) } != 0).then(|| {
        let [red, green, blue, _] = chooser.rgbResult.to_le_bytes();
        format!("#{red:02x}{green:02x}{blue:02x}")
    })
}

#[cfg(not(windows))]
pub(super) fn fonts() -> Vec<String> {
    Vec::new()
}

#[cfg(not(windows))]
pub(super) fn choose_color(_: &slint::Window, _: &str) -> Option<String> {
    None
}
