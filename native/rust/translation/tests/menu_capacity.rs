use aelocalizer_translation::{AutoTerm, MenuDefinition, unfit_automatic_menu_terms};
use std::collections::BTreeMap;

#[test]
fn menu_edits_use_scope_and_reserve_separator_and_nul_bytes() {
    let menu = MenuDefinition {
        effect: "FX".into(), parameter: "Mode".into(), encoding: "gbk".into(),
        options: vec!["On".into(), "Off".into()], capacity: 6, display_only: false, contextual: true,
    };
    let term = AutoTerm {
        kind: "enum".into(), effect: "FX".into(), parameter: "Mode".into(), en: "On".into(),
        ..Default::default()
    };
    let words = BTreeMap::from([("On".into(), "开".into()), ("Off".into(), "关".into())]);
    assert!(menu.fits(&words));
    let updates = [(term.clone(), "开启".into())];
    let unfit = unfit_automatic_menu_terms(&[menu], &updates, &words);
    assert_eq!(unfit, [&term]);
    assert_eq!(words["On"], "开");
}

#[test]
fn overflow_is_limited_to_the_edited_menu_even_for_repeated_names() {
    let menu = MenuDefinition {
        effect: "A".into(), parameter: "Mode".into(), encoding: "utf8".into(),
        options: vec![" On ".into()], capacity: 4, display_only: false, contextual: true,
    };
    let other = MenuDefinition { effect: "B".into(), ..menu.clone() };
    let term = AutoTerm {
        kind: "enum".into(), effect: "A".into(), parameter: "Mode".into(), en: "On".into(),
        ..Default::default()
    };
    let repeated = AutoTerm { effect: "B".into(), ..term.clone() };
    let edits = [(repeated, "开".into()), (term.clone(), "开启".into())];
    assert_eq!(unfit_automatic_menu_terms(&[menu, other], &edits, &BTreeMap::new()), [&term]);
}
