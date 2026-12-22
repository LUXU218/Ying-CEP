//! 自动翻译和手动写入必须使用同一套占位符与换行规则。
use regex::Regex;
use std::sync::LazyLock;

pub const MAX_TEXT: usize = 12_000;

static PLACEHOLDERS: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"\$\{[^{}\r\n]+\}|\{[A-Za-z_][\w.:-]*\}|%(?:\d+\$)?[sdif]|%\d+|\\[nrt]").unwrap()
});
static WHITESPACE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\r\n|\r|\n|\t").unwrap());

pub fn validate_panel_label(source: &str, translation: &str) -> Result<(), &'static str> {
    if translation.trim().is_empty()
        || translation.chars().count() > MAX_TEXT
        || translation.contains('\0') {
        return Err("界面译文为空、过长或含非法字符");
    }
    fn match_tokens(text: &str) -> Vec<&str> {
        let mut tokens = PLACEHOLDERS.find_iter(text).map(|m| m.as_str()).collect::<Vec<_>>();
        tokens.sort_unstable();
        tokens
    }
    if match_tokens(source) != match_tokens(translation) {
        return Err("译文占位符或转义不一致");
    }
    if WHITESPACE.find_iter(source).map(|item| item.as_str())
        .ne(WHITESPACE.find_iter(translation).map(|item| item.as_str())) {
        return Err("译文换行或制表符不一致");
    }
    Ok(())
}
