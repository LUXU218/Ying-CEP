#![cfg(all(windows, target_env = "msvc"))]

use std::{
    process::{Child, Command, Stdio},
    thread::sleep,
    time::Duration,
};

use aelocalizer_frida::{
    Cancellable, Device, DeviceManager, Error, FRIDA_VERSION, Runtime, Session,
};
use serde_json::json;

const FIXTURE: &str = r#"
rpc.exports = {
  ready: function () { return true; },
  echo: function (value) { return { value: value, kind: 'echo' }; },
  mode: function (on, wire) { return [on, wire]; },
  fail: function () { throw new Error('boom'); }
};
send({ k: 'ready', fixture: 'p21' });
"#;

struct ChildGuard(Child);

impl Drop for ChildGuard {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

fn spawn_target() -> ChildGuard {
    let child = Command::new("ping")
        .args(["-n", "60", "127.0.0.1"])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .expect("start disposable target process");
    ChildGuard(child)
}

fn attach_with_retry<'a>(device: &'a Device<'a>, pid: u32) -> Result<Session<'a>, Error> {
    let mut last_error = None;
    for _ in 0..50 {
        match device.attach(pid) {
            Ok(session) => return Ok(session),
            Err(error) => {
                last_error = Some(error);
                sleep(Duration::from_millis(100));
            }
        }
    }
    Err(last_error.unwrap_or(Error::Null("attach retry")))
}

#[test]
fn frida_surface_is_compatible() {
    let runtime = Runtime::new().expect("initialize Frida");
    assert_eq!(
        runtime.version().expect("read Frida version"),
        FRIDA_VERSION
    );
    let cancel = Cancellable::new().expect("create cancellation token");
    cancel.cancel();
    drop(cancel);

    let manager = DeviceManager::new(&runtime).expect("create device manager");
    let devices = manager.enumerate().expect("enumerate devices");
    assert!(!devices.is_empty(), "expected at least one Frida device");
    let local = manager.local_device().expect("find local device");

    let mut target = spawn_target();
    sleep(Duration::from_millis(300));
    assert!(
        target.0.try_wait().expect("query target").is_none(),
        "disposable target exited before attach"
    );
    let pid = target.0.id();

    let session = attach_with_retry(&local, pid).expect("attach to disposable target");
    assert_eq!(session.pid(), pid);
    assert!(!session.is_detached());

    let mut script = session
        .create_script(FIXTURE, "aeloc-p21-fixture")
        .expect("create script");
    script.load().expect("load script");

    let message = script
        .wait_for_message(Duration::from_secs(10))
        .expect("script ready message");
    assert!(
        message.json.contains("ready"),
        "unexpected script message: {}",
        message.json
    );

    let rpc = script.rpc_client().expect("create RPC client");
    let ready = rpc.call("ready", &[]).expect("call ready");
    assert_eq!(ready, json!(true));
    assert_eq!(
        rpc.call("echo", &[json!("你好")]).expect("call echo"),
        json!({"value": "你好", "kind": "echo"})
    );
    assert_eq!(
        rpc.call("mode", &[json!(true), json!(7)])
            .expect("call mode"),
        json!([true, 7])
    );
    let failure = rpc
        .call("fail", &[])
        .expect_err("JS exception must surface");
    assert!(
        failure.to_string().contains("boom"),
        "unexpected RPC failure: {failure}"
    );
    drop(rpc);

    script.unload().expect("unload script");
    drop(script);
    session.detach().expect("detach session");

    let invalid = local.attach(u32::MAX);
    assert!(invalid.is_err(), "invalid PID must return an error");
    drop(invalid);

    for cycle in 0..2 {
        let session = attach_with_retry(&local, pid).expect("reattach");
        let mut script = session
            .create_script(FIXTURE, "aeloc-p21-cycle")
            .expect("create cycle script");
        script.load().expect("load cycle script");
        let message = script
            .wait_for_message(Duration::from_secs(10))
            .expect("cycle ready message");
        assert!(message.json.contains("ready"), "cycle {cycle}");
        let rpc = script.rpc_client().expect("cycle RPC client");
        assert_eq!(
            rpc.call("ready", &[]).expect("cycle ready call"),
            json!(true)
        );
        drop(rpc);
        script.unload().expect("unload cycle script");
        drop(script);
        session.detach().expect("detach cycle session");
        sleep(Duration::from_millis(100));
    }

    assert!(
        target
            .0
            .try_wait()
            .expect("query target after cycles")
            .is_none(),
        "target should still be alive while cycles run"
    );
}
