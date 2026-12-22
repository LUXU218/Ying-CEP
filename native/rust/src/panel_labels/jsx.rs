use super::{Error, Result, Translations, fail};
use regex::Regex;
use std::borrow::Cow;
use std::collections::{BTreeSet, HashMap, HashSet};
use std::ops::Range;
use std::sync::{Arc, LazyLock};

pub(crate) static JS_LABEL: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
    r#"\b(label|caption|tooltip|helpTip|placeholder|title|textContent|innerText)\s*[:=]\s*("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')"#
).unwrap()
});
static TOKENS: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
    r"^(?:[A-Za-z_$][\w$]*|\d+(?:\.\d+)?|===|!==|>>>|==|!=|=>|\+\+|--|&&|\|\||[+*/%<>=!&|^-]=|<<|>>|[\s\S])"
).unwrap()
});
static IDENTIFIER: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[A-Za-z_$][\w$]*$").unwrap());
static NUMBER: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^\d+(?:\.\d+)?$").unwrap());
static E4X: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^<\s*(?:/?[A-Za-z!]|>)").unwrap());
static INCLUDE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^#\s*include\b").unwrap());
static RESOURCE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)^\s*(?:group|panel|dialog|palette)\s*\{").unwrap());

pub(crate) struct Lines(Vec<usize>);

impl Lines {
    pub fn new(source: &str) -> Self {
        Self(memchr::memchr_iter(b'\n', source.as_bytes()).collect())
    }

    pub fn number(&self, position: usize) -> usize {
        self.0.partition_point(|&line| line < position) + 1
    }
}

fn syntax_error(source: &str, position: usize, message: &str) -> Error {
    let line = memchr::memchr_iter(b'\n', &source.as_bytes()[..position]).count() + 1;
    Error::Invalid(format!("{message}（第 {line} 行）"))
}

#[derive(Debug, PartialEq, Eq)]
enum TokenKind {
    Code,
    String,
    Regex,
    ControlClose,
}

#[derive(Debug)]
struct Token<'a> {
    text: Cow<'a, str>,
    span: Range<usize>,
    kind: TokenKind,
}

impl Token<'_> {
    fn code(&self, value: &str) -> bool {
        self.kind != TokenKind::String && self.text == value
    }
}

#[derive(PartialEq, Eq)]
enum Slash {
    Regex,
    Division,
    Ambiguous,
}

fn slash_kind(tokens: &[Token<'_>]) -> Slash {
    let Some(previous) = tokens.last() else {
        return Slash::Regex;
    };
    match previous.kind {
        TokenKind::String | TokenKind::Regex => return Slash::Division,
        TokenKind::ControlClose => return Slash::Regex,
        TokenKind::Code => {}
    }
    if tokens.iter().rev().nth(1).is_some_and(|t| t.code("break") || t.code("continue")) {
        return Slash::Ambiguous;
    }
    match previous.text.as_ref() {
        "}" | "break" | "continue" | "debugger" => Slash::Ambiguous,
        "return" | "throw" | "case" | "delete" | "void" | "typeof" | "new" | "in"
        | "instanceof" | "of" | "else" | "do" | "=" | "(" | "[" | "{" | "," | ":" | ";"
        | "?" | "!" | "~" | "+" | "-" | "*" | "%" | "&" | "|" | "^" | "<" | ">"
        | "==" | "===" | "!=" | "!==" | "&&" | "||" | "+=" | "-=" | "*=" | "/="
        | "%=" | "<=" | ">=" | "<<" | ">>" | ">>>" => Slash::Regex,
        ")" | "]" | "++" | "--" => Slash::Division,
        text if IDENTIFIER.is_match(text) || NUMBER.is_match(text) => Slash::Division,
        _ => Slash::Ambiguous,
    }
}

fn regex_end(source: &str, start: usize) -> Result<usize> {
    let mut chars = source[start + 1..].char_indices().peekable();
    let mut in_class = false;
    while let Some((offset, c)) = chars.next() {
        match c {
            '\r' | '\n' | '\u{2028}' | '\u{2029}' => break,
            '\\' => {
                if !chars.next()
                    .is_some_and(|(_, next)| !matches!(next, '\r' | '\n' | '\u{2028}' | '\u{2029}')) {
                    break;
                }
            }
            '[' => in_class = true,
            ']' => in_class = false,
            '/' if !in_class => {
                let begin = start + offset + 2;
                let mut end = begin;
                while let Some((_, flag)) = chars.next_if(|(_, c)| c.is_alphanumeric() || matches!(c, '_' | '$')) {
                    if !"gim".contains(flag) || source[begin..end].contains(flag) {
                        return Err(syntax_error(source, begin, "JSX 正则标志不支持或重复，未修改"));
                    }
                    end += 1;
                }
                return Ok(end);
            }
            _ => {}
        }
    }
    Err(syntax_error(source, start, "JSX 正则未闭合，未修改"))
}

pub(crate) fn unquote(raw: &str) -> Result<Cow<'_, str>> {
    // The caller has already located both quotes. Only escapes require UTF-16 decoding.
    let body = &raw[1..raw.len() - 1];
    if !body.contains('\\') {
        return Ok(Cow::Borrowed(body));
    }
    let mut units = Vec::new();
    literal_units(raw, |unit, _| units.push(unit))?;
    String::from_utf16(&units).map(Cow::Owned).map_err(|_| Error::Invalid("字符串包含无效 Unicode 转义".into()))
}

fn literal_units(raw: &str, mut emit: impl FnMut(u16, Range<usize>)) -> Result<()> {
    let body = &raw[1..raw.len() - 1];
    let mut chars = body.char_indices().peekable();
    while let Some((begin, c)) = chars.next() {
        if c != '\\' {
            for &unit in c.encode_utf16(&mut [0; 2]).iter() {
                emit(unit, begin + 1..begin + c.len_utf8() + 1);
            }
            continue;
        }
        let Some((_, escaped)) = chars.next() else { return fail("字符串转义未闭合") };
        let unit = match escaped {
            'u' | 'x' => {
                let count = if escaped == 'u' { 4 } else { 2 };
                let mut value = 0u16;
                for _ in 0..count {
                    let digit = chars.next().and_then(|(_, c)| c.to_digit(16))
                        .ok_or_else(|| Error::Invalid("字符串十六进制转义无效".into()))?;
                    value = (value << 4) | (digit as u16);
                }
                value
            }
            'n' => b'\n'.into(),
            'r' => b'\r'.into(),
            't' => b'\t'.into(),
            'b' => 8,
            'f' => 12,
            'v' => 11,
            '0' if !chars.peek().is_some_and(|(_, c)| c.is_ascii_digit()) => 0,
            '0'..='9' => return fail("脚本包含不支持的旧式数字转义"),
            '\n' | '\u{2028}' | '\u{2029}' => continue,
            '\r' => {
                chars.next_if(|(_, c)| *c == '\n');
                continue;
            }
            other => {
                let end = chars.peek().map_or(body.len(), |(index, _)| *index);
                for &unit in other.encode_utf16(&mut [0; 2]).iter() {
                    emit(unit, begin + 1..end + 1);
                }
                continue;
            }
        };
        let end = chars.peek().map_or(body.len(), |(index, _)| *index);
        emit(unit, begin + 1..end + 1);
    }
    Ok(())
}
pub fn quote(value: &str, delimiter: char, ascii: bool) -> String {
    let mut result = String::with_capacity(value.len() + 2);
    result.push(delimiter);
    escape(value, delimiter, ascii, &mut result);
    result.push(delimiter);
    result
}

fn escape(value: &str, delimiter: char, ascii: bool, result: &mut String) {
    for c in value.chars() {
        match c {
            '\\' => result.push_str(r"\\"),
            '\r' => result.push_str(r"\r"),
            '\n' => result.push_str(r"\n"),
            '\t' => result.push_str(r"\t"),
            c if c == delimiter => {
                result.push('\\');
                result.push(c);
            }
            c if c.is_control() || matches!(c, '\u{2028}' | '\u{2029}') || (ascii && !c.is_ascii()) => {
                for unit in c.encode_utf16(&mut [0; 2]) {
                    use std::fmt::Write;
                    write!(result, "\\u{unit:04x}").expect("write to String");
                }
            }
            c => result.push(c),
        }
    }
}

fn string_end(source: &str, start: usize, delimiter: char) -> Result<usize> {
    let mut chars = source[start + delimiter.len_utf8()..].char_indices().peekable();
    while let Some((offset, c)) = chars.next() {
        match c {
            c if c == delimiter => return Ok(start + offset + delimiter.len_utf8() * 2),
            '\\' => {
                if chars.next().is_some_and(|(_, next)| next == '\r') {
                    chars.next_if(|(_, next)| *next == '\n');
                }
            }
            '\r' | '\n' | '\u{2028}' | '\u{2029}' => {
                return Err(syntax_error(source, start, "JSX 字符串格式不支持"));
            }
            _ => {}
        }
    }
    Err(syntax_error(source, start, "JSX 字符串未闭合"))
}

fn tokenize(source: &str) -> Result<Vec<Token<'_>>> {
    let mut result: Vec<Token<'_>> = Vec::new();
    let mut rest = source;
    let mut parens = Vec::new();
    loop {
        rest = rest.trim_start_matches(|c: char| c.is_whitespace() || c == '\u{feff}');
        let Some(c) = rest.chars().next() else { break };
        let start = source.len() - rest.len();
        if let Some(comment) = rest.strip_prefix("/*") {
            let Some((_, tail)) = comment.split_once("*/") else {
                return Err(syntax_error(source, start, "JSX 注释未闭合"));
            };
            rest = tail;
            continue;
        }
        let directive = c == '#' && source[..start].rsplit(['\n', '\r']).next()
            .is_some_and(|line| line.trim_start_matches('\u{feff}').trim().is_empty());
        if directive && INCLUDE.is_match(rest) {
            return Err(syntax_error(source, start, "JSX 引用了外部代码，无法确认界面文字用途，未修改"));
        }
        if directive || rest.starts_with("//") {
            rest = rest.find(['\n', '\r', '\u{2028}', '\u{2029}']).map_or("", |end| &rest[end..]);
            continue;
        }
        let slash = if matches!(c, '/' | '<') { slash_kind(&result) } else { Slash::Division };
        if c == '/' && slash == Slash::Ambiguous {
            return Err(syntax_error(source, start, "JSX 斜杠上下文不明确，未修改"));
        }
        if c == '\u{0060}' || (c == '<' && slash != Slash::Division && E4X.is_match(rest)) {
            return Err(syntax_error(source, start, "JSX 含模板或 E4X 等未支持语法，未修改"));
        }
        let (text, end, kind) = if matches!(c, '"' | '\'') {
            let end = string_end(source, start, c)?;
            (unquote(&source[start..end])?, end, TokenKind::String)
        } else if c == '/' && slash == Slash::Regex {
            ("\0regex".into(), regex_end(source, start)?, TokenKind::Regex)
        } else {
            let token = TOKENS.find(rest).unwrap().as_str();
            let mut kind = TokenKind::Code;
            if token == "(" {
                let previous = result.last().filter(|t| t.kind == TokenKind::Code).map(|t| t.text.as_ref());
                let first = result.iter().rev().nth(1);
                let control = matches!(previous, Some("if" | "while" | "for" | "with" | "switch" | "catch"))
                    && !first.is_some_and(|t| t.code("."));
                parens.push(control || (previous == Some("each") && first.is_some_and(|t| t.code("for"))));
            } else if token == ")" && parens.pop() == Some(true) {
                kind = TokenKind::ControlClose;
            }
            (token.into(), start + token.len(), kind)
        };
        result.push(Token { text, span: start..end, kind });
        rest = &source[end..];
    }
    Ok(result)
}

#[derive(Debug)]
pub(crate) struct Site {
    pub text: String,
    pub kind: &'static str,
    pub(super) span: Range<usize>,
    pub(super) outer: Option<(Range<usize>, Arc<str>)>,
    pub(super) control: Option<String>,
}

impl Site {
    pub fn start(&self) -> usize {
        self.outer.as_ref().map_or(self.span.start, |(span, _)| span.start)
    }
}

#[derive(Default)]
struct Binding {
    uses: usize,
    writes: usize,
    literal: Option<usize>,
}

#[derive(Default)]
struct Analysis<'a> {
    tokens: &'a [Token<'a>],
    // 只有左括号记录配对位置，右括号的下标一定大于 0。
    pairs: Vec<usize>,
    names: HashMap<&'a str, Binding>,
    controls: HashSet<&'a str>,
    overridden: HashSet<&'a str>,
    warnings: BTreeSet<&'static str>,
    sites: Vec<Site>,
}

impl<'a> Analysis<'a> {
    fn code(&self, index: usize, value: &str) -> bool {
        self.tokens.get(index).is_some_and(|token| token.code(value))
    }

    fn name_before(&self, index: usize) -> Option<&'a str> {
        if index < 2 || !self.code(index - 1, "=") || (index >= 3 && self.code(index - 3, ".")) {
            return None;
        }
        let name = &self.tokens[index - 2];
        (name.kind == TokenKind::Code && self.names.get(name.text.as_ref())?.writes == 1)
            .then_some(name.text.as_ref())
    }

    fn args(&self, open: usize) -> Vec<Range<usize>> {
        let close = self.pairs[open];
        let mut args = Vec::new();
        let mut start = open + 1;
        let mut index = start;
        while index < close {
            if self.pairs[index] != 0 {
                index = self.pairs[index] + 1;
                continue;
            }
            if self.code(index, ",") {
                args.push(start..index);
                start = index + 1;
            }
            index += 1;
        }
        args.push(start..close);
        args
    }

    fn literal(&self, range: Range<usize>) -> Option<&'a Token<'a>> {
        let [token] = &self.tokens[range] else { return None };
        if token.kind == TokenKind::String {
            return Some(token);
        }
        let binding = self.names.get(token.text.as_ref())?;
        // 变量只能有一次赋值和一次界面引用，否则修改定义也会改变脚本逻辑。
        if binding.uses != 2 || binding.writes != 1 {
            return None;
        }
        self.tokens.get(binding.literal?)
    }

    fn label(&mut self, range: Range<usize>, kind: &'static str, control: Option<&str>) {
        if let Some(token) = self.literal(range) {
            self.sites.push(Site {
                text: token.text.to_string(), span: token.span.clone(), kind,
                outer: None, control: control.map(str::to_owned),
            });
        } else {
            self.warnings.insert("动态或复用的界面文案已跳过");
        }
    }

    fn register(&mut self, name: Option<&'a str>) -> bool {
        if name.is_some_and(|name| self.overridden.contains(name)) {
            self.warnings.insert("界面控件方法被改写，已跳过该控件");
            return false;
        }
        self.controls.extend(name);
        true
    }

    fn add(&mut self, index: usize) -> Result<()> {
        let args = self.args(index + 1);
        let name = self.name_before(index - 2);
        let [resource @ Token { kind: TokenKind::String, .. }] = &self.tokens[args[0].clone()] else {
            self.warnings.insert("动态 ScriptUI 资源已跳过");
            return Ok(());
        };
        if matches!(resource.text.to_ascii_lowercase().as_str(),
            "button" | "statictext" | "panel" | "group" | "checkbox" | "radiobutton"
            | "dropdownlist" | "listbox" | "tabbedpanel" | "tab" | "item") {
            if !self.register(name) { return Ok(()) }
            if let Some(label) = args.get(2) {
                if self.code(label.start, "[") && self.pairs[label.start] + 1 == label.end {
                    for item in self.args(label.start) {
                        self.label(item, "text", name);
                    }
                } else {
                    self.label(label.clone(), "text", name);
                }
            }
        } else if RESOURCE.is_match(&resource.text) {
            if !self.register(name) { return Ok(()) }
            let inner = tokenize(&resource.text)?;
            let source: Arc<str> = Arc::from(resource.text.as_ref());
            for (i, tokens) in inner.windows(3).enumerate() {
                let [property, colon, value] = tokens else { unreachable!() };
                if colon.code(":") && value.kind == TokenKind::String
                    && (property.code("text") || property.code("helpTip"))
                    && inner.get(i + 3).is_none_or(|t| t.code(",") || t.code("}")) {
                    self.sites.push(Site {
                        text: value.text.to_string(), span: value.span.clone(),
                        kind: if property.code("helpTip") { "tip" } else { "text" },
                        outer: Some((resource.span.clone(), source.clone())),
                        control: name.map(str::to_owned),
                    });
                }
            }
        }
        Ok(())
    }

    fn collect(&mut self) -> Result<()> {
        if self.overridden.contains("Window") {
            self.warnings.insert("脚本重新定义了 Window，无法确认 ScriptUI 控件类型");
            return Ok(());
        }
        for (i, token) in self.tokens.iter().enumerate() {
            if token.code("new") && self.code(i + 1, "Window") && self.code(i + 2, "(") {
                let name = self.name_before(i);
                if self.register(name) && let Some(title) = self.args(i + 2).get(1) {
                    self.label(title.clone(), "text", name);
                }
            }
            if i < 2 || !self.code(i - 1, ".") || (i >= 3 && self.code(i - 3, ".")) {
                continue;
            }
            let owner = &self.tokens[i - 2];
            if owner.kind != TokenKind::Code || !self.controls.contains(owner.text.as_ref()) {
                continue;
            }
            if token.code("add") && self.code(i + 1, "(") {
                self.add(i)?;
            } else if (token.code("text") || token.code("helpTip")) && self.code(i + 1, "=") {
                let kind = if token.code("helpTip") { "tip" } else { "text" };
                // 赋值表达式也会返回右值。嵌在 return 或另一条赋值中时，译文会流入脚本逻辑。
                let standalone = i == 2 || self.tokens[i - 3].kind == TokenKind::ControlClose
                    || matches!(self.tokens[i - 3].text.as_ref(), ";" | "{" | "}" | "else" | "do");
                if standalone && (i + 3 == self.tokens.len() || self.code(i + 3, ";")) {
                    self.label(i + 2..i + 3, kind, Some(&owner.text));
                } else {
                    self.warnings.insert("动态或复用的界面文案已跳过");
                }
            }
        }
        Ok(())
    }

    fn filter(mut self) -> (Vec<Site>, Vec<String>) {
        for (i, token) in self.tokens.iter().enumerate() {
            let control = token.kind == TokenKind::Code && self.controls.contains(token.text.as_ref());
            let reads_label = i > 0 && (
                ((token.code("text") || token.code("helpTip")) && self.code(i - 1, ".") && !self.code(i + 1, "="))
                || (token.kind == TokenKind::String && matches!(token.text.as_ref(), "text" | "helpTip")
                    && self.code(i - 1, "[")));
            if reads_label || (control && !self.code(i + 1, ".") && !self.code(i + 1, "=")) {
                self.warnings.insert("脚本读取界面文字或将控件传入未知逻辑，已跳过标签");
                self.sites.clear();
                break;
            }
        }
        let mut spans = HashSet::new();
        self.sites.retain(|site| {
            site.text.bytes().any(|byte| byte.is_ascii_alphabetic())
                && spans.insert((site.start(), site.span.start, site.span.end))
        });
        (self.sites, self.warnings.into_iter().map(str::to_owned).collect())
    }
}

pub(crate) fn analyse(source: &str) -> Result<(Vec<Site>, Vec<String>)> {
    if source.contains('\0') {
        return fail("脚本含二进制字符，无法确认明文语法");
    }
    if source.trim_start_matches(|c: char| c.is_whitespace() || c == '\u{feff}').starts_with("@JSXBIN@")
    {
        return fail("JSXBIN 编码脚本不支持自动修改");
    }
    let tokens = tokenize(source)?;
    let mut analysis = Analysis { tokens: &tokens, pairs: vec![0; tokens.len()], ..Default::default() };
    let mut stack = Vec::new();
    for (i, token) in tokens.iter().enumerate() {
        if token.kind == TokenKind::String {
            continue;
        }
        let value = token.text.as_ref();
        match value {
            "eval" | "Function" | "evalFile" => {
                return Err(syntax_error(source, token.span.start, "JSX 使用动态执行，无法确认界面文字用途，未修改"));
            }
            "(" | "[" | "{" => stack.push(i),
            ")" | "]" | "}" => {
                let opener = match value { ")" => "(", "]" => "[", _ => "{" };
                let start = stack.pop().filter(|&pos| analysis.code(pos, opener))
                    .ok_or_else(|| syntax_error(source, token.span.start, "JSX 括号不匹配"))?;
                if opener == "(" && ((start >= 1 && analysis.code(start - 1, "function"))
                    || (start >= 2 && analysis.code(start - 2, "function")))
                    && tokens[start + 1..i].iter().any(|arg| arg.code("Window")) {
                    analysis.overridden.insert("Window");
                }
                analysis.pairs[start] = i;
            }
            _ if IDENTIFIER.is_match(value) => {
                let assignment = analysis.code(i + 1, "=") && (i == 0 || !analysis.code(i - 1, "."));
                if value == "Window" && (assignment || (i > 0 && analysis.code(i - 1, "function"))) {
                    analysis.overridden.insert(value);
                }
                if value == "add" && i >= 2 && analysis.code(i - 1, ".") && analysis.code(i + 1, "=") {
                    let mut owner = i - 2;
                    while owner >= 2 && analysis.code(owner - 1, ".") {
                        owner -= 2;
                    }
                    analysis.overridden.insert(&tokens[owner].text);
                }
                let standalone = i == 0 || matches!(tokens[i - 1].text.as_ref(),
                    "var" | "let" | "const" | ";" | "{" | "}")
                    || (analysis.code(i - 1, ",") && stack.last().is_none_or(|&at| analysis.code(at, "{")));
                let literal = assignment && standalone
                    && tokens.get(i + 2).is_some_and(|t| t.kind == TokenKind::String)
                    && (i + 3 == tokens.len() || analysis.code(i + 3, ";") || analysis.code(i + 3, ","));
                let binding = analysis.names.entry(value).or_default();
                binding.uses += 1;
                if assignment {
                    binding.writes += 1;
                    binding.literal = literal.then_some(i + 2);
                }
            }
            _ => {}
        }
    }
    if let Some(&index) = stack.last() {
        return Err(syntax_error(source, tokens[index].span.start, "JSX 括号未闭合"));
    }
    analysis.collect()?;
    Ok(analysis.filter())
}

pub(crate) fn apply(source: &str, sites: &[Site], translations: &Translations) -> Result<String> {
    let mut patches = Vec::new();
    let mut size = 0;
    for group in sites.chunk_by(|a, b| a.start() == b.start()) {
        let start = patches.len();
        for site in group {
            let Some(translation) = translations.get(&site.text) else { continue };
            let literal = site.outer.as_ref().map_or(source, |(_, s)| s.as_ref());
            let delimiter = literal.as_bytes()[site.span.start] as char;
            let replacement = if let Some((span, _)) = &site.outer {
                let inner = quote(translation, delimiter, false);
                let mut outer = String::with_capacity(inner.len());
                escape(&inner, source.as_bytes()[span.start] as char, true, &mut outer);
                outer
            } else {
                quote(translation, delimiter, true)
            };
            size += replacement.len();
            if size > super::MAX_FILE * 2 {
                return fail("汉化结果超过文件大小上限");
            }
            patches.push((site.span.clone(), replacement));
        }
        if let Some((outer, value)) = &group[0].outer && patches.len() > start {
            // 内层字符串的 UTF-8 位置先换算成 UTF-16 单元，再对应到原始转义片段。
            // 只映射被替换的边界，避免为整个资源的每个字符分配区间。
            let mut cursor = 0;
            let mut units = 0;
            let inner = &mut patches[start..];
            for (span, _) in inner.iter_mut() {
                units += value[cursor..span.start].encode_utf16().count();
                cursor = span.end;
                let len = value[span.clone()].encode_utf16().count();
                *span = units..units + len;
                units += len;
            }
            let (mut index, mut unit, mut raw_start) = (0, 0, 0);
            literal_units(&source[outer.clone()], |_, raw| {
                if let Some((span, _)) = inner.get_mut(index) {
                    if unit == span.start {
                        raw_start = outer.start + raw.start;
                    }
                    if unit + 1 == span.end {
                        *span = raw_start..outer.start + raw.end;
                        index += 1;
                    }
                }
                unit += 1;
            })?;
        }
    }
    patches.sort_unstable_by_key(|(span, _)| span.start);
    let mut result = String::with_capacity(source.len());
    let mut last = 0;
    for (span, replacement) in patches {
        if span.start < last {
            return fail("界面文本位置重叠，未写入脚本");
        }
        result.push_str(&source[last..span.start]);
        result.push_str(&replacement);
        last = span.end;
    }
    result.push_str(&source[last..]);
    if result.len() > super::MAX_FILE * 2 {
        return fail("汉化结果超过文件大小上限");
    }
    analyse(&result)?;
    Ok(result)
}
