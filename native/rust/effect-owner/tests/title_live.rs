use std::{collections::BTreeMap, env, fs, time::Duration};

use aelocalizer_effect_owner::{
    EffectScope, FridaTitleBackend, Target, TitleBackend, TitleMap, read_effects,
};
use aelocalizer_popup_scan::{Process, Profile};

fn required(name: &str) -> Option<String> {
    env::var(name).ok().filter(|value| !value.is_empty())
}

#[test]
fn real_ae_effect_registry_and_title_hook_are_verified_when_enabled() {
    let Some(pid) = required("AELOC_AE_PID") else {
        println!("skip: AELOC_AE_PID not set");
        return;
    };
    let Some(data_root) = required("AELOC_E37E_DATA_ROOT") else {
        println!("skip: AELOC_E37E_DATA_ROOT not set");
        return;
    };
    let Some(flt_sha) = required("AELOC_E37E_FLT_SHA") else {
        println!("skip: AELOC_E37E_FLT_SHA not set");
        return;
    };
    let Some(profile_json) = required("AELOC_E37E_TITLE_PROFILE") else {
        println!("skip: AELOC_E37E_TITLE_PROFILE not set");
        return;
    };
    let Some(python_effects) = required("AELOC_E37E_PY_EFFECTS") else {
        println!("skip: AELOC_E37E_PY_EFFECTS not set");
        return;
    };
    let Some(python_map) = required("AELOC_E37E_PY_TITLE_MAP") else {
        println!("skip: AELOC_E37E_PY_TITLE_MAP not set");
        return;
    };
    let pid: u32 = pid.parse().expect("pid");
    let target_identity = aelocalizer_guard_core::process_identity(pid)
        .expect("identity")
        .expect("AE alive");
    let target = Target::new(pid, target_identity.ctime, target_identity.image);

    let expected_effects: Vec<serde_json::Value> =
        serde_json::from_slice(&fs::read(python_effects).expect("effects json")).unwrap();
    let expected_map: TitleMap =
        serde_json::from_slice(&fs::read(python_map).expect("title map json")).unwrap();
    let title_profile: serde_json::Value =
        serde_json::from_slice(&fs::read(profile_json).expect("title profile json")).unwrap();

    let process = Process::attach_ae(pid).expect("attach read-only");
    let modules = process.modules().expect("modules");
    let flt = modules
        .iter()
        .find(|module| module.name.eq_ignore_ascii_case("flt.dll"))
        .expect("flt.dll");
    let profile = Profile::load(std::path::Path::new(&data_root), &flt_sha).expect("profile");
    let effects = read_effects(&process, &profile, flt.base).expect("read effect registry");
    let actual: Vec<serde_json::Value> = effects
        .iter()
        .map(|effect| {
            serde_json::json!({
                "address": effect.address,
                "displayName": effect.display_name,
                "matchName": effect.match_name,
                "category": effect.category,
            })
        })
        .collect();
    assert_eq!(actual, expected_effects, "Rust effect registry != Python");

    let translations: BTreeMap<String, String> = expected_map.translations.clone();
    let built = TitleMap::from_effects(&effects, &translations, &EffectScope::all()).unwrap();
    assert_eq!(built.real_names, expected_map.real_names);
    assert_eq!(built.title_names, expected_map.title_names);
    assert_eq!(built.translations, expected_map.translations);

    let mut backend = FridaTitleBackend::new(title_profile);
    backend
        .start(&target, &built, None)
        .expect("title agent attach/load");
    backend.set_enabled(true).expect("title hook enable");
    backend.request_redraw(3);
    std::thread::sleep(Duration::from_millis(700));
    let stats = backend.stats().expect("title stats");
    println!("title stats: {stats:?}");
    backend.set_enabled(false).expect("title hook pause");
    let restore = backend.restore().expect("title restore");
    println!("title restore: {restore:?}");
    assert!(!restore.pending, "title restore still pending");
    assert!(backend.close(), "title agent close");
    assert!(
        stats.panes > 0,
        "title hook saw no panes; Effect Controls may be closed"
    );
    assert!(
        stats.patched > 0,
        "title hook patched no title; UI was not painted"
    );
}
