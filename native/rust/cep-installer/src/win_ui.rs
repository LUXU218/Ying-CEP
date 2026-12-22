use std::path::{Path, PathBuf};
#[cfg(windows)]
use windows::{
    Win32::{System::Com::*, UI::Shell::*},
    core::{HSTRING, Interface, Result as WinResult, w},
};

#[cfg(windows)]
fn hwnd(window: &slint::Window) -> *mut core::ffi::c_void {
    use raw_window_handle::{HasWindowHandle, RawWindowHandle};
    match window.window_handle().window_handle().map(|h| h.as_raw()) {
        Ok(RawWindowHandle::Win32(w)) => w.hwnd.get() as _,
        _ => std::ptr::null_mut(),
    }
}

#[cfg(windows)]
pub fn enable_dark_titlebar(window: &slint::Window) {
    use windows_sys::Win32::Graphics::Dwm::*;
    use windows_sys::Win32::UI::WindowsAndMessaging::*;

    let hwnd = hwnd(window);
    if hwnd.is_null() { return; }
    let set = |key: i32, value: u32| unsafe {
        DwmSetWindowAttribute(hwnd, key as u32, (&value as *const u32).cast(), size_of::<u32>() as u32)
    };
    // 旧版 Windows 10 使用属性 19，标题和边框颜色仅在支持的系统上生效。
    if set(DWMWA_USE_IMMERSIVE_DARK_MODE, 1) < 0 && set(19, 1) < 0 { eprintln!("系统未启用深色标题栏"); }
    for (key, color) in [(DWMWA_CAPTION_COLOR, 0x00361b17), (DWMWA_BORDER_COLOR, 0x00532b23)] {
        let status = set(key, color);
        if status < 0 { eprintln!("系统不支持窗口颜色属性 {key}（{status:#x}）"); }
    }
    let flags = SWP_NOMOVE | SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE | SWP_FRAMECHANGED;
    if unsafe { SetWindowPos(hwnd, std::ptr::null_mut(), 0, 0, 0, 0, flags) } == 0 {
        eprintln!("刷新窗口边框失败：{}", std::io::Error::last_os_error());
    }
}

#[cfg(windows)]
fn with_com<T>(action: impl FnOnce() -> WinResult<T>) -> WinResult<T> {
    unsafe { CoInitializeEx(None, COINIT_APARTMENTTHREADED).ok()?; }
    let result = action();
    unsafe { CoUninitialize(); }
    result
}

#[cfg(windows)]
pub fn choose_directory(window: &slint::Window, title: &str) -> Result<Option<PathBuf>, String> {
    use windows::Win32::Foundation::{ERROR_CANCELLED, HWND};
    let result = with_com(|| unsafe {
        let dialog: IFileDialog = CoCreateInstance(&FileOpenDialog, None, CLSCTX_INPROC_SERVER)?;
        dialog.SetOptions(dialog.GetOptions()? | FOS_PICKFOLDERS | FOS_FORCEFILESYSTEM)?;
        dialog.SetTitle(&HSTRING::from(title))?;
        dialog.Show(Some(HWND(hwnd(window))))?;
        let raw = dialog.GetResult()?.GetDisplayName(SIGDN_FILESYSPATH)?;
        let path = PathBuf::from(HSTRING::from_wide(raw.as_wide()).to_os_string());
        CoTaskMemFree(Some(raw.0.cast()));
        Ok(path)
    });
    match result {
        Ok(path) => Ok(Some(path)),
        Err(e) if e.code() == ERROR_CANCELLED.to_hresult() => Ok(None),
        Err(e) => Err(format!("选择目录失败：{e}")),
    }
}

#[cfg(windows)]
pub fn create_shortcut(file: &Path, manager: &Path, directory: &Path) -> Result<(), String> {
    with_com(|| unsafe {
        let link: IShellLinkW = CoCreateInstance(&ShellLink, None, CLSCTX_INPROC_SERVER)?;
        link.SetPath(&HSTRING::from(manager))?;
        link.SetArguments(w!("--manage"))?;
        link.SetWorkingDirectory(&HSTRING::from(directory))?;
        link.SetDescription(w!("管理 AeLocalizer · 映 的 AI 模型、路径迁移、缓存清理与卸载"))?;
        link.cast::<IPersistFile>()?.Save(&HSTRING::from(file), true)
    }).map_err(|e| format!("无法保存快捷方式 {}：{e}", file.display()))
}

#[cfg(windows)]
pub fn open_in_explorer(dir: &Path) -> Result<(), String> {
    let folder = dir.ancestors().find(|p| p.is_dir()).ok_or("找不到可打开的数据目录")?;
    std::process::Command::new("explorer.exe").arg(folder).spawn()
        .map(|_| ()).map_err(|e| format!("无法打开 {}：{e}", folder.display()))
}

pub fn open_mam2_source() -> Result<(), String> {
    const URL: &str = "https://huggingface.co/Chenyi007/Matting-Anything-2";
    #[cfg(windows)]
    {
        use windows::Win32::UI::WindowsAndMessaging::SW_SHOWNORMAL;
        let result = unsafe { ShellExecuteW(None, w!("open"), &HSTRING::from(URL), None, None, SW_SHOWNORMAL) };
        if result.0 as isize > 32 { return Ok(()); }
    }
    Err(format!("无法打开默认浏览器，请访问 {URL}"))
}

#[cfg(not(windows))]
pub fn enable_dark_titlebar(_: &slint::Window) {}
#[cfg(not(windows))]
pub fn choose_directory(_: &slint::Window, _: &str) -> Result<Option<PathBuf>, String> {
    Err("目录选择器仅支持 Windows".into())
}
#[cfg(not(windows))]
pub fn open_in_explorer(_: &Path) -> Result<(), String> { Err("资源管理器仅支持 Windows".into()) }

#[cfg(windows)]
#[test]
fn manager_shortcut_keeps_its_directory_and_arguments() {
    let temp = tempfile::tempdir().unwrap();
    let folder = temp.path().join("工作 目录");
    std::fs::create_dir(&folder).unwrap();
    let file = temp.path().join("管理器.lnk");
    let manager = folder.join(crate::paths::SETUP_EXE_NAME);
    std::fs::write(&manager, b"").unwrap();
    create_shortcut(&file, &manager, &folder).unwrap();
    with_com(|| unsafe {
        let link: IShellLinkW = CoCreateInstance(&ShellLink, None, CLSCTX_INPROC_SERVER)?;
        link.cast::<IPersistFile>()?.Load(&HSTRING::from(file.as_path()), STGM_READ)?;
        let mut text = [0; 1024];
        link.GetArguments(&mut text)?;
        assert_eq!(crate::registry::from_wide(&text), "--manage");
        link.GetWorkingDirectory(&mut text)?;
        assert_eq!(Path::new(&crate::registry::from_wide(&text)), folder);
        Ok(())
    }).unwrap();
}
