use std::{env, fs, path::PathBuf};

use aelocalizer_guard_profile::pe::sha256_file;
use aelocalizer_guard_profile::profile::{
    checkbox_widget_profile, classic_popup_paint_profile, classic_text_profile, draw_candidate,
    parade_vtable, popup_draw_profile, popup_label_profile, popup_menu_profile, popup_profile,
    text_draw_profile,
};
use aelocalizer_guard_profile::{derive_production, render_agent};
use serde_json::{Map, Value, json};

const AFTERFXLIB_SHA: &str = "c3b7da8d8854338133e754cb06072b4377714a4856eded37e01ef5d3517f46b8";
const DVAUI_SHA: &str = "73b072f4d49ddfcf4512e47fac7c09a282798a9a7f772b673e24e43a0852e929";
const FLT_SHA: &str = "ad9c3d0595407e646224d2f17b8ba705b73c356720f5aa7a8ada6e1a14a743f9";

fn support_dir() -> PathBuf {
    env::var_os("AELOC_AE_SUPPORT_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(|| {
            PathBuf::from(r"C:\Program Files\Adobe\Adobe After Effects 2024\Support Files")
        })
}

fn normalize(value: &mut Value) {
    match value {
        Value::Object(object) => {
            if object.get("path").is_some_and(Value::is_string) {
                object.remove("path");
            }
            for child in object.values_mut() {
                normalize(child);
            }
        }
        Value::Array(items) => {
            for item in items {
                normalize(item);
            }
        }
        _ => {}
    }
}

fn normalized(mut value: Value) -> Value {
    normalize(&mut value);
    value
}

#[test]
fn rust_profiles_match_the_python_reference_on_ae_24_1_0_78() {
    let support = support_dir();
    let afterfxlib = support.join("AfterFXLib.dll");
    let dvaui = support.join("dvaui.dll");
    let flt = support.join("flt.dll");
    if !afterfxlib.is_file() || !dvaui.is_file() || !flt.is_file() {
        eprintln!("skip: AE 24.1 DLLs not installed at {}", support.display());
        return;
    }
    if sha256_file(&afterfxlib).unwrap() != AFTERFXLIB_SHA
        || sha256_file(&dvaui).unwrap() != DVAUI_SHA
        || sha256_file(&flt).unwrap() != FLT_SHA
    {
        eprintln!("skip: installed AE build is not 24.1.0.78");
        return;
    }
    let expected: Value =
        serde_json::from_str(include_str!("fixtures/ae-24.1.0.78.json")).expect("parity fixture");

    let draw = draw_candidate(&afterfxlib, None, false).expect("draw");
    let sites = {
        let mut sites = vec![draw.clone()];
        if let Some(additional) = draw["additional_sites"].as_array() {
            sites.extend(additional.iter().cloned());
        }
        sites
    };
    let mut profiles: Map<String, Value> = Map::new();
    profiles.insert("draw".to_owned(), draw);
    profiles.insert(
        "classic_text".to_owned(),
        classic_text_profile(&afterfxlib, &sites).expect("classic_text"),
    );
    profiles.insert(
        "classic_popup".to_owned(),
        classic_popup_paint_profile(&afterfxlib).expect("classic_popup"),
    );
    profiles.insert(
        "popup_draw".to_owned(),
        popup_draw_profile(&dvaui, None, true, false).expect("popup_draw"),
    );
    profiles.insert(
        "text_draw".to_owned(),
        text_draw_profile(&dvaui, None, true).expect("text_draw"),
    );
    profiles.insert(
        "checkbox_widget".to_owned(),
        checkbox_widget_profile(&dvaui).expect("checkbox_widget"),
    );
    profiles.insert(
        "layer_popup".to_owned(),
        popup_label_profile(&afterfxlib).expect("layer_popup"),
    );
    profiles.insert(
        "popup_profile".to_owned(),
        popup_profile(&flt, None, true).expect("popup_profile"),
    );
    profiles.insert(
        "parade".to_owned(),
        parade_vtable(&flt, None, true).expect("parade"),
    );
    profiles.insert(
        "popup_menu_error".to_owned(),
        Value::String(
            popup_menu_profile(&dvaui)
                .expect_err("popup menu must fail on AE 24.1")
                .to_string(),
        ),
    );

    let actual = normalized(Value::Object(profiles));
    let expected = normalized(expected);
    let actual_object = actual.as_object().expect("actual object");
    let expected_object = expected.as_object().expect("expected object");
    for (key, expected_value) in expected_object {
        let Some(actual_value) = actual_object.get(key) else {
            panic!("missing profile {key}");
        };
        assert_eq!(actual_value, expected_value, "profile mismatch: {key}");
    }
}

#[test]
fn production_agent_matches_the_python_reference_render() {
    let support = support_dir();
    let afterfxlib = support.join("AfterFXLib.dll");
    let dvaui = support.join("dvaui.dll");
    if !afterfxlib.is_file() || !dvaui.is_file() {
        eprintln!("skip: AE 24.1 DLLs not installed at {}", support.display());
        return;
    }
    if sha256_file(&afterfxlib).unwrap() != AFTERFXLIB_SHA
        || sha256_file(&dvaui).unwrap() != DVAUI_SHA
    {
        eprintln!("skip: installed AE build is not 24.1.0.78");
        return;
    }
    let profiles = derive_production(&afterfxlib, &dvaui).expect("production profiles");
    let mapping: Map<String, Value> = [("Example".to_owned(), json!("示例"))]
        .into_iter()
        .collect();
    let source = render_agent(&profiles, &mapping).expect("render");
    let digest = {
        use sha2::{Digest, Sha256};
        format!("{:x}", Sha256::digest(source.as_bytes()))
    };
    if support == *r"C:\Program Files\Adobe\Adobe After Effects 2024\Support Files" {
        assert_eq!(
            digest, "cf2713c05ecc511771c4cfaaaf624d3c09daeb32f1d057e98ece39ff78bbcca6",
            "rendered agent differs from the Python reference"
        );
    } else {
        eprintln!("skip agent hash comparison for non-default AE path: {digest}");
    }
    assert!(source.contains("var TEXT = null;"));
    assert!(source.contains(r#"var MAP = {"Example": "示例"};"#));
    assert!(source.contains(r#""supplemental": true"#));
}

#[test]
fn repeated_profile_derivation_is_stable_and_fails_closed_for_popup_menu() {
    let support = support_dir();
    let afterfxlib = support.join("AfterFXLib.dll");
    let dvaui = support.join("dvaui.dll");
    if !afterfxlib.is_file() || !dvaui.is_file() {
        eprintln!("skip: AE 24.1 DLLs not installed at {}", support.display());
        return;
    }
    if sha256_file(&afterfxlib).unwrap() != AFTERFXLIB_SHA
        || sha256_file(&dvaui).unwrap() != DVAUI_SHA
    {
        eprintln!("skip: installed AE build is not 24.1.0.78");
        return;
    }
    let mut expected_draw: Option<Value> = None;
    let mut expected_popup_error = String::new();
    let mut expected_bundle: Option<Value> = None;
    for attempt in 0..3 {
        let draw = normalized(draw_candidate(&afterfxlib, None, false).expect("draw"));
        let error = popup_menu_profile(&dvaui)
            .expect_err("popup menu must remain unavailable on this build")
            .to_string();
        let profiles = derive_production(&afterfxlib, &dvaui).expect("production profiles");
        let bundle = normalized(json!({
            "draw": profiles.draw,
            "text": profiles.text,
            "checkbox_widget": profiles.checkbox_widget,
            "popup": profiles.popup,
            "popup_menu": profiles.popup_menu,
            "classic_popup": profiles.classic_popup,
            "classic_text": profiles.classic_text,
            "layer_popup": profiles.layer_popup,
            "popup_error": profiles.popup_error,
        }));
        if attempt == 0 {
            assert!(bundle["popup_menu"].is_null());
            assert_eq!(bundle["popup"]["supplemental"], true);
            expected_draw = Some(draw);
            expected_popup_error = error;
            expected_bundle = Some(bundle);
        } else {
            assert_eq!(Some(draw), expected_draw, "draw changed on repeat run");
            assert_eq!(
                error, expected_popup_error,
                "popup error changed on repeat run"
            );
            assert_eq!(
                Some(bundle),
                expected_bundle,
                "production bundle changed on repeat run"
            );
        }
    }
}

#[test]
fn fixture_covers_the_production_profile_set() {
    let expected: Value =
        serde_json::from_str(include_str!("fixtures/ae-24.1.0.78.json")).expect("parity fixture");
    for key in [
        "draw",
        "classic_text",
        "classic_popup",
        "popup_draw",
        "text_draw",
        "checkbox_widget",
        "layer_popup",
        "popup_profile",
        "parade",
        "popup_menu_error",
    ] {
        assert!(expected.get(key).is_some(), "fixture missing {key}");
    }
    assert!(
        fs::metadata("tests/fixtures/ae-24.1.0.78.json")
            .expect("fixture file")
            .len()
            > 4096,
        "fixture is unexpectedly small"
    );
}
