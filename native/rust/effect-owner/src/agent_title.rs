//! Title backend driven through the guard's one production Frida script.
//!
//! The standalone [`FridaTitleBackend`](crate::FridaTitleBackend) owns its own
//! host and therefore cannot coexist with the language/popup session. This
//! backend shares the production RPC handle and only sends title RPCs; every
//! hook and native SetName still runs inside the verified agent.

use std::{
    collections::BTreeSet,
    sync::{Arc, atomic::{AtomicBool, Ordering}},
    thread,
    time::{Duration, Instant},
};

use serde_json::{Value, json};

use crate::{
    Target,
    frida_title::{find_main_window, invalidate_window},
    title::{RestoreReport, TitleBackend, TitleMap, TitleRecord, TitleStats},
};

pub const TITLE_AGENT_EXTENSION: &str = include_str!("title_agent_extension.js");
const RPC_TIMEOUT: Duration = Duration::from_secs(5);
const REDRAW_INTERVAL: Duration = Duration::from_millis(120);
const PRESENTATION_POLL: Duration = Duration::from_millis(16);

pub trait TitleRpc: Send + Sync {
    fn call(&self, method: &str, args: &[Value], timeout: Duration) -> Result<Value, String>;
}

pub struct AgentTitleBackend {
    rpc: Arc<dyn TitleRpc>,
    profile: Value,
    target: Option<Target>,
    window: u64,
    repaint: Option<(Arc<AtomicBool>, thread::JoinHandle<()>)>,
}

impl AgentTitleBackend {
    pub fn new(rpc: Arc<dyn TitleRpc>, profile: Value) -> Self {
        Self {
            rpc,
            profile,
            target: None,
            window: 0,
            repaint: None,
        }
    }

    pub fn is_installed(&self) -> bool {
        self.target.is_some()
    }

    fn call(&self, method: &str, args: &[Value]) -> Result<Value, String> {
        let value = self.rpc.call(method, args, RPC_TIMEOUT)?;
        if value["ok"] != true {
            let error = value["error"].as_str().unwrap_or("invalid response");
            return Err(format!("{method}:{error}"));
        }
        Ok(value)
    }

    fn cancel_repaint(&mut self) {
        if let Some((cancel, worker)) = self.repaint.take() {
            cancel.store(true, Ordering::Release);
            worker.thread().unpark();
            if worker.join().is_err() { eprintln!("title redraw worker panicked"); }
        }
    }

    fn redraw_until_presented(&mut self, attempts: usize, baseline: Option<u64>) {
        self.cancel_repaint();
        if self.window == 0 {
            return;
        }
        // A collapsed effects panel may never request the title. Send the first
        // paint now. Only the optional presentation retries may outlive the RPC.
        let window = self.window;
        let first = invalidate_window(window);
        let rpc = Arc::clone(&self.rpc);
        let cancel = Arc::new(AtomicBool::new(false));
        let stop = Arc::clone(&cancel);
        let worker = thread::Builder::new().name("title-redraw".into()).spawn(move || {
            let mut sent = Some(first);
            redraw_and_observe(
                attempts, baseline, &stop,
                || sent.take().unwrap_or_else(|| invalidate_window(window)),
                |timeout| rpc.call("aelocTitlePresentation", &[], timeout)
                    .inspect_err(|error| eprintln!("title presentation: {error}"))
                    .ok().and_then(|value| value.as_u64()),
            );
        });
        match worker {
            Ok(worker) => self.repaint = Some((cancel, worker)),
            Err(error) => {
                eprintln!("title redraw worker unavailable: {error}");
                redraw_and_observe(attempts.saturating_sub(1), baseline, &cancel,
                    || invalidate_window(window), |_| None);
            }
        }
    }

    fn start_args(
        profile: &Value,
        map: &TitleMap,
        scope: Option<&BTreeSet<String>>,
        window: u64,
    ) -> Vec<Value> {
        let real = map.real_names.iter().map(|name| (name.clone(), Value::Bool(true))).collect();
        vec![
            profile.clone(),
            Value::Object(real),
            json!(map.translations),
            json!(map.title_names),
            json!(scope),
            json!(format!("0x{window:X}")),
        ]
    }

    fn drain_restore(&mut self) -> Result<RestoreReport, String> {
        let args = [json!(format!("0x{:X}", self.window))];
        let (report, presentation) = RestoreReport::drain(|| self.call("aelocTitleRestore", &args))?;
        if !report.pending {
            self.redraw_until_presented(2, presentation);
        }
        Ok(report)
    }
}

impl Drop for AgentTitleBackend {
    fn drop(&mut self) { self.cancel_repaint(); }
}

fn redraw_and_observe(
    attempts: usize,
    mut baseline: Option<u64>,
    cancelled: &AtomicBool,
    mut invalidate: impl FnMut() -> bool,
    mut observe: impl FnMut(Duration) -> Option<u64>,
) {
    // A modal or a layer without matching titles may produce no new getter result.
    // Keep each redraw attempt in that case.
    for _ in 0..attempts {
        if cancelled.load(Ordering::Acquire) { return; }
        let invalidated = invalidate();
        let deadline = Instant::now() + REDRAW_INTERVAL;
        loop {
            let remaining = deadline.saturating_duration_since(Instant::now());
            if remaining.is_zero() {
                break;
            }
            let Some(previous) = baseline.filter(|_| invalidated) else {
                thread::park_timeout(remaining);
                break;
            };
            // A final sub-poll-sized RPC can time out in the queue behind the
            // menu restore. Leave the paint interval intact and never submit
            // a presentation request without one full observation slot.
            if remaining < PRESENTATION_POLL {
                thread::park_timeout(remaining);
                break;
            }
            thread::park_timeout(PRESENTATION_POLL);
            if cancelled.load(Ordering::Acquire) { return; }
            let remaining = deadline.saturating_duration_since(Instant::now());
            if remaining < PRESENTATION_POLL {
                thread::park_timeout(remaining);
                break;
            }
            match observe(PRESENTATION_POLL) {
                Some(current) if current > previous => return,
                Some(_) => {}
                None => baseline = None,
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn redraw_completes_after_a_new_getter_result() {
        let mut attempts = 0;
        let mut read = [17, 18].into_iter();
        redraw_and_observe(
            3,
            Some(17),
            &AtomicBool::new(false),
            || {
                attempts += 1;
                true
            },
            |_| read.next(),
        );
        assert_eq!(attempts, 1);
        assert_eq!(read.next(), None);
    }

    #[test]
    fn redraw_retries_if_presentation_is_unavailable() {
        let mut attempts = 0;
        let mut observations = 0;
        redraw_and_observe(
            3,
            Some(17),
            &AtomicBool::new(false),
            || {
                attempts += 1;
                attempts > 1
            },
            |_| {
                observations += 1;
                None
            },
        );
        assert_eq!(attempts, 3);
        assert_eq!(observations, 1);
    }

    #[test]
    fn a_redraw_does_not_submit_a_short_poll_at_the_deadline() {
        let mut observed = 0;
        redraw_and_observe(1, Some(7), &AtomicBool::new(false), || true, |budget| {
            assert_eq!(budget, PRESENTATION_POLL);
            observed += 1;
            Some(7)
        });
        assert!(observed > 0);
    }

    #[test]
    fn cancelled_redraw_cannot_touch_previous_panel() {
        let stop = AtomicBool::new(false);
        let mut calls = 0;
        redraw_and_observe(3, Some(5), &stop, || {
            calls += 1;
            stop.store(true, Ordering::Release);
            true
        }, |_| panic!("no query after cancellation"));
        assert_eq!(calls, 1);
    }
}

impl TitleBackend for AgentTitleBackend {
    fn start(
        &mut self,
        target: &Target,
        map: &TitleMap,
        scope: Option<&BTreeSet<String>>,
    ) -> Result<(), String> {
        target.validate()?;
        self.cancel_repaint();
        if self.target.as_ref() != Some(target) {
            if self.is_installed() {
                self.call("aelocTitleStop", &[])?;
                self.target = None;
            }
            self.window = find_main_window(target.pid)?;
        }
        self.call("aelocTitleStart", &Self::start_args(&self.profile, map, scope, self.window))?;
        self.target = Some(target.clone());
        Ok(())
    }

    fn set_enabled(&mut self, enabled: bool) -> Result<(), String> {
        self.cancel_repaint();
        if !self.is_installed() {
            return if enabled {
                Err("title-agent-not-installed".into())
            } else {
                Ok(())
            };
        }
        let value = self.call("aelocTitleEnable", &[json!(enabled)])?;
        if enabled {
            self.redraw_until_presented(3, value["presentation"].as_u64());
        }
        Ok(())
    }

    fn restore(&mut self) -> Result<RestoreReport, String> {
        if !self.is_installed() {
            return Ok(RestoreReport::default());
        }
        self.drain_restore()
    }

    fn stats(&mut self) -> Result<TitleStats, String> {
        if !self.is_installed() {
            return Ok(TitleStats {
                running: false,
                paused: true,
                ..TitleStats::default()
            });
        }
        let value = self.call("aelocTitleStats", &[])?;
        Ok(TitleStats::parse(&value, value["installed"] == true, true))
    }

    fn close(&mut self) -> bool {
        self.cancel_repaint();
        if self.is_installed() && let Err(error) = self.call("aelocTitleStop", &[]) {
            eprintln!("title stop: {error}");
            return false;
        }
        self.target = None;
        true
    }

    fn restore_saved(&mut self, records: &[TitleRecord]) -> Result<Option<RestoreReport>, String> {
        if records.is_empty() {
            return Ok(Some(RestoreReport::default()));
        }
        if !self.is_installed() {
            return Err("title-agent-not-installed".into());
        }
        self.call(
            "aelocTitleRestoreSaved",
            &[json!(records), json!(format!("0x{:X}", self.window))],
        )?;
        self.drain_restore().map(Some)
    }

    fn export_records(&self) -> Result<Vec<TitleRecord>, String> {
        if !self.is_installed() {
            return Ok(Vec::new());
        }
        let mut result = self.call("aelocTitleExport", &[])?;
        let records = result["records"].take();
        serde_json::from_value(records).map_err(|error| format!("aelocTitleExport:{error}"))
    }
}
