use std::collections::HashMap;
use std::sync::LazyLock;

use encoding_rs::GBK;
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::{Glossary, TermContexts, strip_code_fence};

static COMPACT_SOURCE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[A-Za-z][a-z]{1,20}\z").unwrap());
const VENDOR_PREFIXES: &[&str] = &[
    "Boris Continuum Complete ", "VideoCopilot ", "Sapphire_", "Sapphire ", "Boris FX ",
    "BCC+", "BCC ", "CC ", "S_",
];

const REDUCTIONS: &[(&str, &str)] = &[
    ("不透明度", "透明"),
    ("不透明", "透明"),
    ("透明度", "透明"),
    ("偏移量", "偏移"),
    ("模糊量", "模糊"),
    ("显示量", "显示"),
    ("调整", ""),
    ("大小", ""),
    ("尺寸", ""),
    ("数量", "数"),
    ("的", ""),
];

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum World {
    Ansi,
    Utf8,
}

impl World {
    fn name(self) -> &'static str {
        match self {
            Self::Ansi => "ansi",
            Self::Utf8 => "utf8",
        }
    }

    pub(crate) fn byte_len(self, text: &str) -> Option<usize> {
        match self {
            Self::Ansi => gbk_len(text),
            Self::Utf8 => Some(text.len()),
        }
    }
}

#[derive(Clone, Copy, Debug, Default, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum GateStatus {
    #[default]
    Ok,
    Shortened,
    Rejected,
    Untranslated,
    GlossaryFixed,
}

impl GateStatus {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Ok => "ok",
            Self::Shortened => "shortened",
            Self::Rejected => "rejected",
            Self::Untranslated => "untranslated",
            Self::GlossaryFixed => "glossary_fixed",
        }
    }
}

#[derive(Clone, Debug, Default, Deserialize, Serialize, PartialEq, Eq)]
pub struct RawEntry {
    pub en: String,
    pub zh: String,
}

impl RawEntry {
    pub fn new(en: impl Into<String>, zh: impl Into<String>) -> Self {
        Self { en: en.into(), zh: zh.into() }
    }
}

#[derive(Clone, Debug, Default, Deserialize, Serialize, PartialEq, Eq)]
pub struct DraftEntry {
    pub en: String,
    pub zh: String,
    pub status: GateStatus,
    pub reason: String,
    pub used_zh: String,
    pub source_en: String,
}

impl DraftEntry {
    pub fn accepted(&self) -> bool {
        matches!(self.status, GateStatus::Ok | GateStatus::Shortened | GateStatus::GlossaryFixed)
    }
}

#[derive(Clone, Debug, Default, Deserialize, Serialize, PartialEq, Eq)]
pub struct GateReport {
    pub total: usize,
    pub ok: usize,
    pub shortened: usize,
    pub glossary_fixed: usize,
    pub untranslated: usize,
    pub rejected: usize,
    pub entries: Vec<DraftEntry>,
    pub parse_error: String,
}

impl GateReport {
    pub fn accepted(&self) -> impl Iterator<Item = &DraftEntry> {
        self.entries.iter().filter(|entry| entry.accepted())
    }

    pub fn summary(&self) -> String {
        format!(
            "通过 {} · 缩短 {} · 术语修正 {} · 未译 {} · 拒绝 {}",
            self.ok, self.shortened, self.glossary_fixed, self.untranslated, self.rejected
        )
    }
}

fn truthy(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Bool(flag) => *flag,
        Value::String(text) => !text.is_empty(),
        Value::Number(number) => number.as_f64().is_some_and(|n| n != 0.0),
        Value::Array(rows) => !rows.is_empty(),
        Value::Object(rows) => !rows.is_empty(),
    }
}

fn alternative<'a>(row: &'a Value, keys: [&str; 3]) -> Option<&'a str> {
    for key in &keys[..2] {
        if truthy(&row[*key]) {
            return row[*key].as_str();
        }
    }
    row[keys[2]].as_str()
}

pub fn parse_response(text: &str) -> Result<Vec<RawEntry>, &'static str> {
    let text = strip_code_fence(text);
    let spans = [('[', ']'), ('{', '}')].into_iter()
        .filter_map(|(open, close)| {
            let (start, end) = (text.find(open)?, text.rfind(close)?);
            (start < end).then(|| &text[start..=end])
        });

    for candidate in std::iter::once(text.as_str()).chain(spans) {
        let Ok(value) = serde_json::from_str::<Value>(candidate) else {
            continue;
        };
        let rows = match &value {
            Value::Array(rows) => rows.as_slice(),
            Value::Object(row) => match row.get("entries").and_then(Value::as_array) {
                Some(rows) => rows,
                None if row.contains_key("en") && row.contains_key("zh") => {
                    std::slice::from_ref(&value)
                }
                None => continue,
            },
            _ => continue,
        };
        let entries = rows.iter()
            .filter_map(|row| {
                let en = alternative(row, ["en", "english", "source"])?;
                let zh = alternative(row, ["zh", "chinese", "target"])?;
                (!en.is_empty()).then(|| RawEntry::new(en, zh))
            })
            .collect::<Vec<_>>();
        if !entries.is_empty() {
            return Ok(entries);
        }
    }
    Err("无法从模型输出里解析出 JSON 数组")
}

pub fn was_historical_translation(en: &str, zh: &str) -> bool {
    let historical = match en {
        "Right" => "正确",
        "Highlights" => "重点说明",
        "Fog Color" => "牙齿颜色",
        "Spacing" => "空格",
        "Quality" => "质量",
        "Points" => "要点",
        "Glow" => "发光",
        "Glow Color" => "发光颜色",
        "Glow Width" => "发光宽度",
        "Size" => "字数",
        "Ambient" => "周围",
        "Occlusion" => "遮蔽",
        "Specular" => "镜像",
        "Velocity" => "速率",
        "Blur Res" => "模糊品质",
        "Shutter Duration" => "拖尾长度",
        "NR Color Strength" | "NR Passes" | "NR Style" => "降噪",
        "Force Scene Reset" => "强制",
        "Last parameter" => "末个 parameter",
        "Upsampling Method" => "Upsampling 方法",
        "Ease In" => "Ease 入",
        "Ease Out" => "Ease 出",
        "Wrap X" => "X 环绕",
        "Wrap Y" => "Y 环绕",
        _ => return false,
    };
    zh == historical
}

fn blacklisted(en: &str, zh: &str) -> bool {
    matches!(en, "Fog Color" | "Ease In" | "Ease Out") && was_historical_translation(en, zh)
}

fn option_list_error(en: &str, zh: &str) -> Option<String> {
    if !en.contains('|') && !zh.contains('|') {
        return None;
    }
    let original = en.split('|').map(str::trim).collect::<Vec<_>>();
    let translated = zh.split('|').map(str::trim).collect::<Vec<_>>();
    if original.len() != translated.len() {
        return Some("下拉选项数与原文不一致".into());
    }
    let contains = |word| original.iter().any(|s| s.eq_ignore_ascii_case(word));
    let direction = contains("left") && contains("right");
    for (source, target) in original.into_iter().zip(translated) {
        if source.is_empty() != target.is_empty() {
            return Some("下拉空项的位置与原文不一致".into());
        }
        let word = source.to_lowercase();
        let translatable = matches!(word.as_str(),
            "off" | "on" | "none" | "normal" | "lighten" | "darken" | "multiply"
            | "screen" | "difference" | "add" | "subtract" | "overlay");
        if (translatable && word == target.to_lowercase())
            || blacklisted(source, target)
            || (direction && word == "right" && target == "正确") {
            return Some(format!("下拉选项「{source}」未完整翻译"));
        }
    }
    None
}

pub(crate) fn is_cjk(ch: char) -> bool {
    matches!(ch, '\u{3400}'..='\u{9fff}')
}

fn encoding_error(zh: &str) -> Option<&'static str> {
    if zh.is_empty() {
        return Some("空译名");
    }
    if zh.chars().any(
        |ch| matches!(ch, '\0'..='\u{8}' | '\u{b}' | '\u{c}' | '\u{e}'..='\u{1f}' | '\u{fffd}'),
    ) {
        return Some("含控制字符或替换字符 U+FFFD");
    }
    if zh.chars().any(|ch| matches!(ch, '\u{1f000}'..='\u{1faff}' | '\u{2600}'..='\u{27bf}')) {
        return Some("含 emoji");
    }
    if zh.chars().count() > 200 {
        return Some("译名过长（>200 字符）");
    }
    None
}

fn single_char_enums(en: &str) -> Option<&'static str> {
    Some(match en {
        "no" => "无否",
        "yes" => "是",
        "none" => "无空",
        "off" => "关",
        "on" => "开",
        "low" => "低",
        "medium" => "中",
        "high" => "高",
        "left" => "左",
        "right" => "右",
        "points" => "点",
        _ => return None,
    })
}

fn python_repr(text: &str) -> String {
    let quote = if text.contains('\'') && !text.contains('"') {
        '"'
    } else {
        '\''
    };
    let mut result = String::from(quote);
    for ch in text.chars() {
        match ch {
            '\\' => result.push_str("\\\\"),
            '\t' => result.push_str("\\t"),
            '\r' => result.push_str("\\r"),
            '\n' => result.push_str("\\n"),
            ch if ch == quote => {
                result.push('\\');
                result.push(ch);
            }
            ch if ch.is_control() => result.push_str(&format!("\\x{:02x}", u32::from(ch))),
            _ => result.push(ch),
        }
    }
    result.push(quote);
    result
}

fn short_error(en: &str, zh: &str, kind: &str, identified: bool) -> Option<String> {
    let count = zh.chars().count();
    let short = || format!("译文过短（{}）", python_repr(zh));
    if zh.chars().any(is_cjk) {
        let known = single_char_enums(&en.trim().to_lowercase());
        let compact = identified
            && matches!(kind, "param" | "enum")
            && known.is_none()
            && COMPACT_SOURCE.is_match(en.trim());
        let valid_option = kind == "enum" && known.is_some_and(|options| options.contains(zh));
        return (count == 1 && !compact && !valid_option).then(short);
    }
    if count < 3 {
        return Some(short());
    }
    let upper = zh.to_uppercase();
    if VENDOR_PREFIXES.iter().any(|prefix| upper == prefix.trim().to_ascii_uppercase()) {
        return Some(format!("译文只是厂商前缀（{}）", python_repr(zh)));
    }
    let source = en.to_lowercase();
    let search = zh.to_lowercase();
    if source.match_indices(&search).any(|(start, text)| {
        !source[..start].chars().next_back().is_some_and(|ch| ch.is_ascii_alphanumeric())
            && !source[start + text.len()..].chars().next().is_some_and(|ch| ch.is_ascii_alphanumeric())
    }) {
        return None;
    }
    if en.trim().starts_with(zh) && (count as f64) < en.trim().chars().count() as f64 * 0.6 {
        return Some(format!("译文只是英文前缀缩水（{}）", python_repr(zh)));
    }
    Some(format!("译文没有中文（{}）", python_repr(zh)))
}

fn add_vendor_prefix(en: &str, zh: &str) -> String {
    if let Some(prefix) = VENDOR_PREFIXES.iter().find(|&&p| en.starts_with(p))
        && !zh.is_empty() && !zh.to_uppercase().starts_with(&prefix.trim_end().to_ascii_uppercase()) {
        return format!("{prefix}{zh}");
    }
    zh.to_owned()
}

pub fn check_length(
    en: &str,
    zh: &str,
    world: World,
    slack: usize,
    allow_shrink: bool,
) -> (GateStatus, String, String) {
    check_capacity(zh, world, en.len().saturating_add(slack), allow_shrink)
}

pub fn check_capacity(
    zh: &str,
    world: World,
    available: usize,
    allow_shrink: bool,
) -> (GateStatus, String, String) {
    let Some(need) = world.byte_len(zh) else {
        return (
            GateStatus::Rejected,
            String::new(),
            format!("译名含 {} 无法表示的字符", world.name()),
        );
    };
    if need <= available {
        return (GateStatus::Ok, zh.into(), String::new());
    }
    if allow_shrink && let Some(fit) = longest_fitting(zh, world, available) {
        let reason = format!("{need} > {available}，缩短为「{fit}」");
        return (GateStatus::Shortened, fit, reason);
    }
    (GateStatus::Rejected, String::new(), format!("{need} > 可用 {available} 字节，且无可用短译"))
}

fn gbk_len(text: &str) -> Option<usize> {
    let (bytes, _, has_errors) = GBK.encode(text);
    if has_errors
        || text.chars().any(|ch| matches!(ch, '€' | '\u{e000}'..='\u{f8ff}')) {
        return None;
    }
    Some(bytes.len())
}

fn longest_fitting(original: &str, world: World, available: usize) -> Option<String> {
    let mut best: Option<(usize, String)> = None;
    let original_len = original.chars().count();
    let mut consider = |candidate: &str| {
        let candidate = candidate.trim();
        let count = candidate.chars().count();
        let junk = if candidate.is_ascii() {
            count < 3
                || (original.starts_with(candidate)
                    && (count as f64) < original_len as f64 * 0.6)
        } else {
            count < 2
        };
        if !junk
            && let Some(bytes) = world.byte_len(candidate).filter(|bytes| *bytes <= available)
            && best.as_ref().is_none_or(|(best, _)| bytes > *best) {
            best = Some((bytes, candidate.into()));
        }
    };
    consider(original);
    let prefix = VENDOR_PREFIXES.iter().copied().find(|&p| p != "BCC+" && original.starts_with(p))
        .unwrap_or("");
    let body = &original[prefix.len()..];
    let mut add = |suffix: &str| {
        let suffix = suffix.trim();
        if !suffix.is_empty() {
            consider(&format!("{prefix}{suffix}"));
        }
    };
    add(body);
    add(&body.replace(' ', ""));
    let mut base = body.to_owned();
    for (old, new) in REDUCTIONS {
        if base.contains(old) {
            base = base.replace(old, new);
            add(&base);
        }
    }
    for (index, _) in body.char_indices().rev().take(body.chars().count().saturating_sub(2)) {
        add(&body[..index]);
    }
    best.map(|(_, fit)| fit)
}

pub fn run_gates(
    items: &[RawEntry],
    world: Option<World>,
    glossary: &Glossary,
    slack: usize,
    contexts: &TermContexts,
) -> GateReport {
    evaluate(items.iter(), world, glossary, slack, contexts)
}

fn evaluate<'a>(
    items: impl Iterator<Item = &'a RawEntry>, world: Option<World>, glossary: &Glossary,
    slack: usize, contexts: &TermContexts,
) -> GateReport {
    let mut report = GateReport::default();
    for item in items {
        let en = &item.en;
        let original = item.zh.trim();
        let strict = glossary.get(en)
            .filter(|term| term.strict && !term.zh.is_empty() && term.zh != original);
        let zh = add_vendor_prefix(en, strict.map_or(original, |term| &term.zh));
        let (status, used_zh, reason) = validate(en, &zh, contexts.get(en), strict, world, slack);
        let entry = DraftEntry { en: en.clone(), source_en: en.clone(), zh, status, used_zh, reason };
        match entry.status {
            GateStatus::Ok => report.ok += 1,
            GateStatus::Shortened => report.shortened += 1,
            GateStatus::Untranslated => report.untranslated += 1,
            GateStatus::Rejected => report.rejected += 1,
            GateStatus::GlossaryFixed => report.glossary_fixed += 1,
        }
        report.entries.push(entry);
    }
    report.total = report.entries.len();
    report
}

fn validate(
    en: &str, zh: &str, context: Option<&crate::TermContext>, strict: Option<&crate::GlossaryTerm>,
    world: Option<World>, slack: usize,
) -> (GateStatus, String, String) {
    let reject = |reason| (GateStatus::Rejected, String::new(), reason);
    if let Some(error) = encoding_error(zh) {
        return reject(error.into());
    }
    if blacklisted(en, zh) {
        return reject(format!("译名和原文含义不符（{en}）"));
    }
    if en.trim().to_lowercase() == zh.trim().to_lowercase() {
        return (GateStatus::Untranslated, String::new(), "模型原样返回英文，未翻译".into());
    }
    let kind = context.map_or("", |c| c.kind.as_str());
    let identified = context.is_some_and(|c| !c.effect.is_empty() && !c.parameter.is_empty());
    let single_strict = strict.is_some() && zh.chars().count() == 1 && zh.chars().all(is_cjk);
    if !single_strict && let Some(error) = short_error(en, zh, kind, identified) {
        return reject(error);
    }
    if let Some(error) = option_list_error(en, zh) {
        return reject(error);
    }
    let (status, used, reason) = match world {
        Some(world) => check_length(en, zh, world, slack, true),
        None => (GateStatus::Ok, zh.into(), String::new()),
    };
    if status == GateStatus::Shortened && let Some(error) = option_list_error(en, &used) {
        return reject(error);
    }
    if status != GateStatus::Rejected && let Some(term) = strict {
        return (GateStatus::GlossaryFixed, used, format!("术语表要求「{}」", term.zh));
    }
    (status, used, reason)
}

pub fn gates_from_text(
    text: &str,
    world: Option<World>,
    glossary: &Glossary,
    slack: usize,
    expected: Option<&[String]>,
    contexts: &TermContexts,
) -> GateReport {
    let items = match parse_response(text) {
        Ok(items) => items,
        Err(error) => {
            return GateReport { parse_error: error.into(), ..GateReport::default() };
        }
    };
    let Some(expected) = expected else {
        return run_gates(&items, world, glossary, slack, contexts);
    };
    let mut by_name = HashMap::with_capacity(items.len());
    for item in &items {
        by_name.entry(item.en.as_str()).and_modify(|row| *row = None).or_insert(Some(item));
    }
    let unique = expected.iter().filter_map(|name| *by_name.get(name.as_str())?);
    evaluate(unique, world, glossary, slack, contexts)
}
