//! Static labels in ScriptUI source and JavaScript referenced by CEP pages.

mod jsx;

pub use jsx::quote as quote_script_string;

use std::collections::BTreeMap;

const MAX_FILE: usize = 8 * 1024 * 1024;
pub type Translations = BTreeMap<String, String>;
pub type Label = (String, &'static str, usize);
pub type ScriptSite = (usize, usize, String, &'static str, Option<String>, Option<usize>);
pub type Resource = (usize, usize, String);
pub type ScriptLabels = (Vec<ScriptSite>, Vec<Resource>, Vec<String>);
pub type Result<T> = std::result::Result<T, Error>;

#[derive(Debug)]
pub enum Error {
    Invalid(String),
}

impl std::fmt::Display for Error {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        let Error::Invalid(message) = self;
        formatter.write_str(message)
    }
}

fn fail<T>(detail: impl Into<String>) -> Result<T> {
    Err(Error::Invalid(detail.into()))
}

fn character_offsets(text: &str, positions: &mut BTreeMap<usize, usize>) {
    let mut previous = 0;
    let mut count = 0;
    for (&offset, position) in positions {
        count += text[previous..offset].chars().count();
        *position = count;
        previous = offset;
    }
}

pub fn script_ui_labels(source: &str) -> Result<ScriptLabels> {
    let (sites, warnings) = jsx::analyse(source)?;
    // 缓存使用 Python 字符下标。资源内的标签按原文顺序连续出现，单独累计其字符偏移。
    let mut positions = BTreeMap::new();
    for site in &sites {
        let span = site.outer.as_ref().map_or(&site.span, |(span, _)| span);
        positions.insert(span.start, 0);
        positions.insert(span.end, 0);
    }
    character_offsets(source, &mut positions);

    let mut literals = Vec::new();
    let mut previous = None;
    let mut cursor = 0;
    let mut chars = 0;
    let mut labels = Vec::with_capacity(sites.len());
    for site in sites {
        let (start, end, resource) = if let Some((outer, text)) = site.outer {
            if previous != Some(outer.start) {
                literals.push((positions[&outer.start], positions[&outer.end], text.to_string()));
                previous = Some(outer.start);
                cursor = 0;
                chars = 0;
            }
            let start = chars + text[cursor..site.span.start].chars().count();
            cursor = site.span.end;
            chars = start + text[site.span].chars().count();
            (start, chars, Some(literals.len() - 1))
        } else {
            (positions[&site.span.start], positions[&site.span.end], None)
        };
        labels.push((start, end, site.text, site.kind, site.control, resource));
    }
    Ok((labels, literals, warnings))
}

/// 面板扫描仅需要词条和行号，直接消费解析结果，避免为每个字符换算偏移量。
pub fn script_ui_terms(source: &str) -> Result<(impl Iterator<Item = Label>, Vec<String>)> {
    let (sites, warnings) = jsx::analyse(source)?;
    let lines = jsx::Lines::new(source);
    let terms = sites.into_iter().map(move |site| {
        let line = lines.number(site.start());
        (site.text, site.kind, line)
    });
    Ok((terms, warnings))
}

pub fn translate_script_ui(source: &str, words: &Translations) -> Result<String> {
    let (sites, _) = jsx::analyse(source)?;
    jsx::apply(source, &sites, words)
}

// 属性赋值可以换行。缓存的标签索引记录属性名行号，面板的来源链接指向字符串行。
pub fn cep_script_labels(source: &str) -> Vec<Label> {
    cep_labels(source, 0).collect()
}

pub fn cep_literal_labels(source: &str) -> impl Iterator<Item = Label> {
    cep_labels(source, 2)
}

fn cep_labels(source: &str, line_group: usize) -> impl Iterator<Item = Label> {
    let lines = jsx::Lines::new(source);
    jsx::JS_LABEL.captures_iter(source)
        .filter_map(move |capture| {
            let raw = capture.get(2)?;
            let text = jsx::unquote(raw.as_str()).ok()?;
            let kind = match &capture[1] {
                "tooltip" | "helpTip" | "title" => "tip",
                _ => "text",
            };
            Some((text.into_owned(), kind, lines.number(capture.get(line_group)?.start())))
        })
}
