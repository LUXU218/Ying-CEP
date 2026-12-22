use std::{env, fs, path::PathBuf};

use aelocalizer_guard_profile::profile::{
    checkbox_widget_profile, classic_popup_paint_profile, classic_text_sites, draw_candidate,
    parade_vtable, popup_draw_profile, popup_label_profile, popup_menu_profile, popup_profile,
    text_draw_profile,
};
use serde_json::{Map, Value, json};

fn main() {
    const USAGE: &str = "usage: profile-all <AfterFXLib.dll> <dvaui.dll> [flt.dll]";
    let mut args = env::args_os().skip(1).map(PathBuf::from);
    let afterfxlib = args.next().expect(USAGE);
    let dvaui = args.next().expect(USAGE);
    let flt = args.next().unwrap_or_else(|| afterfxlib.with_file_name("flt.dll"));
    let mut profiles = Map::new();
    let mut errors = Map::new();
    let mut record = |name: &str, result: aelocalizer_guard_profile::Result<Value>| {
        match result {
            Ok(value) => profiles.insert(name.to_owned(), value),
            Err(error) => errors.insert(name.to_owned(), json!(error.to_string())),
        };
    };
    let draw = draw_candidate(&afterfxlib, None, false);
    if let Ok(site) = &draw {
        let extra = site["additional_sites"].as_array().into_iter().flatten();
        record("classic_text", classic_text_sites(&afterfxlib, std::iter::once(site).chain(extra)));
    }
    record("draw", draw);
    record("classic_popup", classic_popup_paint_profile(&afterfxlib));
    record("popup_draw", popup_draw_profile(&dvaui, None, true, false));
    record("layer_popup", popup_label_profile(&afterfxlib));
    record("popup_menu", popup_menu_profile(&dvaui));
    record("popup_profile", popup_profile(&flt, None, true));
    record("parade", parade_vtable(&flt, None, true));
    record("text_draw", text_draw_profile(&dvaui, None, true));
    record("checkbox_widget", checkbox_widget_profile(&dvaui));

    let out = env::var("AELOC_PROFILE_DIR").unwrap_or_default();
    let profiles_text = serde_json::to_string_pretty(&Value::Object(profiles)).expect("profiles");
    let errors_text = serde_json::to_string_pretty(&Value::Object(errors)).expect("errors");
    if out.is_empty() {
        println!("{profiles_text}");
        eprintln!("{errors_text}");
    } else {
        fs::write(format!("{out}/rust-profiles.json"), profiles_text).expect("write profiles");
        fs::write(format!("{out}/rust-errors.json"), errors_text).expect("write errors");
    }
}
