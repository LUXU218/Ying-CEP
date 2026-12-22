use crate::files::{MAX_FILE, inside, read};
use crate::text::Text;
use crate::{Error, OVERLAY, Result, Translations, fail};
use regex::Regex;
use std::collections::{BTreeMap, BTreeSet};
use std::ops::Range;
use std::path::Path;
use std::sync::LazyLock;

pub(crate) const MANIFEST: &str = "CSXS/manifest.xml";
pub(crate) const SIGNATURE: &str = "META-INF/signatures.xml";
const MARKER: &str = "<!-- ae-localizer-ui-v1 -->";
const ATTRS: &[&str] = &[
    "title", "placeholder", "aria-label", "aria-description", "alt", "data-tooltip",
    "data-tip", "data-hint", "data-original-title", "data-bs-title",
];
static ENTITIES: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"&(?:#[xX][0-9A-Fa-f]+|#[0-9]+|[A-Za-z][A-Za-z0-9]*);").unwrap());
static RAW_CLOSE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)</(script|style|textarea|title|iframe|xmp|noscript)(?:\s|>)").unwrap()
});

fn tip(name: &str) -> &'static str {
    if name == "title" || name.starts_with("data-") {
        "tip"
    } else {
        "text"
    }
}

fn entity(name: &str, xml: bool) -> Option<char> {
    Some(match name {
        "amp" => '&',
        "lt" => '<',
        "gt" => '>',
        "quot" => '"',
        "apos" => '\'',
        "nbsp" if !xml => '\u{a0}',
        "copy" if !xml => '©',
        "reg" if !xml => '®',
        "trade" if !xml => '™',
        "hellip" if !xml => '…',
        "mdash" if !xml => '—',
        "ndash" if !xml => '–',
        "ldquo" if !xml => '\u{201c}',
        "rdquo" if !xml => '\u{201d}',
        "lsquo" if !xml => '\u{2018}',
        "rsquo" if !xml => '\u{2019}',
        "times" if !xml => '×',
        "middot" if !xml => '·',
        "laquo" if !xml => '«',
        "raquo" if !xml => '»',
        "eacute" if !xml => 'é',
        "bull" if !xml => '•',
        "rarr" if !xml => '→',
        _ => {
            let number = name.strip_prefix('#')?;
            let value = if let Some(hex) = number.strip_prefix(['x', 'X']) {
                u32::from_str_radix(hex, 16).ok()?
            } else {
                number.parse().ok()?
            };
            let value = char::from_u32(value)?;
            if value == '\0'
                || (xml && (value.is_control() && !matches!(value, '\t' | '\n' | '\r'))) {
                return None;
            }
            value
        }
    })
}

fn entities(value: &str, xml: bool) -> Result<String> {
    if !value.contains('&') {
        return Ok(value.into());
    }
    let mut result = String::with_capacity(value.len());
    let mut previous = 0;
    for token in ENTITIES.find_iter(value) {
        let plain = &value[previous..token.start()];
        if xml && plain.contains('&') {
            return fail("CEP 清单包含无效实体");
        }
        result.push_str(plain);
        if let Some(c) = entity(&token.as_str()[1..token.as_str().len() - 1], xml) {
            result.push(c);
        } else if !xml {
            result.push_str(token.as_str());
        } else {
            return fail("CEP 清单包含不支持的实体");
        }
        previous = token.end();
    }
    if xml && value[previous..].contains('&') {
        return fail("CEP 清单包含无效实体");
    }
    result.push_str(&value[previous..]);
    Ok(result)
}

#[derive(Debug)]
struct Attribute {
    name: String,
    value: String,
    span: Range<usize>,
}

#[derive(Debug)]
struct Tag {
    name: String,
    span: Range<usize>,
    closing: bool,
    empty: bool,
    attrs: Vec<Attribute>,
}

impl Tag {
    fn attribute(&self, name: &str) -> Option<&Attribute> {
        self.attrs.iter().find(|attribute| attribute.name == name)
    }

    fn local_name(&self) -> &str {
        self.name.rsplit(':').next().unwrap_or_default()
    }
}

enum Markup {
    Text(Range<usize>),
    Tag(Tag),
    Ignored,
}

fn name_char(byte: u8) -> bool {
    byte.is_ascii_alphanumeric() || matches!(byte, b':' | b'_' | b'-' | b'.')
}

fn whitespaces(bytes: &[u8], pos: &mut usize) {
    while bytes.get(*pos).is_some_and(u8::is_ascii_whitespace) {
        *pos += 1;
    }
}

fn name_at(bytes: &[u8], start: usize) -> usize {
    let mut end = start;
    while bytes.get(end).is_some_and(|&byte| name_char(byte)) {
        end += 1;
    }
    end
}

fn tag(text: &str, start: usize, xml: bool) -> Result<Option<Tag>> {
    let bytes = text.as_bytes();
    let closing = bytes.get(start + 1) == Some(&b'/');
    let begin = start + 1 + usize::from(closing);
    if !bytes.get(begin).is_some_and(|byte| byte.is_ascii_alphabetic() || (xml && *byte == b'_')) {
        return Ok(None);
    }
    let mut pos = name_at(bytes, begin);
    let normalize = |name: &str| if xml { name.to_owned() } else { name.to_ascii_lowercase() };
    let name = normalize(&text[begin..pos]);
    let mut attrs = Vec::<Attribute>::new();
    let empty;
    loop {
        let prior = pos;
        whitespaces(bytes, &mut pos);
        match bytes.get(pos) {
            Some(b'>') => {
                empty = false;
                pos += 1;
                break;
            }
            Some(b'/') if bytes.get(pos + 1) == Some(&b'>') && !closing => {
                empty = true;
                pos += 2;
                break;
            }
            None => return fail("标记未闭合"),
            _ if xml && (closing || prior == pos) => return fail("CEP 清单的标记格式无效"),
            _ => {}
        }
        let attr_start = pos;
        while bytes.get(pos).is_some_and(|b| {
            !b.is_ascii_whitespace() && !matches!(b, b'=' | b'>' | b'/' | b'<' | b'"' | b'\'')
        }) {
            pos += 1;
        }
        if attr_start == pos {
            if xml {
                return fail("CEP 清单的属性名无效");
            }
            pos += 1;
            continue;
        }
        let attr_name = &text[attr_start..pos];
        if xml && name_at(bytes, attr_start) != pos {
            return fail("CEP 清单的属性名无效");
        }
        whitespaces(bytes, &mut pos);
        let span = if bytes.get(pos) != Some(&b'=') {
            if xml {
                return fail("CEP 清单属性缺少值");
            }
            pos..pos
        } else {
            pos += 1;
            whitespaces(bytes, &mut pos);
            if let Some(&delimiter @ (b'\'' | b'"')) = bytes.get(pos) {
                let begin = pos + 1;
                let end = text[begin..].find(delimiter as char)
                    .ok_or_else(|| Error::Invalid("标记属性未闭合".into()))? + begin;
                pos = end + 1;
                begin..end
            } else {
                if xml {
                    return fail("CEP 清单属性缺少引号");
                }
                let begin = pos;
                while bytes.get(pos).is_some_and(|b| !b.is_ascii_whitespace() && *b != b'>') {
                    pos += 1;
                }
                begin..pos
            }
        };
        let name = normalize(attr_name);
        if attrs.iter().any(|attribute| attribute.name == name) {
            if xml {
                return fail("CEP 清单含重复属性");
            }
        } else {
            let value = entities(&text[span.clone()], xml)?;
            if xml && text[span.clone()].contains('<') {
                return fail("CEP 清单属性包含无效字符");
            }
            attrs.push(Attribute { name, value, span });
        }
    }
    Ok(Some(Tag { name, span: start..pos, closing, empty, attrs }))
}

struct MarkupReader<'a> {
    text: &'a str,
    pos: usize,
    xml: bool,
}

impl MarkupReader<'_> {
    fn read(&mut self, raw_tag: Option<&str>) -> Result<Option<Markup>> {
        let position = self.pos;
        let rest = &self.text[position..];
        if rest.is_empty() {
            return Ok(None);
        }
        if let Some(tag) = raw_tag {
            let end = RAW_CLOSE.captures_iter(rest).find(|capture| capture[1].eq_ignore_ascii_case(tag))
                .map_or(rest.len(), |capture| capture.get(0).unwrap().start());
            if end > 0 {
                self.pos += end;
                return Ok(Some(Markup::Text(position..self.pos)));
            }
        }
        if !rest.starts_with('<') {
            self.pos += rest.find('<').unwrap_or(rest.len());
            return Ok(Some(Markup::Text(position..self.pos)));
        }
        if let Some(comment) = rest.strip_prefix("<!--") {
            let end = comment.find("-->")
                .ok_or_else(|| Error::Invalid("注释未闭合".into()))?;
            self.pos += end + 7;
            return Ok(Some(Markup::Ignored));
        }
        if self.xml && rest.starts_with("<!") {
            return fail("CEP 清单不支持外部实体或声明");
        }
        if self.xml && rest.starts_with("<?") {
            self.pos += rest.find("?>").ok_or_else(|| Error::Invalid("CEP 清单声明未闭合".into()))?
                + 2;
            return Ok(Some(Markup::Ignored));
        }
        if !self.xml && (rest.starts_with("<!") || rest.starts_with("<?")) {
            self.pos += rest.find('>').map_or(rest.len(), |end| end + 1);
            return Ok(Some(Markup::Ignored));
        }
        if let Some(tag) = tag(self.text, position, self.xml)? {
            self.pos = tag.span.end;
            return Ok(Some(Markup::Tag(tag)));
        }
        if self.xml {
            return fail("CEP 清单标记格式无效");
        }
        self.pos += 1;
        Ok(Some(Markup::Text(position..self.pos)))
    }
}

pub(crate) struct Manifest {
    pub id: String,
    pub name: Option<String>,
    pub version: String,
    pub paths: Vec<String>,
    root_id_span: Range<usize>,
    extensions: Vec<(String, Range<usize>)>,
    menus: Vec<(String, Range<usize>)>,
}

impl Manifest {
    pub fn parse(source: &str) -> Result<Self> {
        let mut reader = MarkupReader { text: source, xml: true, pos: 0 };
        let mut stack: Vec<Tag> = Vec::new();
        let mut manifest = None;
        while let Some(item) = reader.read(None)? {
            match item {
                Markup::Text(range) => {
                    let value = &source[range];
                    if stack.is_empty() && !value.trim().is_empty() {
                        return fail("CEP 清单根节点外含非空文本");
                    }
                    entities(value, true)?;
                }
                Markup::Tag(tag) if tag.closing => {
                    let opening = stack.pop().filter(|open| open.name == tag.name)
                        .ok_or_else(|| Error::Invalid("CEP 清单的标记不匹配".into()))?;
                    if matches!(opening.local_name(), "MainPath" | "Menu") {
                        let range = opening.span.end..tag.span.start;
                        let value = &source[range.clone()];
                        if value.contains('<') {
                            return fail("CEP 清单入口或菜单格式不支持");
                        }
                        let value = entities(value.trim(), true)?;
                        let state: &mut Manifest = manifest.as_mut().unwrap();
                        if opening.local_name() == "Menu" {
                            state.menus.push((value, range));
                        } else if !value.is_empty() {
                            state.paths.push(value);
                        }
                    }
                }
                Markup::Tag(tag) => {
                    if stack.is_empty() {
                        if manifest.is_some() || tag.local_name() != "ExtensionManifest" {
                            return fail("CEP 清单根节点无效");
                        }
                        let id = tag.attribute("ExtensionBundleId").filter(|id| !id.value.trim().is_empty())
                            .ok_or_else(|| Error::Invalid("扩展缺少标识".into()))?;
                        let field = |key| tag.attribute(key).map(|a| a.value.clone());
                        manifest = Some(Self {
                            id: id.value.clone(),
                            name: field("ExtensionBundleName").filter(|s| !s.is_empty()),
                            version: field("ExtensionBundleVersion").unwrap_or_default(),
                            root_id_span: id.span.clone(),
                            paths: Vec::new(), extensions: Vec::new(), menus: Vec::new(),
                        });
                    } else if tag.local_name() == "Extension" && let Some(id) = tag.attribute("Id") {
                        manifest.as_mut().unwrap().extensions.push((id.value.clone(), id.span.clone()));
                    }
                    if !tag.empty {
                        stack.push(tag)
                    }
                }
                Markup::Ignored => {}
            }
        }
        if !stack.is_empty() {
            return fail("CEP 清单的标记未闭合");
        }
        manifest.ok_or_else(|| Error::Invalid("CEP 清单没有根节点".into()))
    }

    pub fn localized(self, source: &str, bundle: &str, name: &str) -> Result<(String, String)> {
        if self.menus.is_empty() || self.extensions.is_empty() {
            return fail("扩展清单没有可安装的独立面板菜单");
        }
        let mut replacements = Vec::new();
        replacements.push((self.root_id_span, bundle.to_owned()));
        let mut ids = BTreeMap::new();
        for (id, span) in self.extensions {
            let suffix = ids.len() + 1;
            let replacement = ids.entry(id).or_insert_with(|| format!("{bundle}.{suffix}"));
            replacements.push((span, replacement.clone()));
        }
        let mut menus = Vec::new();
        for (menu, span) in self.menus {
            let menu = if menu.is_empty() { name } else { &menu };
            let label = format!("{menu} (简体中文)");
            replacements.push((
                span,
                label.replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;"),
            ));
            if !menus.contains(&label) {
                menus.push(label)
            }
        }
        let mut result = String::with_capacity(source.len());
        replacements.sort_unstable_by_key(|(span, _)| span.start);
        let mut start = 0;
        for (span, value) in replacements {
            result.push_str(&source[start..span.start]);
            result.push_str(&value);
            start = span.end;
        }
        result.push_str(&source[start..]);
        Self::parse(&result)?;
        Ok((result, menus.join("、")))
    }
}

pub(crate) fn manifest(root: &Path) -> Result<Manifest> {
    let raw = read(&inside(root, MANIFEST)?, MAX_FILE)?;
    Manifest::parse(&Text::decode(&raw)?.value)
}

#[derive(Default)]
pub(crate) struct Page {
    pub terms: Vec<(String, &'static str)>,
    pub links: Vec<(String, String)>,
    pub insertion: usize,
}

struct Element {
    name: String,
    skip: bool,
}

fn raw(tag: &str) -> bool {
    matches!(tag, "script" | "style" | "textarea" | "title" | "iframe" | "xmp" | "noscript")
}

fn skip(tag: &str) -> bool {
    matches!(tag, "script" | "style" | "noscript" | "code" | "pre" | "svg"
        | "canvas" | "iframe" | "xmp" | "template")
}

fn void(tag: &str) -> bool {
    matches!(tag, "input" | "meta" | "link" | "img" | "br" | "hr" | "source"
        | "area" | "base" | "embed" | "param" | "wbr" | "col" | "track")
}

impl Page {
    pub fn parse(text: &str, scan_labels: bool) -> Result<Self> {
        let mut result = Self { insertion: text.len(), ..Default::default() };
        let mut stack = Vec::<Element>::new();
        let mut reader = MarkupReader { text, pos: 0, xml: false };
        loop {
            let raw_tag = stack.last().filter(|element| raw(&element.name))
                .map(|element| element.name.as_str());
            match reader.read(raw_tag)? {
                None => break,
                Some(Markup::Ignored) => {}
                Some(Markup::Text(span)) => {
                    if scan_labels && !stack.last().is_some_and(|element| element.skip) {
                        let value = entities(&text[span], false)?.trim().to_owned();
                        if !value.is_empty() {
                            result.terms.push((value, "text"))
                        }
                    }
                }
                Some(Markup::Tag(tag)) if tag.closing => {
                    if tag.name == "body" && result.insertion == text.len() {
                        result.insertion = tag.span.start;
                    }
                    if let Some(index) = stack.iter().rposition(|element| element.name == tag.name) {
                        stack.truncate(index);
                    }
                }
                Some(Markup::Tag(tag)) => {
                    let attr = |name| {
                        tag.attribute(name).map(|attribute| attribute.value.as_str())
                    };
                    if tag.name == "meta"
                        && attr("http-equiv").is_some_and(|text| {
                            text.trim().eq_ignore_ascii_case("content-security-policy")
                        }) {
                        return fail("页面含 CSP，未自动修改");
                    }
                    if tag.name == "base" && attr("href").is_some() {
                        return fail("页面声明了基础网址，无法安全引用本地汉化脚本");
                    }
                    if scan_labels && matches!(tag.name.as_str(), "iframe" | "frame" | "a" | "script")
                        && let Some(link) = attr("src").or_else(|| attr("href"))
                            .filter(|value| !value.is_empty()) {
                        result.links.push((tag.name.clone(), link.to_owned()));
                    }
                    let skip = !scan_labels || skip(&tag.name)
                        || stack.last().is_some_and(|element| element.skip)
                        || attr("contenteditable").is_some_and(|value| value != "false")
                        || attr("class").is_some_and(|value| {
                            ["monaco", "ace_editor", "CodeMirror"].iter()
                                .any(|name| value.contains(name))
                        });
                    if !skip {
                        for name in ATTRS {
                            if let Some(value) =
                                attr(name).map(str::trim).filter(|value| !value.is_empty()) {
                                result.terms.push((value.into(), tip(name)));
                            }
                        }
                    }
                    if !tag.empty && !void(&tag.name) {
                        let skip = skip || tag.name == "textarea";
                        stack.push(Element { name: tag.name, skip });
                    }
                }
            }
        }
        if stack.last().is_some_and(|element| raw(&element.name)) {
            return fail("页面含未闭合的脚本或原始文本标记");
        }
        Ok(result)
    }
}

pub(crate) fn is_page(relative: &str) -> bool {
    matches!(extension(relative).as_str(), "html" | "htm")
}

pub(crate) fn extension(relative: &str) -> String {
    Path::new(relative).extension().and_then(|value| value.to_str()).unwrap_or_default()
        .to_ascii_lowercase()
}

pub(crate) fn local_link(root: &Path, parent: &str, link: &str) -> Result<Option<String>> {
    let encoded = link.trim().split(['?', '#']).next().unwrap_or_default();
    if encoded.is_empty() {
        return Ok(None);
    }
    let mut raw = Vec::with_capacity(encoded.len());
    let mut bytes = encoded.bytes();
    while let Some(byte) = bytes.next() {
        if byte == b'%' {
            let mut digit = || bytes.next().and_then(|b| char::from(b).to_digit(16))
                .ok_or_else(|| Error::Invalid("页面路径编码无效".into()));
            raw.push(((digit()? << 4) | digit()?) as u8);
        } else {
            raw.push(byte);
        }
    }
    let decoded = String::from_utf8(raw).map_err(|_| Error::Invalid("页面路径编码无效".into()))?;
    if decoded.starts_with('/') || decoded.contains(['\\', ':']) {
        return fail("远程或绝对页面不注入");
    }
    let mut parts = parent.rsplit_once('/').map_or_else(Vec::new, |(dir, _)| dir.split('/').collect());
    for part in decoded.split('/') {
        match part {
            "" | "." => {}
            ".." => {
                // 被折叠掉的路径段也不能经过目录联接。
                if !parts.is_empty() {
                    inside(root, &parts.join("/"))?;
                }
                if parts.pop().is_none() {
                    return fail("页面引用越出目标目录");
                }
            }
            part => parts.push(part),
        }
    }
    if parts.is_empty() {
        return Ok(None);
    }
    let relative = parts.join("/");
    inside(root, &relative)?;
    Ok(Some(relative))
}

pub(crate) fn patch_page(text: &Text, relative: &str) -> Result<Vec<u8>> {
    if text.value.contains(MARKER) {
        return fail("基准页面已有汉化标记，未重复注入");
    }
    let page = Page::parse(&text.value, false)?;
    let prefix = "../".repeat(relative.bytes().filter(|&byte| byte == b'/').count());
    let addition = format!("{MARKER}<script src=\"{prefix}{OVERLAY}\"></script>");
    let mut patched = String::with_capacity(text.value.len() + addition.len());
    patched.push_str(&text.value[..page.insertion]);
    patched.push_str(&addition);
    patched.push_str(&text.value[page.insertion..]);
    text.encode(&patched)
}

pub(crate) fn overlay(target: &str, translations: &Translations) -> Result<Vec<u8>> {
    let dictionary = serde_json::to_string(&(target, translations))?;
    let escaped = aelocalizer_core::panel_labels::quote_script_string(&dictionary, '"', true);
    let script = include_str!("panel_overlay.js")
        .replace("/*DICTIONARY*/{}", &format!("JSON.parse({escaped})"));
    Ok(script.into_bytes())
}

pub(crate) fn manifest_has_policy(raw: &str) -> bool {
    raw.to_ascii_lowercase().contains("content-security-policy")
}

pub(crate) fn allowed_script(relative: &str) -> bool {
    extension(relative) == "js"
        && !relative.split('/').any(|component| {
            matches!(component.to_ascii_lowercase().as_str(), "node_modules" | "vendor" | "vendors")
        })
}

pub(crate) fn roots(manifest: &Manifest, root: &Path) -> Result<BTreeSet<String>> {
    let mut paths = BTreeSet::new();
    for path in &manifest.paths {
        if let Some(relative) = local_link(root, "", path)? {
            paths.insert(relative);
        }
    }
    if paths.is_empty() {
        return fail("manifest 未找到本地 HTML 入口");
    }
    Ok(paths)
}
