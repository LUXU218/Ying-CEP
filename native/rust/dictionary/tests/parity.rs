use aelocalizer_dictionary::{
    AutoKind, AutoRow, DictStore, Layer, LegacyKeys, PackBuildOptions, build_pack,
    load_legacy_layer, read_legacy_dict, read_pack, write_legacy_dat,
};
use serde_json::{Value, json};
use std::{
    collections::BTreeMap,
    fs,
    io::{Cursor, Read, Write},
    path::Path,
};

const BASELINE_PACK: &[u8] = include_bytes!("fixtures/baseline.aeloc");
const BASELINE_STORE: &[u8] = include_bytes!("fixtures/baseline-store.json");

fn workspace_temp() -> tempfile::TempDir {
    tempfile::tempdir_in(env!("CARGO_MANIFEST_DIR")).unwrap()
}

#[test]
fn baseline_signed_pack_preview_and_layer_order() {
    let mut store = DictStore::default();
    store.set_builtin(BTreeMap::from([("Glow".into(), "灯光".into())]));
    store.upsert_user("Blur", "锁定模糊", Some(true));

    let preview = store.preview_import(BASELINE_PACK).unwrap();
    assert_eq!(preview.verify_msg, "签名有效");
    assert!(preview.verify_ok);
    assert_eq!(preview.blocked, ["Blur"]);
    assert_eq!(preview.new, ["Emoji"]);
    assert_eq!(
        preview.overwrite_user,
        [("Glow".into(), "灯光".into(), "发光".into())]
    );
    assert_eq!(store.lookup("Glow").unwrap().zh, "灯光");

    let imported = store.import_pack(BASELINE_PACK, true).unwrap();
    assert_eq!(imported.glossary, 1);
    assert_eq!(store.lookup("Glow").unwrap().layer, Layer::Pack);
    assert_eq!(store.lookup("Blur").unwrap().layer, Layer::UserLocked);

    let later_pack = build_pack(
        &PackBuildOptions {
            pack_id: "later".into(),
            ..PackBuildOptions::default()
        },
        &json!({"Glow": {"zh": "别名", "priority": -100}})
            .as_object()
            .unwrap()
            .clone(),
    )
    .unwrap();
    store.import_pack(&later_pack, true).unwrap();
    assert_eq!(store.lookup("Glow").unwrap().zh, "别名");
    store.import_pack(BASELINE_PACK, true).unwrap();
    assert_eq!(store.lookup("Glow").unwrap().zh, "发光");
    assert_eq!(store.packs().count(), 2);
    store.set_pack_enabled("com.example.baseline", false);
    assert_eq!(store.lookup("Glow").unwrap().zh, "别名");
    store.upsert_user("Blur", "模糊", Some(false));
    assert_eq!(store.lookup("Blur").unwrap().layer, Layer::User);
}

#[test]
fn snapshot_legacy_rewrite_preserves_current_scoped_data() {
    let temp = workspace_temp();
    let path = temp.path().join("dictionary.json");
    fs::write(&path, BASELINE_STORE).unwrap();
    let mut store = DictStore::load(&path).unwrap();
    assert!(temp.path().join("dictionary-state.json").is_file());
    assert_eq!(store.lookup("Blur").unwrap().zh, "锁定模糊");
    let batch = store
        .save_auto_batch(
            &path,
            [AutoRow::new(
                AutoKind::Param,
                "Effect",
                "Radius",
                "Size",
                "尺寸",
            )],
            "当前合成",
        )
        .unwrap()
        .unwrap();
    let key = "param\u{1f}Effect\u{1f}Radius\u{1f}Size";
    assert!(store.edit_auto_scope(&path, key, "大小").unwrap());
    let mut old: Value = serde_json::from_slice(BASELINE_STORE).unwrap();
    let old = old.as_object_mut().unwrap();
    old.retain(|key, _| {
        matches!(
            key.as_str(),
            "schema" | "builtin" | "user" | "user_locked" | "packs"
        )
    });
    old.insert("user_locked".into(), json!({"Blur": "新的锁定模糊"}));
    fs::write(&path, serde_json::to_vec(old).unwrap()).unwrap();

    let mut restored = DictStore::load(&path).unwrap();
    assert_eq!(restored.lookup("Blur").unwrap().zh, "新的锁定模糊");
    assert_eq!(restored.auto_param_entries().get(key).unwrap(), "大小");
    assert!(restored.lookup("Size").is_none());
    assert_eq!(restored.undo_auto_batch(&path, &batch.id).unwrap(), 0);
    let restored = DictStore::load(&path).unwrap();
    assert_eq!(restored.auto_param_entries().get(key).unwrap(), "大小");
    assert!(restored.auto_history().is_empty());
    assert_eq!(
        restored.snapshot().unwrap()["packs"][0]["data"]["Emoji"]["note"],
        Value::Null
    );
}

#[test]
fn interrupted_projection_is_recovered_from_committed_state() {
    let temp = workspace_temp();
    let path = temp.path().join("store.json");
    let mut store = DictStore::load(&path).unwrap();
    store.upsert_user("A", "原词条", None);
    store.save(&path).unwrap();
    let old_projection = fs::read(&path).unwrap();
    store.upsert_user("B", "新词条", None);
    store.save(&path).unwrap();
    fs::write(&path, old_projection).unwrap();
    assert_eq!(
        DictStore::load(&path).unwrap().lookup("B").unwrap().zh,
        "新词条"
    );
    let current: Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
    assert_eq!(current["user"]["B"], "新词条");
}

#[test]
fn clear_and_undo_merge_new_entries_after_reopen() {
    let temp = workspace_temp();
    let path = temp.path().join("store.json");
    let legacy_undo = temp.path().join("dictionary-clear-undo.json");
    let mut store = DictStore::load(&path).unwrap();
    store.upsert_user("A", "原词条", Some(true));
    store.upsert_user("B", "恢复词条", Some(true));
    let popup = ("Glow\u{1f}Mode\u{1f}Union".into(), "合并".into());
    store
        .clear(&path, Some(BTreeMap::from([popup.clone()])))
        .unwrap();
    let mut store = DictStore::load(&path).unwrap();
    assert!(!store.include_packaged_effect_names());
    assert!(store.clear_undo_available(&legacy_undo));
    store.upsert_user("A", "新词条", Some(true));
    store.undo_clear(&path, &legacy_undo, None).unwrap();
    let store = DictStore::load(&path).unwrap();
    assert_eq!(store.lookup("A").unwrap().zh, "新词条");
    assert_eq!(store.lookup("B").unwrap().zh, "恢复词条");
    assert_eq!(
        store.scoped_popup_overrides().unwrap().get(&popup.0),
        Some(&popup.1)
    );
    assert!(!store.clear_undo_available(&legacy_undo));
}

#[test]
fn baseline_legacy_variants_and_rust_legacy_writer() {
    let expected = BTreeMap::from([
        ("Blur".into(), "模糊".into()),
        ("Glow".into(), "光晕".into()),
        ("Emoji".into(), "🦉".into()),
    ]);
    let fixtures = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures");
    let keys = LegacyKeys::new(None, Some(std::array::from_fn(|i| i as u8)));
    for name in ["baseline-counter", "baseline-lxdc2", "baseline-lxae2"] {
        assert_eq!(load_legacy_layer(&fixtures, name, &keys).unwrap(), expected);
    }
    let temp = workspace_temp();
    let path = temp.path().join("generated.dat");
    assert!(write_legacy_dat(&path, &expected, &keys).unwrap() > 1);
    assert_eq!(read_legacy_dict(&path, &keys).unwrap(), expected);
}

#[test]
fn exported_backup_contains_only_effective_entries() {
    let mut store = DictStore::default();
    store.upsert_user("Glow", "发光", None);
    let pack = read_pack(&store.export_resolved("2026.11.29").unwrap()).unwrap();
    assert_eq!(pack.verification().unwrap(), "未签名");
    assert_eq!(
        pack.entries["Glow"],
        json!({"zh": "发光", "priority": 50, "note": "来源:user"})
    );
}

fn edit_archive(data: &[u8], target: &str, edit: impl Fn(&mut Value)) -> Vec<u8> {
    let mut zip = zip::ZipArchive::new(Cursor::new(data)).unwrap();
    let mut output = zip::ZipWriter::new(Cursor::new(Vec::new()));
    for index in 0..zip.len() {
        let mut file = zip.by_index(index).unwrap();
        let mut bytes = Vec::new();
        file.read_to_end(&mut bytes).unwrap();
        if file.name() == target {
            let mut obj: Value = serde_json::from_slice(&bytes).unwrap();
            edit(&mut obj);
            bytes = serde_json::to_vec_pretty(&obj).unwrap();
        }
        output
            .start_file(file.name(), zip::write::SimpleFileOptions::default())
            .unwrap();
        output.write_all(&bytes).unwrap();
    }
    output.finish().unwrap().into_inner()
}

#[test]
fn import_rejects_tampering_missing_hashes_and_empty_signatures() {
    let cases = [
        (
            edit_archive(BASELINE_PACK, "dict.json", |dict| {
                dict["entries"]["Glow"]["zh"] = json!("坏词")
            }),
            "dict.json 校验失败",
        ),
        (
            edit_archive(BASELINE_PACK, "manifest.json", |manifest| {
                manifest["files"]
                    .as_object_mut()
                    .unwrap()
                    .shift_remove("dict.json");
            }),
            "缺少 dict.json",
        ),
        (
            edit_archive(BASELINE_PACK, "manifest.json", |manifest| {
                manifest["files"]
                    .as_object_mut()
                    .unwrap()
                    .shift_remove("glossary.json");
            }),
            "缺少 glossary.json",
        ),
        (
            edit_archive(BASELINE_PACK, "manifest.json", |manifest| {
                manifest["signature"] = json!({})
            }),
            "签名校验失败",
        ),
        (
            edit_archive(BASELINE_PACK, "manifest.json", |manifest| {
                manifest["name"] = json!("改名")
            }),
            "签名校验失败",
        ),
    ];
    let mut store = DictStore::default();
    store.import_pack(BASELINE_PACK, true).unwrap();
    let before = store.snapshot().unwrap();
    for (bytes, expected) in cases {
        let preview = store.preview_import(&bytes).unwrap();
        assert!(!preview.verify_ok);
        assert!(
            preview.verify_msg.contains(expected),
            "{}",
            preview.verify_msg
        );
        assert!(preview.new.is_empty());
        assert!(
            store
                .import_pack(&bytes, true)
                .unwrap_err()
                .to_string()
                .contains(expected)
        );
        assert_eq!(store.snapshot().unwrap(), before);
    }
}

#[test]
fn stale_reader_cannot_overwrite_a_committed_dictionary() {
    let temp = workspace_temp();
    let path = temp.path().join("store.json");
    let mut first = DictStore::load(&path).unwrap();
    first.upsert_user("Old", "旧词", None);
    first.save(&path).unwrap();
    let mut stale = DictStore::load(&path).unwrap();
    first.upsert_user("New", "新词", None);
    first.save(&path).unwrap();
    assert!(matches!(
        stale.clear(&path, None),
        Err(aelocalizer_dictionary::Error::ConcurrentUpdate)
    ));
    assert_eq!(stale.lookup("Old").unwrap().zh, "旧词");
    assert!(DictStore::load(&path).unwrap().lookup("New").is_some());
}

#[cfg(windows)]
#[test]
fn windows_projection_sharing_violation_leaves_authoritative_commit() {
    use std::os::windows::fs::OpenOptionsExt;
    let temp = workspace_temp();
    let path = temp.path().join("store.json");
    let mut store = DictStore::load(&path).unwrap();
    store.upsert_user("Old", "旧词", None);
    assert!(store.save(&path).unwrap());
    let projection = fs::read(&path).unwrap();
    // FILE_SHARE_READ | FILE_SHARE_WRITE lets other processes read but blocks replacement.
    let reader = fs::OpenOptions::new()
        .read(true)
        .share_mode(3)
        .open(&path)
        .unwrap();
    store.upsert_user("New", "新词", None);
    assert!(!store.save(&path).unwrap());
    assert_eq!(fs::read(&path).unwrap(), projection);
    drop(reader);
    assert_eq!(
        DictStore::load(&path).unwrap().lookup("New").unwrap().zh,
        "新词"
    );
    assert_ne!(fs::read(&path).unwrap(), projection);
}

#[test]
#[ignore = "requires a baseline Python interpreter with cryptography installed"]
fn python_baseline_reads_rust_pack_projection_state_and_dat() {
    let temp = workspace_temp();
    let root = temp.path();
    let store_path = root.join("store.json");
    fs::write(&store_path, BASELINE_STORE).unwrap();
    let mut store = DictStore::load(&store_path).unwrap();
    store.upsert_user("New", "新词", None);
    store.save(&store_path).unwrap();

    let entries = json!({"Example": {"zh": "示例", "extra": {"small": 1e-7, "large": 1e16}}});
    let pack = build_pack(
        &PackBuildOptions {
            pack_id: "interop".into(),
            signing_key: Some(std::array::from_fn(|i| i as u8)),
            readme: "Synthetic fixture".into(),
            ..PackBuildOptions::default()
        },
        entries.as_object().unwrap(),
    )
    .unwrap();
    aelocalizer_dictionary::write_pack(&root.join("rust.aeloc"), &pack).unwrap();
    write_legacy_dat(
        &root.join("rust.dat"),
        &BTreeMap::from([("New".into(), "新词".into())]),
        &LegacyKeys::default(),
    )
    .unwrap();

    let python = std::env::var_os("AELOC_PARITY_PYTHON")
        .expect("set AELOC_PARITY_PYTHON to a Python executable");
    let project = Path::new(env!("CARGO_MANIFEST_DIR"))
        .ancestors()
        .nth(3)
        .unwrap();
    let output = std::process::Command::new(python)
        .current_dir(project)
        .env("PYTHONDONTWRITEBYTECODE", "1")
        .env_remove("AELOC_LEGACY_DICT_KEY")
        .arg("-c")
        .arg(
            r#"
from pathlib import Path
import json
import sys
from core.dictpack.pack import read_pack, verify_pack
from core.dictstore import DictStore
from core.legacy.reader import read_dict_file
root = Path(sys.argv[1])
pack = read_pack((root / 'rust.aeloc').read_bytes())
assert verify_pack(pack)[0], verify_pack(pack)
assert pack.entries['Example']['zh'] == '\u793a\u4f8b'
assert read_dict_file(root / 'rust.dat') == {'New': '\u65b0\u8bcd'}
assert DictStore.load(root / 'store.json').lookup('New').zh == '\u65b0\u8bcd'
assert json.loads((root / 'store.json').read_bytes())['user']['New'] == '\u65b0\u8bcd'
"#,
        )
        .arg(root)
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
}
