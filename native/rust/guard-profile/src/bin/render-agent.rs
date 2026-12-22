use std::{env, fs, path::PathBuf};

use aelocalizer_guard_profile::{derive_production, render_agent};
use serde_json::{Map, Value, json};

fn main() {
    let mut args = env::args().skip(1);
    let afterfxlib = PathBuf::from(
        args.next()
            .expect("usage: render-agent <AfterFXLib.dll> <dvaui.dll>"),
    );
    let dvaui = PathBuf::from(
        args.next()
            .expect("usage: render-agent <AfterFXLib.dll> <dvaui.dll>"),
    );
    let mapping_text =
        env::var("AELOC_MAPPING_JSON").unwrap_or_else(|_| r#"{"Example":"示例"}"#.to_owned());
    let mapping: Map<String, Value> = serde_json::from_str::<Value>(&mapping_text)
        .expect("mapping JSON")
        .as_object()
        .cloned()
        .expect("mapping object");
    let profiles = derive_production(&afterfxlib, &dvaui).expect("profiles");
    let source = render_agent(&profiles, &mapping).expect("render");
    let out = env::var("AELOC_PROFILE_DIR").unwrap_or_default();
    let bundle = json!({
        "draw": profiles.draw,
        "text": profiles.text,
        "checkbox_widget": profiles.checkbox_widget,
        "popup": profiles.popup,
        "popup_menu": profiles.popup_menu,
        "classic_popup": profiles.classic_popup,
        "classic_text": profiles.classic_text,
        "layer_popup": profiles.layer_popup,
        "popup_error": profiles.popup_error,
    });
    let bundle_text = serde_json::to_string_pretty(&bundle).expect("bundle");
    if out.is_empty() {
        println!("{bundle_text}");
        eprintln!("{source}");
    } else {
        fs::write(format!("{out}/rust-bundle.json"), bundle_text).expect("write bundle");
        fs::write(format!("{out}/rust-agent.js"), &source).expect("write agent");
        use sha2::{Digest, Sha256};
        fs::write(
            format!("{out}/rust-agent.sha256"),
            format!("{:x}", Sha256::digest(source.as_bytes())),
        )
        .expect("write sha");
    }
}
