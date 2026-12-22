use std::{fs, path::Path};

use aelocalizer_core::inventory::{Inventory, NameOrigin, Plugin, group_plugins};
use serde_json::json;
use tempfile::tempdir;

fn plugin(path: &str) -> Plugin {
    Plugin::from_metadata(Path::new(path), &[])
}

#[test]
fn groups_keep_original_ids_and_pair_language_channels_on_restore() {
    let mut inventory = Inventory::from_plugins(
        "2024",
        Path::new("Q:/AE"),
        vec![
            plugin("Q:/Sapphire/S_Blur.aex"),
            plugin("Q:/Sapphire/S_Glow.aex"),
            plugin("Q:/Other/S_Blur.aex"),
            plugin("Q:/AE/Support Files/Plug-ins/Effects/Blur.aex"),
        ],
    );
    let data = tempdir().unwrap();
    let path = data.path().join("selection-2024.json");
    fs::write(
        &path,
        serde_json::to_vec(&json!({
            "schema": "aeloc-inventory/1", "groups": [
                {"id":"s", "selected":true, "channels":["effect","enum"]},
                {"id":"s_blur", "selected":true, "channels":[]},
                {"id":"blur", "selected":true},
            ]
        }))
        .unwrap(),
    )
    .unwrap();
    assert_eq!(inventory.restore_selection(&path), 3);
    let group = inventory
        .groups
        .iter()
        .find(|group| group.id == "s")
        .unwrap();
    assert_eq!(group.files.len(), 2);
    assert!(group.selected && group.channels.effect && !group.channels.language);
    let group = inventory
        .groups
        .iter()
        .find(|group| group.id == "s_blur")
        .unwrap();
    assert!(!group.channels.effect && !group.channels.language);
    let group = inventory
        .groups
        .iter()
        .find(|group| group.id == "blur")
        .unwrap();
    assert!(group.builtin_adobe() && group.channels.language);
    inventory.save_selection(&path).unwrap();
    let saved: serde_json::Value = serde_json::from_slice(&fs::read(path).unwrap()).unwrap();
    assert_eq!(saved["schema"], "aeloc-inventory/1");
}

#[test]
fn decodes_gbk_and_reports_a_real_pipl_name() {
    let bytes = [
        b'M', b'I', b'B', b'8', b'e', b'm', b'a', b'n', 0, 0, 0, 0, 4, 0, 0, 0, 4, 0xcd, 0xb6,
        0xd3, 0xb0,
    ];
    let plugin = Plugin::from_metadata(Path::new("Q:/Sapphire/S_Shadow.aex"), &bytes);
    assert_eq!(plugin.display_name, "投影");
    assert_eq!(plugin.name_origin, NameOrigin::Pipl);
    assert_eq!(group_plugins(vec![plugin])[0].file_count(), 1);
}
