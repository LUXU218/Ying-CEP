use std::{
    ffi::{CStr, CString, c_char, c_ulong, c_void},
    ptr::{self, NonNull},
    sync::mpsc::{Receiver, RecvTimeoutError},
    time::{Duration, Instant},
};

use crate::{Error, ffi};

pub(crate) unsafe fn string_from_ptr(pointer: *const c_char) -> String {
    if pointer.is_null() {
        String::new()
    } else {
        unsafe { CStr::from_ptr(pointer) }
            .to_string_lossy()
            .into_owned()
    }
}

pub(crate) fn cstring(context: &'static str, value: &str) -> Result<CString, Error> {
    CString::new(value).map_err(|_| Error::Nul(context))
}

pub(crate) unsafe fn take_gerror(context: &'static str, error: *mut ffi::GError) -> Option<Error> {
    if error.is_null() {
        return None;
    }
    let (domain, code, message) = unsafe {
        let value = &*error;
        (value.domain, value.code, string_from_ptr(value.message))
    };
    unsafe { ffi::g_error_free(error) };
    Some(Error::Frida {
        context,
        message: if message.is_empty() {
            "unknown Frida error".to_owned()
        } else {
            message
        },
        domain,
        code,
    })
}

pub(crate) fn check_ptr<T>(
    context: &'static str,
    pointer: *mut T,
    error: *mut ffi::GError,
) -> Result<NonNull<T>, Error> {
    NonNull::new(pointer)
        .ok_or_else(|| unsafe { take_gerror(context, error) }.unwrap_or(Error::Null(context)))
}

/// Own the GObject and its signal connection for exactly the same lifetime.
pub(crate) struct Signal<T> {
    object: NonNull<T>,
    id: c_ulong,
}

impl<T> Signal<T> {
    /// The callback must accept a pointer to S as its final argument.
    pub(crate) unsafe fn connect<S: Send + Sync + 'static>(
        object: NonNull<T>, name: &CStr, callback: *mut c_void, sink: S,
    ) -> Result<Self, Error> {
        unsafe extern "C" fn destroy<S>(data: *mut c_void, _closure: *mut c_void) {
            drop(unsafe { Box::from_raw(data.cast::<S>()) });
        }
        let data = Box::into_raw(Box::new(sink));
        let id = unsafe {
            ffi::g_signal_connect_data(object.as_ptr().cast(), name.as_ptr(), callback,
                data.cast(), Some(destroy::<S>), 0)
        };
        if id == 0 {
            // GLib releases the closure and its destroy notifier on failed connection.
            unsafe { ffi::g_object_unref(object.as_ptr().cast()) };
            return Err(Error::State("failed to connect Frida signal"));
        }
        Ok(Self { object, id })
    }

    pub(crate) fn as_ptr(&self) -> *mut T {
        self.object.as_ptr()
    }
}

impl<T> Drop for Signal<T> {
    fn drop(&mut self) {
        unsafe {
            ffi::g_signal_handler_disconnect(self.as_ptr().cast(), self.id);
            ffi::g_object_unref(self.as_ptr().cast());
        }
    }
}

pub(crate) fn wait<T>(rx: &Receiver<T>, timeout: Duration, what: &'static str) -> Result<T, Error> {
    let deadline = Instant::now() + timeout;
    loop {
        pump_once();
        let remaining = deadline.saturating_duration_since(Instant::now());
        match rx.recv_timeout(remaining.min(Duration::from_millis(1))) {
            Ok(value) => return Ok(value),
            Err(RecvTimeoutError::Disconnected) => return Err(Error::State("Frida channel disconnected")),
            Err(RecvTimeoutError::Timeout) if Instant::now() >= deadline => return Err(Error::Timeout(what)),
            Err(RecvTimeoutError::Timeout) => {}
        }
    }
}

pub(crate) unsafe fn copy_bytes_borrowed(bytes: *mut ffi::GBytes) -> Option<Vec<u8>> {
    if bytes.is_null() {
        return None;
    }
    let mut size = 0usize;
    let data = unsafe { ffi::g_bytes_get_data(bytes, &mut size) };
    if data.is_null() || size == 0 {
        return Some(Vec::new());
    }
    Some(unsafe { std::slice::from_raw_parts(data as *const u8, size) }.to_vec())
}

pub(crate) fn pump_once() -> bool {
    unsafe { ffi::g_main_context_iteration(ptr::null_mut(), 0) != 0 }
}
