use aelocalizer_core::panel_labels::{self, Label, ScriptLabels, Translations};
use aelocalizer_core::runtime_dictionary::{self, Pairs};
use pyo3::exceptions::{PyException, PyValueError};
use pyo3::prelude::*;
use pyo3::types::{PyBytes, PyDict};
use reqwest::blocking::Client;
use std::error::Error;
use std::path::PathBuf;
use std::time::Duration;

pyo3::create_exception!(_rust_core, ModelServiceError, PyException);

fn transport_error(error: reqwest::Error) -> PyErr {
    let mut cause = error.source();
    let mut certificate = false;
    while let Some(inner) = cause {
        let detail = inner.to_string().to_ascii_lowercase();
        if ["certificate", "cert_e_", "0x800b010", "0x80090325"]
            .iter()
            .any(|part| detail.contains(part))
        {
            certificate = true;
            break;
        }
        cause = inner.source();
    }
    let (message, retryable) = if error.is_timeout() {
        ("翻译服务请求超时，请稍后重试。", true)
    } else if error.is_builder() || error.is_redirect() {
        ("翻译接口地址或请求配置不正确。", false)
    } else if certificate {
        ("无法验证翻译服务的证书。", false)
    } else if error.is_body() || error.is_decode() {
        ("翻译服务连接中断，请稍后重试。", true)
    } else {
        ("无法连接翻译服务，请检查网络或接口地址。", true)
    };
    ModelServiceError::new_err((message, retryable, 0))
}

#[pyclass(frozen, module = "core._rust_core")]
struct ModelTransport(Client);

#[pymethods]
impl ModelTransport {
    #[new]
    fn new() -> PyResult<Self> {
        Client::builder().build().map(Self).map_err(transport_error)
    }

    fn post<'py>(
        &self,
        py: Python<'py>,
        endpoint: &str,
        key: &str,
        body: Vec<u8>,
        timeout: f64,
    ) -> PyResult<Bound<'py, PyBytes>> {
        let timeout = Duration::try_from_secs_f64(timeout).map_err(|_| {
            ModelServiceError::new_err(("翻译接口地址或请求配置不正确。", false, 0))
        })?;
        let data = py.detach(|| {
            let mut request = self
                .0
                .post(endpoint)
                .timeout(timeout)
                .header("Content-Type", "application/json")
                .header("Accept", "application/json")
                .header("User-Agent", "AeLocalizer/0.1");
            if !key.is_empty() {
                request = request.bearer_auth(key);
            }
            let response = request.body(body).send().map_err(transport_error)?;
            let status = response.status().as_u16();
            if !(200..300).contains(&status) {
                let retryable = matches!(status, 408 | 429 | 500 | 502 | 503 | 504);
                return Err(ModelServiceError::new_err(("", retryable, status)));
            }
            response.bytes().map_err(transport_error)
        })?;
        Ok(PyBytes::new(py, &data))
    }
}

#[pyfunction]
fn publish_dictionary(py: Python<'_>, path: PathBuf, data: &Bound<'_, PyBytes>) -> PyResult<()> {
    let bytes = data.as_bytes();
    Ok(py.detach(|| runtime_dictionary::publish(&path, bytes))?)
}

#[pyfunction]
fn write_dictionary_dat(
    py: Python<'_>,
    path: PathBuf,
    entries: Pairs,
    key: &Bound<'_, PyBytes>,
) -> PyResult<usize> {
    let key = key.as_bytes();
    Ok(py.detach(|| runtime_dictionary::write_dat(&path, entries, key))?)
}

#[pyfunction]
fn write_enum_dictionary(
    py: Python<'_>,
    path: PathBuf,
    base: Pairs,
    words: Pairs,
    key: &Bound<'_, PyBytes>,
) -> PyResult<usize> {
    let key = key.as_bytes();
    Ok(py.detach(|| runtime_dictionary::write_enum_dat(&path, base, words, key))?)
}

#[pyfunction]
fn captured_layers<'py>(
    user: &Bound<'py, PyDict>,
    locked: &Bound<'py, PyDict>,
    accepted: Pairs,
) -> PyResult<(Bound<'py, PyDict>, Bound<'py, PyDict>)> {
    let user = user.copy()?;
    let locked = locked.copy()?;
    // Retain opaque legacy entries without serializing both existing dictionaries.
    for (en, zh) in accepted {
        if user.contains(&en)? {
            user.del_item(&en)?;
        }
        locked.set_item(en, zh)?;
    }
    Ok((user, locked))
}

#[pyfunction]
fn group_auto_requests(py: Python<'_>, names: Vec<String>) -> Vec<Vec<usize>> {
    py.detach(|| runtime_dictionary::group_auto_requests(&names))
}

#[pyfunction]
fn script_ui_labels(py: Python<'_>, source: &str) -> PyResult<ScriptLabels> {
    py.detach(|| panel_labels::script_ui_labels(source))
        .map_err(|error| PyValueError::new_err(error.to_string()))
}

#[pyfunction]
fn translate_script_ui(
    py: Python<'_>,
    source: &str,
    translations: Translations,
) -> PyResult<String> {
    py.detach(|| panel_labels::translate_script_ui(source, &translations))
        .map_err(|error| PyValueError::new_err(error.to_string()))
}

#[pyfunction]
fn cep_script_labels(py: Python<'_>, source: &str) -> Vec<Label> {
    py.detach(|| panel_labels::cep_script_labels(source))
}

pub(super) fn register(module: &Bound<'_, PyModule>) -> PyResult<()> {
    module.add_class::<ModelTransport>()?;
    module.add(
        "ModelServiceError",
        module.py().get_type::<ModelServiceError>(),
    )?;
    module.add_function(wrap_pyfunction!(publish_dictionary, module)?)?;
    module.add_function(wrap_pyfunction!(write_dictionary_dat, module)?)?;
    module.add_function(wrap_pyfunction!(write_enum_dictionary, module)?)?;
    module.add_function(wrap_pyfunction!(captured_layers, module)?)?;
    module.add_function(wrap_pyfunction!(group_auto_requests, module)?)?;
    module.add_function(wrap_pyfunction!(script_ui_labels, module)?)?;
    module.add_function(wrap_pyfunction!(translate_script_ui, module)?)?;
    module.add_function(wrap_pyfunction!(cep_script_labels, module)?)?;
    Ok(())
}
