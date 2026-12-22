use std::{env, fs, path::Path};

fn main() {
    let manifest = Path::new(env!("CARGO_MANIFEST_DIR"));
    let source = manifest.join("../../../runtime/param_draw_hook.py");
    println!("cargo:rerun-if-changed={}", source.display());
    let text = fs::read_to_string(&source).expect("read runtime/param_draw_hook.py");
    let marker = "JS = r\"\"\"";
    let start = text.find(marker).expect("JS raw string start") + marker.len();
    let end = text[start..].find("\"\"\"").expect("JS raw string end") + start;
    let js = &text[start..end];
    assert!(
        js.contains("__MAP__"),
        "extracted JS is missing placeholders"
    );
    let out = Path::new(&env::var("OUT_DIR").expect("OUT_DIR")).join("param_draw_hook.js");
    fs::write(out, js).expect("write extracted JS");
}
