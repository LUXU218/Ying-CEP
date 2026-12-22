//! GLib cancellation token for synchronous Frida calls.

use std::ptr::NonNull;

use crate::{Error, ffi};

pub struct Cancellable {
    pointer: NonNull<ffi::GCancellable>,
}

// GCancellable is a GObject; cancel() is explicitly thread-safe in GLib.
unsafe impl Send for Cancellable {}
unsafe impl Sync for Cancellable {}

impl Cancellable {
    pub fn new() -> Result<Self, Error> {
        let pointer = unsafe { ffi::g_cancellable_new() };
        let pointer = NonNull::new(pointer).ok_or(Error::Null("g_cancellable_new"))?;
        Ok(Self { pointer })
    }

    pub fn cancel(&self) {
        unsafe { ffi::g_cancellable_cancel(self.pointer.as_ptr()) };
    }

    pub fn is_cancelled(&self) -> bool {
        unsafe { ffi::g_cancellable_is_cancelled(self.pointer.as_ptr()) != 0 }
    }

    pub(crate) fn as_ptr(&self) -> *mut ffi::GCancellable {
        self.pointer.as_ptr()
    }
}

impl Drop for Cancellable {
    fn drop(&mut self) {
        unsafe { ffi::g_object_unref(self.pointer.as_ptr().cast()) };
    }
}
