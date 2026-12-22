use std::{
    ffi::c_void,
    marker::PhantomData,
    ptr::{self, NonNull},
    sync::mpsc::{self, Receiver, Sender},
};

use crate::{Error, ffi, script::Script, util};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct DetachEvent {
    pub reason: i32,
    pub crashed: bool,
}

unsafe extern "C" fn on_detached(
    _session: *mut ffi::FridaSession,
    reason: std::ffi::c_int,
    crash: *mut ffi::FridaCrash,
    user_data: *mut c_void,
) {
    let sender = unsafe { &*user_data.cast::<Sender<DetachEvent>>() };
    let _ = sender.send(DetachEvent {
        reason,
        crashed: !crash.is_null(),
    });
}

pub struct Session<'a> {
    signal: util::Signal<ffi::FridaSession>,
    detach_events: Receiver<DetachEvent>,
    detach_aborted: bool,
    _device: PhantomData<&'a ()>,
}

impl<'a> Session<'a> {
    pub(crate) unsafe fn from_raw(pointer: NonNull<ffi::FridaSession>) -> Result<Self, Error> {
        let (sender, detach_events) = mpsc::channel();
        let signal = unsafe {
            util::Signal::connect(pointer, c"detached", on_detached as *mut c_void, sender)?
        };
        Ok(Self { signal, detach_events, detach_aborted: false, _device: PhantomData })
    }

    pub fn pid(&self) -> u32 {
        unsafe { ffi::frida_session_get_pid(self.signal.as_ptr()) }
    }

    pub fn is_detached(&self) -> bool {
        unsafe { ffi::frida_session_is_detached(self.signal.as_ptr()) != 0 }
    }

    pub fn detach_events(&self) -> &Receiver<DetachEvent> {
        &self.detach_events
    }

    pub fn create_script<'s>(&'s self, source: &str, name: &str) -> Result<Script<'s>, Error> {
        self.create_script_with_cancel(source, name, None)
    }

    pub fn create_script_with_cancel<'s>(
        &'s self,
        source: &str,
        name: &str,
        cancel: Option<&crate::Cancellable>,
    ) -> Result<Script<'s>, Error> {
        let source = util::cstring("script source", source)?;
        let name = util::cstring("script name", name)?;

        let options = unsafe { ffi::frida_script_options_new() };
        if options.is_null() {
            return Err(Error::Null("frida_script_options_new"));
        }
        unsafe { ffi::frida_script_options_set_name(options, name.as_ptr()) };

        let mut error = ptr::null_mut();
        let cancellable = cancel.map_or(ptr::null_mut(), crate::Cancellable::as_ptr);
        let script = unsafe {
            ffi::frida_session_create_script_sync(
                self.signal.as_ptr(),
                source.as_ptr(),
                options,
                cancellable,
                &mut error,
            )
        };
        unsafe { ffi::g_object_unref(options.cast()) };
        let script = util::check_ptr("frida_session_create_script_sync", script, error)?;
        unsafe { Script::from_raw(script) }
    }

    pub fn detach(self) -> Result<(), Error> {
        self.detach_with_cancel(None)
    }

    pub fn detach_with_cancel(mut self, cancel: Option<&crate::Cancellable>) -> Result<(), Error> {
        let result = self.detach_inner(cancel);
        if result.is_err() && cancel.is_some() {
            // 带取消令牌的同步释放已中止或失败时，不在 Drop 中再次发起无法取消的阻塞调用。
            self.detach_aborted = true;
        }
        result
    }

    fn detach_inner(&self, cancel: Option<&crate::Cancellable>) -> Result<(), Error> {
        if self.is_detached() {
            return Ok(());
        }
        let mut error = ptr::null_mut();
        let token = cancel.map_or(ptr::null_mut(), crate::Cancellable::as_ptr);
        unsafe { ffi::frida_session_detach_sync(self.signal.as_ptr(), token, &mut error) };
        unsafe { util::take_gerror("frida_session_detach_sync", error) }.map_or(Ok(()), Err)
    }
}

impl Drop for Session<'_> {
    fn drop(&mut self) {
        if !self.detach_aborted && let Err(error) = self.detach_inner(None) {
            eprintln!("release Frida session: {error}");
        }
    }
}
