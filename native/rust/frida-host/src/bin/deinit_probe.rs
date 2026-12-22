use std::{
    error::Error,
    process::{Child, Command, Stdio},
    thread::sleep,
    time::Duration,
};

use aelocalizer_frida_host::{Host, HostConfig, HostEvent};
use serde_json::json;

const FIXTURE: &str = r#"
rpc.exports = {
  ready: function () { return true; }
};
send({ k: 'ready', fixture: 'p22-deinit-probe' });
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
        .args(["-n", "5", "127.0.0.1"])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .expect("start disposable target");
    ChildGuard(child)
}

fn main() {
    if let Err(error) = run() {
        eprintln!("deinit-probe:error: {error}");
        std::process::exit(1);
    }
}

fn run() -> Result<(), Box<dyn Error>> {
    println!("deinit-probe:start");
    let target = spawn_target();
    sleep(Duration::from_millis(300));

    let host = Host::spawn(HostConfig::default())?;
    let ready = host.wait_ready(Duration::from_secs(10))?;
    println!("deinit-probe:frida:{}", ready.frida_version);

    host.attach(target.0.id())?;
    host.load_script(FIXTURE, "p22-deinit-probe")?;
    host.wait_for_event(
        Duration::from_secs(10),
        |event| matches!(event, HostEvent::Message(message) if message.json.contains("ready")),
    )?;
    let value = host.rpc("ready", &[], Duration::from_secs(10))?;
    if value != json!(true) {
        return Err(format!("unexpected ready value: {value}").into());
    }

    println!("deinit-probe:before-terminate");
    host.terminate()?;
    println!("deinit-probe:done");
    Ok(())
}
