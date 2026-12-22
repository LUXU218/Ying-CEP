use std::{
    ffi::c_void,
    marker::PhantomData,
    ptr::{self, NonNull},
    sync::{
        Arc,
        mpsc::{self, Receiver, Sender, TryRecvError},
    },
    time::Duration,
};

use crate::{
    Error, ffi,
    rpc::{RpcClient, RpcPending},
    util,
};

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ScriptMessage {
    pub json: String,
    pub data: Option<Vec<u8>>,
}

struct MessageSink {
    sender: Sender<ScriptMessage>,
    rpc: Arc<RpcPending>,
}

unsafe extern "C" fn on_message(
    _script: *mut ffi::FridaScript,
    json: *const std::ffi::c_char,
    data: *mut ffi::GBytes,
    user_data: *mut c_void,
) {
    let sink = unsafe { &*(user_data as *const MessageSink) };
    let json = unsafe { util::string_from_ptr(json) };
    if sink.rpc.handle_message(&json) {
        return;
    }
    let message = ScriptMessage {
        json,
        data: unsafe { util::copy_bytes_borrowed(data) },
    };
    let _ = sink.sender.send(message);
}

pub struct Script<'a> {
    signal: util::Signal<ffi::FridaScript>,
    loaded: bool,
    unload_aborted: bool,
    messages: Receiver<ScriptMessage>,
    rpc: Arc<RpcPending>,
    _session: PhantomData<&'a ()>,
}

impl<'a> Script<'a> {
    pub(crate) unsafe fn from_raw(pointer: NonNull<ffi::FridaScript>) -> Result<Self, Error> {
        let (sender, messages) = mpsc::channel();
        let rpc = Arc::new(RpcPending::default());
        let sink = MessageSink { sender, rpc: rpc.clone() };
        let signal = unsafe {
            util::Signal::connect(pointer, c"message", on_message as *mut c_void, sink)?
        };
        Ok(Self { signal, loaded: false, unload_aborted: false, messages, rpc, _session: PhantomData })
    }

    pub fn is_loaded(&self) -> bool {
        self.loaded
    }

    pub fn is_destroyed(&self) -> bool {
        unsafe { ffi::frida_script_is_destroyed(self.signal.as_ptr()) != 0 }
    }

    pub fn load(&mut self) -> Result<(), Error> {
        self.load_with_cancel(None)
    }

    pub fn load_with_cancel(&mut self, cancel: Option<&crate::Cancellable>) -> Result<(), Error> {
        if self.loaded {
            return Err(Error::State("script is already loaded"));
        }
        let mut error = ptr::null_mut();
        let cancellable = cancel.map_or(ptr::null_mut(), crate::Cancellable::as_ptr);
        unsafe { ffi::frida_script_load_sync(self.signal.as_ptr(), cancellable, &mut error) };
        if let Some(error) = unsafe { util::take_gerror("frida_script_load_sync", error) } {
            return Err(error);
        }
        self.loaded = true;
        Ok(())
    }

    pub fn unload(&mut self) -> Result<(), Error> {
        self.unload_with_cancel(None)
    }

    pub fn unload_with_cancel(&mut self, cancel: Option<&crate::Cancellable>) -> Result<(), Error> {
        if !self.loaded {
            return Ok(());
        }
        let mut error = ptr::null_mut();
        let cancellable = cancel.map_or(ptr::null_mut(), crate::Cancellable::as_ptr);
        unsafe { ffi::frida_script_unload_sync(self.signal.as_ptr(), cancellable, &mut error) };
        if let Some(error) = unsafe { util::take_gerror("frida_script_unload_sync", error) } {
            if cancel.is_some() {
                // 显式取消或超时后不在 Drop 中二次发起无取消令牌的同步卸载。
                self.unload_aborted = true;
            }
            return Err(error);
        }
        self.loaded = false;
        self.unload_aborted = false;
        Ok(())
    }

    pub fn wait_for_message(&self, timeout: Duration) -> Result<ScriptMessage, Error> {
        util::wait(&self.messages, timeout, "script message")
    }

    pub fn try_next_message(&self) -> Result<Option<ScriptMessage>, Error> {
        match self.messages.try_recv() {
            Ok(message) => Ok(Some(message)),
            Err(TryRecvError::Empty) => Ok(None),
            Err(TryRecvError::Disconnected) => {
                Err(Error::State("script message channel disconnected"))
            }
        }
    }

    pub fn post(&self, json: &str) -> Result<(), Error> {
        if !self.loaded {
            return Err(Error::State("script is not loaded"));
        }
        if self.is_destroyed() {
            return Err(Error::State("script is destroyed"));
        }
        let json = util::cstring("script post JSON", json)?;
        unsafe { ffi::frida_script_post(self.signal.as_ptr(), json.as_ptr(), ptr::null_mut()) };
        Ok(())
    }

    pub(crate) fn rpc_pending(&self) -> &RpcPending {
        &self.rpc
    }

    pub fn rpc_client(&self) -> Result<RpcClient<'_>, Error> {
        if !self.loaded {
            return Err(Error::State("script is not loaded"));
        }
        Ok(RpcClient::new(self))
    }
}

impl Drop for Script<'_> {
    fn drop(&mut self) {
        if self.loaded && !self.unload_aborted && !self.is_destroyed() && let Err(error) = self.unload() {
            eprintln!("release Frida script: {error}");
        }
    }
}
