//! Frida-backed effect-title hook.
//!
//! This is an independently attachable title session (the Python runtime also
//! owns the title hook separately from the parameter paint hook). It only
//! installs the verified `CTopicPane` getter hook and exposes pause/restore
//! RPCs; it never writes parameter definitions.

use std::{collections::BTreeSet, thread, time::Duration};

use aelocalizer_frida_host::{Host, HostConfig};
use serde_json::{Value, json};
use windows_sys::{
    Win32::{
        Foundation::{HWND, LPARAM},
        Graphics::Gdi::{InvalidateRect, RedrawWindow},
        UI::{
            Input::KeyboardAndMouse::IsWindowEnabled,
            WindowsAndMessaging::{EnumWindows, GetClassNameW, GetWindowThreadProcessId},
        },
    },
    core::BOOL,
};

use crate::{
    Target,
    title::{RestoreReport, TitleBackend, TitleMap, TitleStats},
};

const AGENT: &str = include_str!("title_agent.js");
const RPC_TIMEOUT: Duration = Duration::from_secs(5);

pub struct FridaTitleBackend {
    profile: Value,
    host: Option<Host>,
    pending: bool,
    window: u64,
}

impl FridaTitleBackend {
    pub fn new(profile: Value) -> Self {
        Self {
            profile,
            host: None,
            pending: false,
            window: 0,
        }
    }

    pub fn is_attached(&self) -> bool {
        self.host.is_some()
    }

    fn rpc(&self, method: &str, args: &[Value]) -> Result<Value, String> {
        let host = self.host.as_ref().ok_or("title-agent-not-loaded")?;
        host.rpc(method, args, RPC_TIMEOUT)
            .map_err(|error| error.to_string())
    }

    /// Mark the AE main window dirty so the title getter runs on the next
    /// paint. This is asynchronous and never pumps WM_PAINT from this thread.
    pub fn request_redraw(&self, attempts: usize) -> usize {
        redraw_window(self.window, attempts)
    }

    fn release(&mut self) -> bool {
        let Some(host) = self.host.take() else {
            return true;
        };
        self.window = 0;
        match host.shutdown() {
            Ok(()) => true,
            Err(error) => {
                eprintln!("release title session: {error}");
                false
            }
        }
    }
}

impl TitleBackend for FridaTitleBackend {
    fn start(
        &mut self,
        target: &Target,
        map: &TitleMap,
        scope: Option<&BTreeSet<String>>,
    ) -> Result<(), String> {
        target.validate()?;
        let window = find_main_window(target.pid)?;
        let source = render_title_agent(&self.profile, map, scope, window)?;
        // The standalone script embeds its map. A changed map requires a fresh script.
        if !self.close() {
            return Err("title-agent:release-failed".into());
        }
        let host = Host::spawn(HostConfig::default()).map_err(|e| e.to_string())?;
        host.wait_ready(Duration::from_secs(15)).map_err(|e| format!("title-agent-ready:{e}"))?;
        host.attach(target.pid).map_err(|e| format!("title-agent-attach:{e}"))?;
        host.load_script(source, "aeloc-effect-title").map_err(|e| format!("title-agent-load:{e}"))?;
        let ready = host.rpc("ready", &[], RPC_TIMEOUT).map_err(|e| format!("title-agent-ready-rpc:{e}"))?;
        if ready != true {
            return Err("title-agent:layout-not-ready".into());
        }
        self.host = Some(host);
        self.window = window;
        Ok(())
    }

    fn set_enabled(&mut self, enabled: bool) -> Result<(), String> {
        self.pending |= enabled;
        let value = self.rpc("setpaused", &[json!(!enabled)])?;
        match value {
            Value::Number(_) | Value::Array(_) => Ok(()),
            _ => Err("title-agent:pause-rejected".into()),
        }
    }

    fn restore(&mut self) -> Result<RestoreReport, String> {
        let args = [json!(format!("0x{:X}", self.window))];
        let (report, _) = RestoreReport::drain(|| self.rpc("restoreTitles", &args))?;
        self.pending = report.pending;
        Ok(report)
    }

    fn stats(&mut self) -> Result<TitleStats, String> {
        let value = self.rpc("stats", &[])?;
        if !value.is_object() {
            return Err("title-agent:stats-response".into());
        }
        Ok(TitleStats::parse(&value, true, false))
    }

    fn close(&mut self) -> bool {
        if self.pending && self.host.is_some() {
            match self.restore() {
                Ok(report) if report.pending => return false,
                Err(error) => {
                    eprintln!("restore title captions: {error}");
                    return false;
                }
                Ok(_) => {}
            }
        }
        self.release()
    }
}

impl Drop for FridaTitleBackend {
    fn drop(&mut self) {
        if !self.close() {
            eprintln!("title session closed with unconfirmed restoration");
        }
    }
}

pub fn render_title_agent(
    profile: &Value,
    map: &TitleMap,
    scope: Option<&BTreeSet<String>>,
    window: u64,
) -> Result<String, String> {
    #[derive(serde::Serialize)]
    struct Config<'a> {
        map: &'a TitleMap,
        scope: Option<&'a BTreeSet<String>>,
        owner: &'a Value,
        window: String,
    }
    // Parse data as JSON so names such as "__proto__" remain ordinary dictionary keys.
    let data = Config { map, scope, owner: profile, window: format!("0x{window:X}") };
    let config = serde_json::to_string(&data).map_err(|e| format!("title-config:{e}"))?;
    Ok(format!("var config = JSON.parse({});\n{AGENT}", Value::String(config)))
}

pub(crate) fn invalidate_window(window: u64) -> bool {
    if window == 0 {
        return false;
    }
    let hwnd = window as HWND;
    let flags = 0x1 | 0x4 | 0x80 | 0x400;
    let redraw = unsafe { RedrawWindow(hwnd, std::ptr::null(), std::ptr::null_mut(), flags) };
    let invalid = unsafe { InvalidateRect(hwnd, std::ptr::null(), 0) };
    redraw != 0 || invalid != 0
}

pub fn request_main_window_redraw(pid: u32) -> bool {
    find_main_window(pid).is_ok_and(invalidate_window)
}

pub(crate) fn redraw_window(window: u64, attempts: usize) -> usize {
    if window == 0 {
        return 0;
    }
    let mut marked = 0;
    for _ in 0..attempts {
        if invalidate_window(window) {
            marked += 1;
        }
        thread::sleep(Duration::from_millis(120));
    }
    marked
}

struct WindowSearch {
    pid: u32,
    count: usize,
    window: u64,
}

pub fn main_editor_window(pid: u32) -> Result<u64, String> {
    let mut search = WindowSearch {
        pid,
        count: 0,
        window: 0,
    };
    let ok = unsafe {
        EnumWindows(
            Some(enum_window),
            &mut search as *mut WindowSearch as LPARAM,
        )
    };
    if ok == 0 {
        return Err("effect-title:enum-windows-failed".into());
    }
    if search.count != 1 {
        return Err(format!(
            "effect-title:main-window-count:{}",
            search.count
        ));
    }
    Ok(search.window)
}

pub(crate) fn find_main_window(pid: u32) -> Result<u64, String> {
    let hwnd = main_editor_window(pid)?;
    if unsafe { IsWindowEnabled(hwnd as HWND) } == 0 {
        return Err("effect-title:main-window-disabled".into());
    }
    Ok(hwnd)
}

unsafe extern "system" fn enum_window(hwnd: HWND, lparam: LPARAM) -> BOOL {
    unsafe {
        let search = &mut *(lparam as *mut WindowSearch);
        let mut owner = 0u32;
        GetWindowThreadProcessId(hwnd, &mut owner);
        if owner != search.pid {
            return 1;
        }
        let mut class = [0u16; 256];
        let len = GetClassNameW(hwnd, class.as_mut_ptr(), class.len() as i32);
        if len <= 0 {
            return 1;
        }
        let prefix = b"AE_CApplication_";
        if len as usize >= prefix.len() && class[..prefix.len()].iter().copied().eq(prefix.iter().map(|&c| u16::from(c))) {
            search.window = hwnd as usize as u64;
            search.count += 1;
        }
        1
    }
}
