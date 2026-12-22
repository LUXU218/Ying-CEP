//! Shared cancellation slot for the one synchronous Frida call currently in
//! flight on the actor thread.

use std::sync::{Arc, Mutex};

use aelocalizer_frida::{Cancellable, Error};

pub(crate) struct CancelSlot {
    current: Mutex<Option<Arc<Cancellable>>>,
}

impl CancelSlot {
    pub(crate) fn new() -> Arc<Self> {
        Arc::new(Self {
            current: Mutex::new(None),
        })
    }

    pub(crate) fn set(&self, token: Option<Arc<Cancellable>>) {
        if let Ok(mut current) = self.current.lock() {
            *current = token;
        }
    }

    pub(crate) fn clear(&self) {
        self.set(None);
    }

    /// Called by the caller after a command timeout. Cancels whichever
    /// cancellable Frida operation is currently registered. RPC calls are not
    /// cancellable at the Frida Core API level and remain bounded by their own
    /// reply timeout.
    pub(crate) fn cancel(&self) {
        if let Ok(current) = self.current.lock()
            && let Some(token) = current.as_ref()
        {
            token.cancel();
        }
    }
}

pub(crate) fn with_cancel<T>(
    slot: &CancelSlot,
    call: impl FnOnce(Option<&Cancellable>) -> Result<T, Error>,
) -> Result<T, Error> {
    let token = Arc::new(Cancellable::new()?);
    slot.set(Some(Arc::clone(&token)));
    let result = call(Some(&token));
    slot.clear();
    result
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_the_current_token_is_cancelled_and_slot_can_be_cleared() {
        // GLib objects require Frida's process initialization.
        let _runtime = aelocalizer_frida::Runtime::new().expect("initialize Frida");
        let slot = CancelSlot::new();
        let first = Arc::new(Cancellable::new().unwrap());
        slot.set(Some(Arc::clone(&first)));
        slot.cancel();
        slot.clear();
        assert!(first.is_cancelled());
        let second = Arc::new(Cancellable::new().unwrap());
        slot.set(Some(Arc::clone(&second)));
        slot.cancel();
        slot.clear();
        assert!(second.is_cancelled());
        assert!(slot.current.lock().unwrap().is_none());
    }
}
