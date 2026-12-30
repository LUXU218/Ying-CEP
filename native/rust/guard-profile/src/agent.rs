//! Production profile pipeline and rendered Frida agent source.
//!
//! The JS template is extracted verbatim from `runtime/param_draw_hook.py` by
//! this crate's build script; only the same placeholder substitutions the
//! Python runtime performs are applied here.

use std::{io::Write, path::{Path, PathBuf}};

use serde_json::{Map, Value, json};

use crate::{
    adapt::optional,
    pe::{PeImage, Result, mismatch},
    profile::{
        AE_2020_DRAW_BUILD, DrawMode, abspath, adapter_draw_candidate, checkbox_widget_profile,
        classic_popup_from_image, classic_text_from_image, draw_with_image, popup_draw_profile,
        popup_label_from_image, popup_menu_profile, text_draw_profile,
    },
};

pub const PARAM_DRAW_HOOK_JS: &str = include_str!(concat!(env!("OUT_DIR"), "/param_draw_hook.js"));

#[derive(Debug, Clone)]
pub struct ProductionProfiles {
    pub draw: Value,
    pub text: Value,
    pub checkbox_widget: Value,
    pub popup: Value,
    pub popup_menu: Value,
    pub classic_popup: Value,
    pub classic_text: Value,
    pub layer_popup: Value,
    pub popup_error: String,
}

fn ae_year(path: &Path, draw: &Value) -> i32 {
    let text = abspath(path);
    let lower = text.to_ascii_lowercase();
    if let Some(index) = lower.find("after effects ") {
        let rest = &text[index + "after effects ".len()..];
        let digits: String = rest.chars().take_while(char::is_ascii_digit).collect();
        if digits.len() == 4
            && let Ok(year) = digits.parse::<i32>()
        {
            return year;
        }
    }
    let known = draw["known_version"].as_str().unwrap_or("");
    let head = known.split('.').next().unwrap_or("");
    if let Ok(major) = head.parse::<i32>()
        && major >= 18
    {
        return 2000 + major;
    }
    0
}

pub fn derive_production(afterfxlib: &Path, dvaui: &Path) -> Result<ProductionProfiles> {
    let (draw, image) = draw_with_image(afterfxlib, None, false, DrawMode::Standard)?;
    let year = ae_year(afterfxlib, &draw);
    build_production_profiles(
        &image, dvaui, draw, year, true,
    )
}

/// Derive a language agent from an adapter already verified against the live
/// editor by the Guard. The exact draw fingerprint and code shape must still agree.
pub fn derive_adopted_production(
    afterfxlib: &Path,
    dvaui: &Path,
    version: &str,
    draw_sha: &str,
    popup_layout_verified: bool,
) -> Result<ProductionProfiles> {
    let parts = version
        .split('.')
        .map(str::parse::<i32>)
        .collect::<std::result::Result<Vec<_>, _>>()
        .map_err(|_| mismatch("adopted AE build must be numeric"))?;
    let [major, _, _, _] = parts.as_slice() else {
        return Err(mismatch("adopted AE build must have four parts"));
    };
    if parts.iter().any(|&n| n < 0) { return Err(mismatch("negative AE build number")); }
    let year = major
        .checked_add(2000)
        .ok_or_else(|| mismatch("adopted AE major version overflow"))?;
    let (mut draw, image) = adapter_draw_candidate(afterfxlib, draw_sha, version)?;
    draw["verified_build"] = json!(true);
    draw["local_version"] = json!(version);
    build_production_profiles(
        &image,
        dvaui,
        draw,
        year,
        popup_layout_verified && version != AE_2020_DRAW_BUILD,
    )
}

fn build_production_profiles(
    image: &PeImage,
    dvaui: &Path,
    draw: Value,
    year: i32,
    popup_layout_verified: bool,
) -> Result<ProductionProfiles> {
    let mut text = json!({});
    let mut checkbox_widget = Value::Null;
    if year >= 2026 && dvaui.is_file() && let Some(profile) = optional(text_draw_profile(dvaui, None, true)) {
        text = profile;
        if let Some(path) = optional(crate::profile::widget_stream_path_profile(&image.path, dvaui)) {
            text["stream_path"] = path;
        }
        checkbox_widget = optional(checkbox_widget_profile(dvaui)).unwrap_or(Value::Null);
    }
    let read_text = |draw: &Value| {
        let sites = std::iter::once(draw).chain(draw["additional_sites"].as_array().into_iter().flatten())
            .filter(|_| draw["kind"] != "afterfxlib_checkbox");
        optional(classic_text_from_image(image, sites)).unwrap_or(Value::Null)
    };
    let mut profiles = ProductionProfiles {
        draw,
        text,
        checkbox_widget,
        popup: Value::Null,
        popup_menu: Value::Null,
        classic_popup: Value::Null,
        classic_text: Value::Null,
        layer_popup: Value::Null,
        popup_error: String::new(),
    };
    if popup_layout_verified {
        // These independent checks share no live host state. Join them before
        // rendering the agent so no session can use a partial profile.
        std::thread::scope(|scope| -> Result<()> {
            let paint = std::thread::Builder::new().name("popup-paint-profile".into())
                .spawn_scoped(scope, || classic_popup_from_image(image));
            let menu = std::thread::Builder::new().name("popup-menu-profile".into())
                .spawn_scoped(scope, || popup_menu_profile(dvaui));
            let label = std::thread::Builder::new().name("popup-label-profile".into())
                .spawn_scoped(scope, || popup_label_from_image(image));
            profiles.classic_text = read_text(&profiles.draw);
            let menu = finish_check(menu, || popup_menu_profile(dvaui))?;
            let label = finish_check(label, || popup_label_from_image(image))?;
            profiles.layer_popup = optional(label).unwrap_or(Value::Null);
            let classic = finish_check(paint, || classic_popup_from_image(image))?;
            profiles.classic_popup = optional(classic).unwrap_or(Value::Null);
            complete_popup_profiles(dvaui, menu, &mut profiles);
            Ok(())
        })?;
    } else {
        profiles.classic_text = read_text(&profiles.draw);
        profiles.popup_error = "local adapter has no verified popup layout".to_owned();
    }
    Ok(profiles)
}

fn finish_check(
    worker: std::io::Result<std::thread::ScopedJoinHandle<'_, Result<Value>>>,
    check: impl FnOnce() -> Result<Value>,
) -> Result<Result<Value>> {
    match worker {
        Ok(task) => task.join().map_err(|_| mismatch("popup profile worker failed")),
        Err(error) => {
            eprintln!("popup profile will run synchronously: {error}");
            Ok(check())
        }
    }
}

fn complete_popup_profiles(dvaui: &Path, menu: Result<Value>, profiles: &mut ProductionProfiles) {
    let text_active = !profiles.text.as_object().is_some_and(Map::is_empty);
    profiles.popup_menu = match menu {
        Ok(profile) => profile,
        Err(error) => {
            eprintln!("optional popup menu unavailable: {error}");
            if text_active {
                profiles.popup_error = error.to_string().chars().take(160).collect();
            }
            Value::Null
        }
    };
    if !profiles.popup_menu.is_null() || !profiles.classic_popup.is_null() {
        let scoped = !profiles.popup_menu.is_null() && !text_active;
        match popup_draw_profile(dvaui, None, true, scoped) {
            Ok(mut profile) => {
                if profiles.popup_menu.is_null() {
                    profile["supplemental"] = json!(true);
                } else {
                    profile["menu"] = profiles.popup_menu.clone();
                }
                if !profiles.classic_popup.is_null() {
                    profile["classic"] = profiles.classic_popup.clone();
                }
                profiles.popup = profile;
                profiles.popup_error.clear();
            }
            Err(error) => {
                eprintln!("optional popup paint unavailable: {error}");
                if text_active && !profiles.popup_menu.is_null() {
                    profiles.popup_error = error.to_string().chars().take(160).collect();
                }
            }
        }
    }
}

pub fn render_agent(profiles: &ProductionProfiles, mapping: &Map<String, Value>) -> Result<String> {
    let draw = &profiles.draw;
    let checkbox_profile = if draw["kind"] == "afterfxlib_checkbox" {
        json!({
            "path": draw["path"],
            "draw_export": draw["draw_export"],
        })
    } else {
        Value::Null
    };
    let extra_sites = {
        let mut sites = draw["additional_sites"]
            .as_array()
            .cloned()
            .unwrap_or_default();
        if let Some(checkboxes) = draw["checkbox_sites"].as_array() {
            for site in checkboxes {
                let mut object = site.as_object().cloned().unwrap_or_default();
                object.insert("kind".to_owned(), json!("checkbox"));
                sites.push(Value::Object(object));
            }
        }
        Value::Array(sites)
    };
    let text = if profiles.text.as_object().is_some_and(Map::is_empty) { &Value::Null } else { &profiles.text };
    let mut source = Vec::with_capacity(PARAM_DRAW_HOOK_JS.len());
    let mut template = PARAM_DRAW_HOOK_JS;
    // Substitute only template tokens. Dictionary text can itself contain "__SLOT__".
    while let Some((prefix, rest)) = template.split_once("__") {
        source.extend_from_slice(prefix.as_bytes());
        let Some((token, tail)) = rest.split_once("__") else { return Err(mismatch("incomplete agent token")); };
        template = tail;
        match token {
            "MAP" => write_object(mapping, &mut source),
            "CHECKBOX_PROFILE" => write_json(&checkbox_profile, &mut source),
            "CLASSIC_TEXT" => write_json(&profiles.classic_text, &mut source),
            "EXTRA_SITES" => write_json(&extra_sites, &mut source),
            "POPUP" => write_json(&profiles.popup, &mut source),
            "LAYER_POPUP" => write_json(&profiles.layer_popup, &mut source),
            "CHECKBOX_WIDGET" => write_json(&profiles.checkbox_widget, &mut source),
            "TEXT" => write_json(text, &mut source),
            "PRE_BYTES" | "CALL_BYTES" | "RET_HEX" => {
                let key = if token == "RET_HEX" { "ret_bytes".to_owned() } else { token.to_ascii_lowercase() };
                write_json(&draw[key], &mut source);
            }
            "PRE_RVA" | "CALL_RVA" | "RET_RVA" => {
                let rva = draw[token.to_ascii_lowercase()].as_u64().ok_or_else(|| mismatch(format!("missing {token}")))?;
                write!(source, "{rva:#x}").expect("Vec write");
            }
            "SLOT" => {
                let slot = draw["arg_slot"].as_u64().ok_or_else(|| mismatch("missing arg_slot"))?;
                write!(source, "{slot}").expect("Vec write");
            }
            _ => return Err(mismatch(format!("unexpected agent token {token}"))),
        }
    }
    source.extend_from_slice(template.as_bytes());
    String::from_utf8(source).map_err(|e| mismatch(e.to_string()))
}

/// Python-compatible `json.dumps(value, ensure_ascii=False)` for the subset
/// used by the template: separators are `, ` / `: `, object keys keep their
/// sorted order here, strings are emitted as raw UTF-8, and floats use
/// shortest-roundtrip formatting.
pub fn json_text(value: &Value) -> String {
    let mut out = Vec::new();
    write_json(value, &mut out);
    String::from_utf8(out).expect("serde_json emits UTF-8")
}

fn write_json(value: &Value, out: &mut Vec<u8>) {
    match value {
        Value::Array(items) => {
            out.push(b'[');
            for (index, item) in items.iter().enumerate() {
                if index > 0 { out.extend_from_slice(b", "); }
                write_json(item, out);
            }
            out.push(b']');
        }
        Value::Object(object) => write_object(object, out),
        _ => serde_json::to_writer(out, value).expect("JSON scalar"),
    }
}

fn write_object(object: &Map<String, Value>, out: &mut Vec<u8>) {
    out.push(b'{');
    for (index, (key, item)) in object.iter().enumerate() {
        if index > 0 { out.extend_from_slice(b", "); }
        serde_json::to_writer(&mut *out, key).expect("JSON key");
        out.extend_from_slice(b": ");
        write_json(item, out);
    }
    out.push(b'}');
}

pub fn dvaui_beside(afterfxlib: &Path) -> PathBuf {
    afterfxlib
        .parent()
        .unwrap_or_else(|| Path::new("."))
        .join("dvaui.dll")
}
