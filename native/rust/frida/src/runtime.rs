use std::sync::{Mutex, MutexGuard, TryLockError};

use crate::{Error, FRIDA_VERSION, ffi, util};

static RUNTIME_LOCK: Mutex<()> = Mutex::new(());

/// Owns the process-wide Frida runtime. Only one may be active at a time.
pub struct Runtime {
    _guard: MutexGuard<'static, ()>,
}

impl Runtime {
    pub fn new() -> Result<Self, Error> {
        let guard = match RUNTIME_LOCK.try_lock() {
            Ok(guard) => guard,
            Err(TryLockError::WouldBlock) => return Err(Error::RuntimeBusy),
            Err(TryLockError::Poisoned(_)) => {
                return Err(Error::State("Frida runtime lock was poisoned"));
            }
        };
        unsafe { ffi::frida_init() };
        let pointer = unsafe { ffi::frida_version_string() };
        let actual = unsafe { util::string_from_ptr(pointer) };
        if actual != FRIDA_VERSION {
            unsafe { ffi::frida_deinit() };
            return Err(Error::VersionMismatch {
                expected: FRIDA_VERSION.to_owned(),
                actual: if actual.is_empty() {
                    "unknown".to_owned()
                } else {
                    actual
                },
            });
        }
        Ok(Self { _guard: guard })
    }

    pub fn version(&self) -> Result<String, Error> {
        Ok(FRIDA_VERSION.to_owned())
    }
}

impl Drop for Runtime {
    fn drop(&mut self) {
        unsafe { ffi::frida_deinit() };
    }
}
