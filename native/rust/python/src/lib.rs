mod workbench;

use std::collections::{BTreeMap, HashSet};

use aelocalizer_core::{dictpack, effect_search, plugin_metadata};
use pyo3::exceptions::PyValueError;
use pyo3::prelude::*;
use pyo3::types::PyBytes;

mod business;

type SearchRow = (
    Vec<u8>,
    Vec<u8>,
    bool,
    bool,
    Vec<Vec<u8>>,
    Vec<Vec<u8>>,
    Vec<Vec<u8>>,
    Vec<Vec<u8>>,
);
type SearchRequest = (
    Vec<u8>,
    Vec<Vec<u8>>,
    bool,
    bool,
    Vec<Vec<u8>>,
    Vec<Vec<u8>>,
    Option<isize>,
);

#[pyclass(frozen, module = "core._rust_core")]
struct SearchIndex(effect_search::SearchIndex);

#[pymethods]
impl SearchIndex {
    #[new]
    fn new(rows: Vec<SearchRow>) -> Self {
        let effects = rows
            .into_iter()
            .map(
                |(
                    match_name,
                    sort_name,
                    selected,
                    legacy,
                    full_names,
                    names,
                    abbreviations,
                    metadata,
                )| {
                    effect_search::Effect {
                        match_name,
                        sort_name,
                        selected,
                        legacy,
                        full_names,
                        names,
                        abbreviations,
                        metadata,
                    }
                },
            )
            .collect();
        Self(effect_search::SearchIndex::new(effects))
    }

    fn find(&self, py: Python<'_>, request: SearchRequest) -> Vec<(usize, &'static str)> {
        let (full_name, tokens, selected_only, favorites_only, favorites, recent, limit) = request;
        let query = effect_search::Query {
            full_name: &full_name,
            tokens: &tokens,
            selected_only,
            favorites_only,
            favorites: &favorites,
            recent: &recent,
            limit,
        };
        py.detach(|| self.0.find(query))
            .into_iter()
            .map(|(row, origin)| {
                let origin = match origin {
                    effect_search::Origin::Search => "",
                    effect_search::Origin::Favorite => "favorite",
                    effect_search::Origin::Recent => "recent",
                };
                (row, origin)
            })
            .collect()
    }
}

#[pyfunction]
fn pipl_records(
    py: Python<'_>,
    data: &Bound<'_, PyBytes>,
) -> Vec<(&'static str, usize, usize, u32)> {
    let bytes = data.as_bytes();
    py.detach(|| plugin_metadata::pipl_records(bytes))
        .into_iter()
        .map(|item| (item.attr, item.offset, item.length, item.declared_item_len))
        .collect()
}

#[pyfunction]
fn matching_parameter_names<'py>(
    py: Python<'py>,
    data: &Bound<'py, PyBytes>,
    wanted: HashSet<Vec<u8>>,
) -> Vec<Bound<'py, PyBytes>> {
    let bytes = data.as_bytes();
    py.detach(|| plugin_metadata::matching_parameter_names(bytes, &wanted))
        .into_iter()
        .map(|name| PyBytes::new(py, name))
        .collect()
}

#[pyfunction]
fn dictionary_archive<'py>(
    py: Python<'py>,
    manifest: &Bound<'py, PyBytes>,
    payload: BTreeMap<String, Vec<u8>>,
) -> PyResult<Bound<'py, PyBytes>> {
    let manifest = manifest.as_bytes();
    let bytes = py
        .detach(|| dictpack::archive(manifest, &payload))
        .map_err(|error| PyValueError::new_err(error.to_string()))?;
    Ok(PyBytes::new(py, &bytes))
}

#[pyfunction]
fn sign_dictionary<'py>(
    py: Python<'py>,
    manifest: &Bound<'py, PyBytes>,
    payload: BTreeMap<String, Vec<u8>>,
    key: &Bound<'py, PyBytes>,
) -> PyResult<(Bound<'py, PyBytes>, Bound<'py, PyBytes>)> {
    let key = key
        .as_bytes()
        .try_into()
        .map_err(|_| PyValueError::new_err("Ed25519 private key must contain 32 bytes"))?;
    let manifest = manifest.as_bytes();
    let (public, signature) = py.detach(|| dictpack::sign(manifest, &payload, key));
    Ok((PyBytes::new(py, &public), PyBytes::new(py, &signature)))
}

#[pyfunction]
fn verify_dictionary(
    py: Python<'_>,
    manifest: &Bound<'_, PyBytes>,
    payload: BTreeMap<String, Vec<u8>>,
    key: &Bound<'_, PyBytes>,
    signature: &Bound<'_, PyBytes>,
) -> bool {
    let (Ok(key), Ok(signature)) = (key.as_bytes().try_into(), signature.as_bytes().try_into())
    else {
        return false;
    };
    let manifest = manifest.as_bytes();
    py.detach(|| dictpack::verify(manifest, &payload, key, signature))
}

#[pymodule]
fn _rust_core(module: &Bound<'_, PyModule>) -> PyResult<()> {
    workbench::register(module)?;
    module.add_class::<SearchIndex>()?;
    module.add_function(wrap_pyfunction!(pipl_records, module)?)?;
    module.add_function(wrap_pyfunction!(matching_parameter_names, module)?)?;
    module.add_function(wrap_pyfunction!(dictionary_archive, module)?)?;
    module.add_function(wrap_pyfunction!(sign_dictionary, module)?)?;
    module.add_function(wrap_pyfunction!(verify_dictionary, module)?)?;
    business::register(module)
}
