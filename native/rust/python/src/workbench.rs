use std::fs::{self, File, OpenOptions};
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use aelocalizer_guard_core::session::{HostTuple, LanguageCommand, background_ready};
use pyo3::exceptions::{PyRuntimeError, PyValueError};
use pyo3::prelude::*;
use pyo3::types::PyBytes;
use serde_json::Value;

type RequestedChannels = (HostTuple, String, u64, Option<bool>);

fn command_phase(request: RequestedChannels, status: &Value) -> &'static str {
    let (host, mode, generation, title) = request;
    LanguageCommand {
        host,
        mode,
        generation,
    }
    .receipt_phase(status, title)
}

#[pyfunction]
fn workbench_receipt(request: RequestedChannels, receipt: &[u8]) -> &'static str {
    serde_json::from_slice(receipt)
        .map(|status| command_phase(request, &status))
        .unwrap_or("waiting-receipt")
}

#[pyfunction]
fn workbench_background_ready(
    receipt: &[u8],
    confirmed: bool,
    engine_enabled: bool,
    effects_controller: bool,
    language: (bool, bool),
    request: Option<RequestedChannels>,
) -> bool {
    let status = serde_json::from_slice(receipt).unwrap_or(Value::Null);
    background_ready(
        &status,
        confirmed,
        engine_enabled,
        effects_controller,
        language.0,
        language.1,
        None,
    ) && (effects_controller
        || request.is_none_or(|command| command_phase(command, &status) == "applied"))
}

fn read_settings(root: &Path) -> io::Result<Option<Vec<u8>>> {
    match fs::read(root.join("settings.json")) {
        Ok(bytes) => Ok(Some(bytes)),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error),
    }
}

#[pyfunction]
fn settings_snapshot(py: Python<'_>, root: PathBuf) -> PyResult<Option<Bound<'_, PyBytes>>> {
    let snapshot = py.detach(|| read_settings(&root))?;
    Ok(snapshot.as_deref().map(|bytes| PyBytes::new(py, bytes)))
}

fn settings_lock(root: &Path) -> io::Result<File> {
    fs::create_dir_all(root)?;
    let lock = OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .open(root.join("settings.json.lock"))?;
    lock.lock()?;
    Ok(lock)
}

#[pyfunction]
fn wait_jsx_reply<'py>(
    py: Python<'py>,
    path: PathBuf,
    timeout: f64,
    interval: f64,
    cancelled: Option<&Bound<'py, PyAny>>,
) -> PyResult<Option<Bound<'py, PyAny>>> {
    let duration = |seconds: f64| {
        Duration::try_from_secs_f64(seconds.max(0.0))
            .map_err(|_| PyValueError::new_err("Invalid JSX reply deadline"))
    };
    let budget = duration(timeout)?;
    let tick = duration(interval)?;
    let start = Instant::now();
    let loads = py.import("json")?.getattr("loads")?;
    while start.elapsed() < budget {
        if let Some(check) = cancelled
            && check.call0()?.is_truthy()?
        {
            return Err(PyRuntimeError::new_err("读取已取消"));
        }
        match py.detach(|| fs::read(&path)) {
            Ok(bytes) => {
                let decoded = PyBytes::new(py, &bytes).call_method1("decode", ("utf-8-sig",));
                match decoded.and_then(|text| loads.call1((text,))) {
                    Ok(value) if value.is_none() => {
                        return Err(PyRuntimeError::new_err("AE 响应不是 JSON 对象"));
                    }
                    Ok(value) => return Ok(Some(value)),
                    Err(error) if error.is_instance_of::<PyValueError>(py) => (),
                    Err(error) => return Err(error),
                }
            }
            Err(error) if error.kind() == io::ErrorKind::NotFound => (),
            Err(error) => return Err(error.into()),
        }
        let wait = tick.min(budget.saturating_sub(start.elapsed()));
        py.detach(|| std::thread::sleep(wait));
    }
    Ok(None)
}

#[pyfunction(signature = (root, contents, compare=false, previous=None))]
fn settings_replace(
    py: Python<'_>,
    root: PathBuf,
    contents: &[u8],
    compare: bool,
    previous: Option<&[u8]>,
) -> PyResult<bool> {
    py.detach(|| -> io::Result<bool> {
        let _lock = settings_lock(&root)?;
        if compare && read_settings(&root)?.as_deref() != previous {
            return Ok(false);
        }
        let mut pending = tempfile::Builder::new().suffix(".tmp").tempfile_in(&root)?;
        pending.write_all(contents)?;
        pending.as_file().sync_all()?;
        pending.persist(root.join("settings.json"))?;
        Ok(true)
    })
    .map_err(Into::into)
}

pub(super) fn register(module: &Bound<'_, PyModule>) -> PyResult<()> {
    module.add_function(wrap_pyfunction!(wait_jsx_reply, module)?)?;
    module.add_function(wrap_pyfunction!(workbench_receipt, module)?)?;
    module.add_function(wrap_pyfunction!(workbench_background_ready, module)?)?;
    module.add_function(wrap_pyfunction!(settings_snapshot, module)?)?;
    module.add_function(wrap_pyfunction!(settings_replace, module)?)?;
    Ok(())
}
