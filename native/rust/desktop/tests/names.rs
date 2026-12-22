use std::{fs, path::Path};

use aelocalizer_core::inventory::AeInstall;
use aelocalizer_desktop::{Command, Workbench};
use tempfile::tempdir;

fn write_plugin(dir: &Path, file: &str, label: &str) {
    let mut bytes = Vec::new();
    bytes.extend_from_slice(b"MIB8eman");
    bytes.extend_from_slice(&[0, 0, 0, 0]);
    bytes.extend_from_slice(&(label.len() as u32).to_le_bytes());
    bytes.push(label.len() as u8);
    bytes.extend_from_slice(label.as_bytes());
    fs::create_dir_all(dir).unwrap();
    fs::write(dir.join(file), bytes).unwrap();
}

fn setup() -> (tempfile::TempDir, Workbench) {
    let folder = tempdir().unwrap();
    let root = folder.path().join("Adobe After Effects 2024");
    let plugins = root.join("Support Files/Plug-ins/Sapphire");
    write_plugin(&plugins, "S_Glow.aex", "S_Glow");
    write_plugin(&plugins, "S_Shake.aex", "S_Shake");
    let data = folder.path().join("config");
    let installs = vec![AeInstall {
        version: "2024".into(),
        root,
    }];
    let mut app = Workbench::with_installs(data, installs, false);
    app.handle(Command::Scan {
        version: "2024".into(),
    })
    .unwrap();
    (folder, app)
}

fn names(app: &mut Workbench, query: &str, only_zh: bool, vendor: &str) -> serde_json::Value {
    app.handle(Command::Names {
        query: query.into(),
        only_zh,
        vendor: vendor.into(),
    })
    .unwrap()
}

#[test]
fn lists_verified_effect_names_with_slots_and_stats() {
    let (_folder, mut app) = setup();
    let state = app.handle(Command::State).unwrap();
    assert_eq!(state["nameStats"], "2 个效果名 · 已译 0 · 未译 2 · 超长 0");

    let view = names(&mut app, "", false, "");
    assert_eq!(view["stats"]["total"], 2);
    assert_eq!(view["stats"]["empty"], 2);
    let row = &view["rows"][0];
    assert_eq!(row["en"], "S_Glow");
    assert_eq!(row["slot"], 6);
    assert_eq!(row["vendor"], "Sapphire");
    assert_eq!(row["suite"], "Sapphire");
    assert_eq!(row["nameVerified"], true);
    assert_eq!(row["status"], "empty");
    assert_eq!(row["statusText"], "未翻译");
    assert_eq!(view["nameStats"], "2 个效果名 · 已译 0 · 未译 2 · 超长 0");
}

#[test]
fn saves_alias_words_into_the_locked_layer_and_filters_them() {
    let (_folder, mut app) = setup();
    let saved = app
        .handle(Command::SaveName {
            key: "S_Glow".into(),
            zh: "S_辉光".into(),
        })
        .unwrap();
    assert_eq!(saved["message"], "已保存：S_Glow → S_辉光");
    assert_eq!(saved["row"]["zh"], "S_辉光");
    assert_eq!(saved["row"]["locked"], true);
    assert_eq!(saved["row"]["status"], "ok");
    assert_eq!(
        app.handle(Command::State).unwrap()["nameStats"],
        "2 个效果名 · 已译 1 · 未译 1 · 超长 0"
    );

    let alias = app
        .handle(Command::SaveName {
            key: " s_glow ".into(),
            zh: "S_发光".into(),
        })
        .unwrap();
    assert_eq!(alias["row"]["en"], "S_Glow");
    assert_eq!(alias["row"]["zh"], "S_发光");
    let found = names(&mut app, "发光", false, "");
    assert_eq!(found["filtered"], 1);
    assert_eq!(found["rows"][0]["en"], "S_Glow");

    assert_eq!(names(&mut app, "", true, "")["filtered"], 1);
    assert_eq!(names(&mut app, "", false, "Sapphire")["filtered"], 2);
    assert_eq!(names(&mut app, "", false, "其它")["filtered"], 0);
}

#[test]
fn reports_long_same_and_restored_names() {
    let (_folder, mut app) = setup();
    let long = app
        .handle(Command::SaveName {
            key: "S_Shake".into(),
            zh: "S_超长测试".into(),
        })
        .unwrap();
    assert_eq!(long["row"]["status"], "long");
    assert_eq!(long["row"]["statusText"], "超长");

    let same = app
        .handle(Command::SaveName {
            key: "S_Shake".into(),
            zh: "S_Shake".into(),
        })
        .unwrap();
    assert_eq!(same["row"]["status"], "same");

    let restored = app
        .handle(Command::SaveName {
            key: "S_Shake".into(),
            zh: String::new(),
        })
        .unwrap();
    assert_eq!(restored["row"]["status"], "empty");
    assert_eq!(restored["row"]["locked"], false);
    assert_eq!(restored["row"]["zh"], "");
}

#[test]
fn batch_clear_removes_locked_words_only_for_selected_names() {
    let (_folder, mut app) = setup();
    for (key, zh) in [("S_Glow", "S_辉光"), ("S_Shake", "S_震动")] {
        app.handle(Command::SaveName {
            key: key.into(),
            zh: zh.into(),
        })
        .unwrap();
    }
    let cleared = app
        .handle(Command::BatchClearNames {
            names: vec!["S_Glow".into()],
        })
        .unwrap();
    assert_eq!(cleared["cleared"], 1);
    let view = names(&mut app, "", false, "");
    assert_eq!(view["stats"]["empty"], 1);
    assert_eq!(view["stats"]["ok"], 1);
    let shake = view["rows"]
        .as_array()
        .unwrap()
        .iter()
        .find(|row| row["en"] == "S_Shake")
        .unwrap();
    assert_eq!(shake["zh"], "S_震动");
    let glow = view["rows"]
        .as_array()
        .unwrap()
        .iter()
        .find(|row| row["en"] == "S_Glow")
        .unwrap();
    assert_eq!(glow["zh"], "");
}
