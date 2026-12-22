use std::{
    collections::HashMap,
    sync::{
        Mutex,
        atomic::{AtomicU64, Ordering},
        mpsc::{self, Sender},
    },
    time::Duration,
};

use serde_json::Value;

use crate::{Error, script::Script, util};

const RPC_TIMEOUT: Duration = Duration::from_secs(30);

pub(crate) type RpcResponse = Result<Value, String>;

pub(crate) struct RpcPending {
    next_id: AtomicU64,
    pending: Mutex<HashMap<u64, Sender<RpcResponse>>>,
}

impl Default for RpcPending {
    fn default() -> Self {
        Self {
            next_id: AtomicU64::new(1),
            pending: Mutex::new(HashMap::new()),
        }
    }
}

impl RpcPending {
    fn next_id(&self) -> u64 {
        self.next_id.fetch_add(1, Ordering::Relaxed)
    }

    fn insert(&self, id: u64, sender: Sender<RpcResponse>) {
        if let Ok(mut pending) = self.pending.lock() {
            pending.insert(id, sender);
        }
    }

    fn remove(&self, id: u64) {
        if let Ok(mut pending) = self.pending.lock() {
            pending.remove(&id);
        }
    }

    /// Consumes Frida's RPC wire messages and returns true when the message was
    /// handled internally. Other messages stay available to the caller.
    pub(crate) fn handle_message(&self, raw: &str) -> bool {
        let Ok(mut value) = serde_json::from_str::<Value>(raw) else { return false };
        if value["type"] != "send" {
            return false;
        }
        let Some(payload) = value.get_mut("payload").and_then(Value::as_array_mut) else {
            return false;
        };
        if !payload.first().is_some_and(|tag| tag == "frida:rpc") {
            return false;
        }
        let Some(id) = payload.get(1).and_then(Value::as_u64) else { return true };
        let response = match payload.get(2).and_then(Value::as_str) {
            Some("ok") => Ok(payload.get_mut(3).map(Value::take).unwrap_or(Value::Null)),
            Some("error") => {
                let text = payload.drain(3..).map(|value| match value {
                    Value::String(text) => text,
                    other => other.to_string(),
                }).collect::<Vec<_>>().join(" | ");
                Err(if text.is_empty() { "RPC error".into() } else { text })
            }
            _ => return true,
        };
        if let Ok(mut pending) = self.pending.lock()
            && let Some(sender) = pending.remove(&id)
        {
            // The caller can time out between dispatch and delivery.
            let _ = sender.send(response);
        }
        true
    }
}

pub struct RpcClient<'a> {
    script: &'a Script<'a>,
    pending: &'a RpcPending,
}

impl<'a> RpcClient<'a> {
    pub(crate) fn new(script: &'a Script<'a>) -> Self {
        Self {
            script,
            pending: script.rpc_pending(),
        }
    }

    pub fn call(&self, method: &str, args: &[Value]) -> Result<Value, Error> {
        self.call_with_timeout(method, args, RPC_TIMEOUT)
    }

    /// Same wire protocol as `call`, with a caller-owned deadline. This is used
    /// by the native host so a hung JS method can release the actor loop.
    pub fn call_with_timeout(
        &self,
        method: &str,
        args: &[Value],
        timeout: Duration,
    ) -> Result<Value, Error> {
        let id = self.pending.next_id();
        let request = serde_json::to_string(&("frida:rpc", id, "call", method, args))?;
        let (sender, receiver) = mpsc::channel();
        self.pending.insert(id, sender);
        let result = self.script.post(&request)
            .and_then(|_| util::wait(&receiver, timeout, "Frida RPC call"));
        if result.is_err() {
            self.pending.remove(id);
        }
        result?.map_err(Error::Rpc)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn dispatches_ok_response() {
        let pending = RpcPending::default();
        let (sender, receiver) = mpsc::channel();
        pending.insert(7, sender);
        assert!(
            pending.handle_message(
                &json!({
                    "type": "send",
                    "payload": ["frida:rpc", 7, "ok", {"value": "收到"}]
                })
                .to_string()
            )
        );
        match receiver.try_recv().expect("response") {
            RpcResponse::Ok(value) => assert_eq!(value, json!({"value": "收到"})),
            RpcResponse::Err(message) => panic!("unexpected error: {message}"),
        }
    }

    #[test]
    fn dispatches_error_response() {
        let pending = RpcPending::default();
        let (sender, receiver) = mpsc::channel();
        pending.insert(8, sender);
        assert!(
            pending.handle_message(
                &json!({
                    "type": "send",
                    "payload": ["frida:rpc", 8, "error", "boom", "stack"]
                })
                .to_string()
            )
        );
        match receiver.try_recv().expect("response") {
            RpcResponse::Ok(value) => panic!("unexpected value: {value}"),
            RpcResponse::Err(message) => assert!(message.contains("boom")),
        }
    }

    #[test]
    fn ignores_unrelated_messages() {
        let pending = RpcPending::default();
        assert!(
            !pending
                .handle_message(&json!({"type": "send", "payload": {"k": "ready"}}).to_string())
        );
        assert!(pending.handle_message(
            &json!({"type": "send", "payload": ["frida:rpc", 99, "ok", true]}).to_string()
        ));
    }
}
