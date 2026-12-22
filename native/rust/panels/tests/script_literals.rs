use aelocalizer_core::panel_labels::{Translations, script_ui_labels, translate_script_ui};

#[test]
fn script_logic_comments_and_regex_literals_are_not_display_text() {
    let source = r#"var w = new Window('palette', 'Title');
var unique = 'Confirm', shared = 'Apply';
var flag = /w.add\('button', undefined, 'Apply'\)/g;
// w.add('button', undefined, 'Confirm');
w.add('button', undefined, unique);
w.add('button', undefined, shared);
run(shared);
run(argument = 'Apply', 42);
w.add('button', undefined, argument);
other.w.add('button', undefined, 'Apply');
w.add('button', undefined, 'Apply' + shared);"#;
    let words = Translations::from([("Apply".into(), "应用".into()), ("Confirm".into(), "确定".into())]);
    let output = translate_script_ui(source, &words).unwrap();
    assert_eq!(output, source.replacen("'Confirm'", r"'\u786e\u5b9a'", 1));
}

#[test]
fn nested_labels_keep_surrogate_pairs_and_adjacent_escapes() {
    let source = r#"var w = new Window("dialog", "面板"); w.add("group\x20{id:'\ud83d\ude00',text:'Apply',helpTip:'More',alignment:'\x6ceft'}");"#;
    let words = Translations::from([("Apply".into(), "应用".into()), ("More".into(), "更多".into())]);
    let (sites, resources, _) = script_ui_labels(source).unwrap();
    assert_eq!(resources.len(), 1);
    for (start, end, label, _, _, id) in sites {
        let resource = &resources[id.unwrap()].2;
        assert_eq!(resource.chars().skip(start).take(end - start).collect::<String>(), format!("'{label}'"));
    }
    let expected = source.replace("'Apply'", r"'\u5e94\u7528'").replace("'More'", r"'\u66f4\u591a'");
    assert_eq!(translate_script_ui(source, &words).unwrap(), expected);
}

#[test]
fn unsafe_dynamic_sources_are_left_untouched_or_rejected() {
    let words = Translations::from([("Apply".into(), "应用".into())]);
    for tail in ["run(b.text);", "run(b['text']);", "run(b);"] {
        let source = format!("var w = new Window('dialog', 'Demo'); var b = w.add('button', null, 'Apply'); {tail}");
        assert_eq!(translate_script_ui(&source, &words).unwrap(), source);
    }
    for source in ["#include 'external.jsx'", "eval('run()')", "var s = 'bad", "w.add(("] {
        assert!(translate_script_ui(source, &words).is_err());
    }
}

#[test]
fn jsx_assignment_result_and_shadowed_constructors_are_not_labels() {
    let words = Translations::from([("Run".into(), "运行".into())]);
    for source in [
        "var w = new Window('dialog', 'Demo'); var cmd = w.text = 'Run'; execute(cmd);",
        "var w = new Window('dialog', 'Demo'); function cmd() { return w.text = 'Run'; }",
        "function Window(type, cmd) { execute(cmd); } new Window('dialog', 'Run');",
        "function build(Window) { var w = new Window('dialog', 'Run'); }",
        "Window.prototype.add = run; var w = new Window('dialog', 'Demo'); w.add('button', null, 'Run');",
    ] {
        assert_eq!(translate_script_ui(source, &words).unwrap(), source);
    }
    let direct = "var w = new Window('dialog', 'Demo'); if (ready) w.text = 'Run';";
    assert_eq!(translate_script_ui(direct, &words).unwrap(), direct.replace("'Run'", r"'\u8fd0\u884c'"));
}
