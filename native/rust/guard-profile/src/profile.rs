use std::{
    collections::{BTreeMap, BTreeSet},
    path::{Path, PathBuf},
};

use iced_x86::{Mnemonic, Register, Register::{RAX, RBX, RCX, RDX, RDI, RSI, RSP, R8, R14}};
use serde_json::{Value, json};

use crate::{
    difflib,
    disasm::{self, Decoded},
    pe::{PeImage, ProfileError, Result, RuntimeFunction, mismatch},
};

pub const DRAW_EXPORT: &[u8] = b"EDB_DrawString";
pub const EDB_SIGNATURE_SHA256: &str =
    "95bb916b50c14d4d653acc81e4f856b20c90557beb3cd5ef2e522607a34e896a";
pub const DRAW_ARG_SLOT: u64 = 0x28;
pub const DRAW_ARG5_SLOT: u64 = 0x20;

// The 17.1.4.37 evidence covers parameter text only. Its SBAAllocator export
// and draw sequence must both match before a local adapter can be adopted.
pub const AE_2020_DRAW_BUILD: &str = "17.1.4.37";
const EDB_2020_SHA256: &str =
    "9f90567bcbef6a71f843d2ebbd0caffa78cff860c7e320afb19fc5b2cd4b76c2";

fn draw_anchor(legacy: bool) -> Vec<u8> {
    if legacy {
        return hex_bytes(
            "1e004c8b03488d542470488bcb41ff90c0000000488bd80fb74c2456662b4c24520fbfd1\
             660f6ef20f5bf6488bd7488d4c2450e88e67f0ff0fbf542452660f6eda0f5bdbf30f1174\
             2440c744243801000000c74424300000000048895c2428f30f114424204c8bc7488d5424\
             60488bcee86156f0ff90488b9424880000004883fa087214488d145502000000488b4c24\
             70ff154f095f0090488b8c24900000004833cce8be423d004c8d9c24b0000000498b5b20\
             498b7328410f2873f0498be35fc3cccccccc488bc4565741564881ec9000000048c740b8\
             feffffff4889581848896820488b05a38cb8004833c44889842488000000488bfa488bf1\
             32db488b02488bcaff502883c0a783f8070f870c0100004533c04533c9ba9f040000488b\
             0d29ba5e00488b09ff1598ea5e00488b",
        );
    }
    hex_bytes(
        "4c24640fb7442456662b44245298c5c857f6c5ca2af0488b03488d542468488bcbff90e8\
         000000488bd8488bd7488d4c2450e8b474e4ff0fbf542452c5e057dbc5e22adac5fa1174\
         2440c744243801000000c74424300000000048895c2428c5fa114424204c8bc7488d5424\
         58488bcee8665ee4ff90488b9424800000004883fa077614488d145502000000488b4c24\
         68ff154c16dc0090488b8c24880000004833cce8730181004c8d9c24a0000000498b5b20\
         498b7328c4c1782873f0498be35fc3cccccccccccccccc48895c241848896c2420565741\
         564881ecb0000000488b0554ca4a014833c448898424a0000000488bfa488bf132db488b\
         02488bcaff500883c09483f8070f872e0100004898488d15a3c056ff8b8c82c440a90048\
         03caffe14533c04533c9ba9f04000048",
    )
}
const ANCHOR_BEFORE: usize = 0x70;
const ANCHOR_AFTER: usize = 0xC0;
const MIN_SCORE: f64 = 0.70;
const MIN_MARGIN: f64 = 0.20;
const MAX_PRE_GAP: usize = 0x30;

const XMM_REGS: [u8; 8] = [0x44, 0x4C, 0x54, 0x5C, 0x64, 0x6C, 0x74, 0x7C];

pub const POPUP_CLASS: &str =
    ".?AV?$TDB_DynamicEnglishDisplayName@V?$TDB_FloatStream@UTDB_ParamPopupStreamTraits@@@@@@";
pub const POPUP_FIELD_OFFSET: u64 = 0x70;
pub const PARADE_CLASS: &str = ".?AVFLT_FCSeqSpec@@";

pub const DVAUI_DRAW_EXPORT: &[u8] =
    b"?Draw@UI_StaticText@controls@dvaui@@SAXAEBVDrawStaticTextParameters@23@PEAVDrawbot@drawbot@3@@Z";
pub const DVAUI_GETTEXT_PREFIX: &[u8] = b"?GetTextString@DrawStaticTextParameters@controls@dvaui@@";
pub const DVAUI_POPUP_DRAW: &[u8] =
    b"?Draw@UI_Popup@controls@dvaui@@SAXAEBVDrawPopupParameters@23@PEAVDrawbot@drawbot@3@@Z";
pub const TEXT_LEN_OFFSET: u64 = 0x10;
pub const TEXT_CAP_OFFSET: u64 = 0x18;
pub const TEXT_INLINE_CAPACITY: u64 = 7;

struct Build {
    version: &'static str,
    afterfxlib: &'static str,
    dvaui: &'static str,
    flt: &'static str,
    text_offset: i32,
    text_store: u8,
    popup_offset: i32,
    popup_vt: Option<u32>,
    parade_vt: Option<u32>,
}

const BUILDS: &[Build] = &[
    Build {
        version: "18.2.0.37",
        afterfxlib: "c9e7748d50ca95c7a0d796d81896783b330a611f66ef4859278c13584e40518b",
        dvaui: "85f374a85bb04d87f30974e626f51b0e3392cdc2921976a1a25d8eb3a8cb7816",
        flt: "dc92cf02585508fb579916643adc607d0f963ecffd1aad04ba629ee96198ffda",
        text_offset: 0xe0, text_store: 0x10, popup_offset: 0x158,
        popup_vt: None, parade_vt: None,
    },
    Build {
        version: "22.6.0.64",
        afterfxlib: "39da9061545051634f0f1cc8a3917e353c1b6122c142838a947634640884de35",
        dvaui: "b5f84491f3ac40e7a4dde7bb0d53023d7751af3758d7fb6657373621a64cbcb8",
        flt: "4ef3515ced17639c582e2d304967c8df129508f9b1b9f78f337beef2033d904a",
        text_offset: 0xe0, text_store: 0x10, popup_offset: 0x1a0,
        popup_vt: None, parade_vt: Some(0x978f8),
    },
    Build {
        version: "23.0.0.59",
        afterfxlib: "719445d3d82a5e108ba2c3cfe234ff19038e0f95e09c19897b5bfe8cef73c5e3",
        dvaui: "2feacf9acc558cedb2acdc25038ba583ba5077834a8e356d86fda2a7cf1e3141",
        flt: "2a2370db244d70b223ced4bdb3e07ff43d2fdb57c02dc80aefa89baf08dd80eb",
        text_offset: 0x100, text_store: 0x10, popup_offset: 0x1c0,
        popup_vt: None, parade_vt: None,
    },
    Build {
        version: "24.1.0.78",
        afterfxlib: "c3b7da8d8854338133e754cb06072b4377714a4856eded37e01ef5d3517f46b8",
        dvaui: "73b072f4d49ddfcf4512e47fac7c09a282798a9a7f772b673e24e43a0852e929",
        flt: "ad9c3d0595407e646224d2f17b8ba705b73c356720f5aa7a8ada6e1a14a743f9",
        text_offset: 0x100, text_store: 0x18, popup_offset: 0x1c0,
        popup_vt: None, parade_vt: None,
    },
    Build {
        version: "25.5.0.4",
        afterfxlib: "88b9f8cf15ac440c318369cb9319f58c6ad46fbed6e4466b9355da3cb2ec7972",
        dvaui: "4483c41bdf3afe4b9d0202d94a61cae5bf4f6e24630a7ef129eea5944dd376d2",
        flt: "02c93a0bd5937f0c77c162e2c7163eb2da910305e92d57812587731b08a29da2",
        text_offset: 0x100, text_store: 0x18, popup_offset: 0x178,
        popup_vt: Some(0xcdc10), parade_vt: Some(0xc5a70),
    },
    Build {
        version: "26.5.0.89",
        afterfxlib: "e0b699f4d85df5e799d3aba0dfd2e79d5caee20f253b6413037aed253f17e790",
        dvaui: "7aca3697f789ff65152b13ec5392f05637656dd24d553b15484d68a539dedea8",
        flt: "9a1afe7700229cd0bc39dd37a146b1d3871fc84a8e6f991a7ef56390f21378d3",
        text_offset: 0x100, text_store: 0x18, popup_offset: 0x180,
        popup_vt: None, parade_vt: Some(0xbf110),
    },
];

fn build(kind: &str, sha: &str) -> Option<&'static Build> {
    BUILDS.iter().find(|entry| match kind {
        "afterfxlib" => entry.afterfxlib.eq_ignore_ascii_case(sha),
        "dvaui" => entry.dvaui.eq_ignore_ascii_case(sha),
        "flt" => entry.flt.eq_ignore_ascii_case(sha),
        "tdb" => entry.version == "26.5.0.89" && sha.eq_ignore_ascii_case(
            "ef851c3ccbc43da4e0d4899a52baa05a7a71a3cef3a4fdb09abbb0263960ccb5"),
        _ => false,
    })
}

pub fn known_version(kind: &str, sha: &str) -> String {
    build(kind, sha).map_or("", |b| b.version).to_owned()
}

// Hash the same bytes that will be parsed. A second open could read a replacement DLL.
fn verified_bytes(path: &Path, sha: Option<&str>, kind: &str, allow_unknown: bool) -> Result<(Vec<u8>, String)> {
    let name = path.file_name().unwrap_or(path.as_os_str()).to_string_lossy();
    let raw = std::fs::read(path).map_err(|e| mismatch(format!("cannot read {name}: {e}")))?;
    let actual = sha256_bytes(&raw);
    if let Some(given) = sha.filter(|s| !s.is_empty() && !s.eq_ignore_ascii_case(&actual)) {
        return Err(mismatch(format!("sha256 mismatch for {name}: passed {given:.16} actual {actual:.16}")));
    }
    if !allow_unknown && build(kind, &actual).is_none() {
        return Err(ProfileError::Unverified { module: name.into_owned(), sha256: actual });
    }
    Ok((raw, actual))
}

pub fn require_verified(path: &Path, sha: Option<&str>, kind: &str, allow_unknown: bool) -> Result<String> {
    Ok(verified_bytes(path, sha, kind, allow_unknown)?.1)
}

fn verified_image(path: &Path, sha: Option<&str>, kind: &str, allow_unknown: bool) -> Result<(PeImage, String)> {
    let (raw, actual) = verified_bytes(path, sha, kind, allow_unknown)?;
    Ok((PeImage::parse(path.to_owned(), raw)?, actual))
}

pub fn abspath(path: &Path) -> String {
    std::path::absolute(path)
        .unwrap_or_else(|_| PathBuf::from(path))
        .display()
        .to_string()
}

fn hex_bytes(text: &str) -> Vec<u8> {
    text.as_bytes().as_chunks::<2>().0.iter().map(|pair| {
        u8::from_str_radix(std::str::from_utf8(pair).expect("ASCII anchor"), 16).expect("valid anchor")
    }).collect()
}

pub(crate) fn hex(bytes: &[u8]) -> String {
    const DIGITS: &[u8] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len() * 2);
    for &b in bytes {
        out.push(DIGITS[(b >> 4) as usize] as char);
        out.push(DIGITS[(b & 15) as usize] as char);
    }
    out
}

fn round3(value: f64) -> f64 {
    format!("{value:.3}").parse().expect("formatted finite score")
}

fn direct_calls(text: &[u8], base: u32) -> impl Iterator<Item = (usize, u32)> {
    memchr::memchr_iter(0xe8, &text[..text.len().saturating_sub(4)]).map(move |pos| {
        let rel = u32::from_le_bytes(text[pos + 1..pos + 5].try_into().unwrap());
        (pos, base.wrapping_add(pos as u32 + 5).wrapping_add(rel))
    })
}

fn edb_draw_calls(
    image: &PeImage,
    exports: &Exports,
    expected_signatures: &[&str],
) -> Result<(u32, Vec<usize>, Value, String)> {
    let (signature, target) = unique(exports.iter().filter(|(name, _)| contains(name, DRAW_EXPORT)))
        .ok_or_else(|| mismatch("EDB_DrawString export unavailable or ambiguous"))?;
    let signature_sha = sha256_bytes(signature);
    if !expected_signatures.iter().any(|&expected| signature_sha == expected) {
        return Err(mismatch(format!(
            "EDB_DrawString signature changed ({})",
            &signature_sha[..16]
        )));
    }
    let (text, text_rva) = image.text()?;
    if text.is_empty() {
        return Err(mismatch("empty .text"));
    }
    let offsets = direct_calls(text, text_rva).filter_map(|(pos, to)| (to == *target).then_some(pos)).collect();
    let profile = json!({
        "path": abspath(&image.path), "signature_sha256": signature_sha,
        "draw_export": String::from_utf8_lossy(signature), "arg_slot": DRAW_ARG_SLOT,
    });
    Ok((*target, offsets, profile, signature_sha))
}

pub(crate) fn unique<T>(mut items: impl Iterator<Item = T>) -> Option<T> {
    let first = items.next()?;
    items.next().is_none().then_some(first)
}

fn sha256_bytes(bytes: &[u8]) -> String {
    use sha2::{Digest, Sha256};
    format!("{:x}", Sha256::digest(bytes))
}

fn contains(haystack: &[u8], needle: &[u8]) -> bool {
    haystack
        .windows(needle.len())
        .any(|window| window == needle)
}

fn positions<'a>(data: &'a [u8], needle: &'a [u8]) -> impl Iterator<Item = usize> + 'a {
    // Overlapping references also count when checking for ambiguous layouts.
    let finder = memchr::memmem::Finder::new(needle);
    let mut start = 0;
    std::iter::from_fn(move || {
        let pos = start + finder.find(data.get(start..)?)?;
        start = pos + 1;
        Some(pos)
    })
}

#[cfg(test)]
mod search_tests {
    use super::*;

    #[test]
    fn positions_include_overlaps_and_last_candidate() {
        assert_eq!(positions(b"aaaaab", b"aaa").collect::<Vec<_>>(), [0, 1, 2]);
        assert_eq!(positions(b"aaab", b"ab").collect::<Vec<_>>(), [2]);
        assert_eq!(positions(b"a", b"aa").next(), None);
    }

    #[test]
    fn calls_require_all_four_operand_bytes() {
        for len in 0..=8 {
            let text = &[0xe8_u8; 8][..len];
            let original = text.windows(5).enumerate().map(|(i, op)| {
                let rel = u32::from_le_bytes(op[1..].try_into().unwrap());
                (i, 123u32.wrapping_add(i as u32 + 5).wrapping_add(rel))
            }).collect::<Vec<_>>();
            assert_eq!(direct_calls(text, 123).collect::<Vec<_>>(), original);
        }
    }
}

fn arg5_store(text: &[u8], call: usize) -> Option<usize> {
    let start = call.saturating_sub(MAX_PRE_GAP);
    text[start..call].windows(6).rposition(|op| {
        matches!(op, [0xc5, 0xfa, 0x11, _, 0x24, 0x20] | [0xf3, 0x0f, 0x11, _, 0x24, 0x20])
            && XMM_REGS.contains(&op[3])
    }).map(|i| start + i)
}

fn draw_site(text: &[u8], base: u32, offset: usize) -> Result<Value> {
    let Some(pre) = arg5_store(text, offset) else {
        return Err(mismatch(format!(
            "arg5 prelude store missing at call {:#x}",
            base as usize + offset
        )));
    };
    if offset + 13 > text.len() {
        return Err(mismatch("truncated draw callsite"));
    }
    Ok(json!({
        "pre_rva": base + pre as u32,
        "call_rva": base + offset as u32,
        "ret_rva": base + offset as u32 + 5,
        "pre_bytes": hex(&text[pre..pre + 6]),
        "call_bytes": hex(&text[offset..offset + 5]),
        "ret_bytes": hex(&text[offset + 5..offset + 13]),
    }))
}

fn function_index(functions: &[RuntimeFunction], address: u32) -> Option<usize> {
    let index = functions.partition_point(|function| function.start <= address);
    index.checked_sub(1)
}

fn function_start_index(functions: &[RuntimeFunction], address: u32) -> Option<usize> {
    functions
        .binary_search_by_key(&address, |function| function.start)
        .ok()
}

fn popup_function<'a>(image: &'a PeImage, functions: &[RuntimeFunction], start: u32) -> Result<Vec<Decoded<'a>>> {
    let (code, base) = image.text()?;
    let body = function_start_index(functions, start)
        .map(|i| functions[i])
        .filter(|f| base <= start && start < f.end)
        .and_then(|f| code.get((start - base) as usize..(f.end - base) as usize))
        .ok_or_else(|| mismatch("popup function boundary unavailable"))?;
    Ok(disasm::decode(body, start))
}

fn popup_call_index(body: &[Decoded], target: u32) -> Result<usize> {
    unique(body.iter().enumerate().filter_map(|(i, op)| op.calls(target).then_some(i)))
        .ok_or_else(|| mismatch("popup display callsite unavailable or ambiguous"))
}

pub(crate) fn rtti_vt_candidates(image: &PeImage, class_name: &str) -> Vec<u32> {
    let Ok((code, base)) = image.text() else { return Vec::new() };
    let blocks = image.rdata_blocks();
    let mut candidates = Vec::new();
    for pos in positions(&image.raw, class_name.as_bytes()) {
        let Some(td) = image.rva_of_raw(pos).ok().and_then(|r| r.checked_sub(16)) else { continue };
        if image.u32_rva(td + 12).ok() != Some(0) { continue }
        for &(data, va, _) in &blocks {
            for q in positions(data, &td.to_le_bytes()) {
                let Some(col) = va.checked_add(q as u32).and_then(|r| r.checked_sub(12)) else { continue };
                if col == 0 || image.read_rva(col, 12).ok() != Some(&[1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]) { continue }
                let Some(address) = image.image_base.checked_add(col as u64) else { continue };
                for &(slots, table, _) in &blocks {
                    for i in positions(slots, &address.to_le_bytes()) {
                        let Some(vt) = table.checked_add(i as u32 + 8) else { continue };
                        if let Some(first) = method_rva(image, vt)
                            && first >= base && ((first - base) as usize) < code.len() {
                            candidates.push(vt);
                        }
                    }
                }
            }
        }
    }
    candidates.sort_unstable();
    candidates.dedup();
    candidates
}

fn method_rva(image: &PeImage, slot: u32) -> Option<u32> {
    let value = image.u64_rva(slot).ok()?.checked_sub(image.image_base)?;
    u32::try_from(value).ok()
}

pub(crate) fn flt_vtable(image: &PeImage, sha: &str, class: &str) -> Result<u32> {
    let popup = class == POPUP_CLASS;
    let label = if popup { "popup" } else { "parade" };
    let candidates = rtti_vt_candidates(image, class);
    let [rva] = candidates.as_slice() else {
        return Err(mismatch(format!("{label} vtable unavailable or ambiguous: {candidates:#x?}")));
    };
    let expected = build("flt", sha).and_then(|b| if popup { b.popup_vt } else { b.parade_vt });
    if expected.is_some_and(|value| value != *rva) {
        return Err(mismatch(format!("{label} vtable self-check failed: {rva:#x}")));
    }
    Ok(*rva)
}

fn flt_profile(path: &Path, sha: Option<&str>, allow_unknown: bool, class: &str) -> Result<Value> {
    let (image, sha) = verified_image(path, sha, "flt", allow_unknown)?;
    let version = known_version("flt", &sha);
    let mut profile = json!({
        "kind": "flt", "path": abspath(path), "sha256": sha,
        "known_version": version, "verified_build": !version.is_empty(),
        "vt_rva": flt_vtable(&image, &sha, class)?, "class_name": class,
    });
    if class == POPUP_CLASS {
        profile["field_offset"] = json!(POPUP_FIELD_OFFSET);
    }
    Ok(profile)
}

pub fn popup_profile(path: &Path, sha: Option<&str>, allow_unknown: bool) -> Result<Value> {
    flt_profile(path, sha, allow_unknown, POPUP_CLASS)
}

pub fn parade_vtable(path: &Path, sha: Option<&str>, allow_unknown: bool) -> Result<Value> {
    flt_profile(path, sha, allow_unknown, PARADE_CLASS)
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) enum DrawMode {
    /// AE 2021+ 及已知白名单构建的标准路径（单锚点、仅 STLAllocator）。
    Standard,
    /// AE 2020 17.1.4.37 已归档严格路径（仅 SBAAllocator、精确锚点、不启用未验证复选框）。
    LegacyExact2020,
    /// 其他 AE 2020 (17.x) 自动适配路径（同时支持 STLAllocator 与 SBAAllocator，双锚点匹配）。
    Adapter2020,
}

pub fn draw_candidate(path: &Path, sha: Option<&str>, allow_unknown: bool) -> Result<Value> {
    draw_with_image(path, sha, allow_unknown, DrawMode::Standard).map(|(draw, _)| draw)
}

pub(crate) fn adapter_draw_candidate(path: &Path, sha: &str, version: &str) -> Result<(Value, PeImage)> {
    if sha.len() != 64 || !sha.bytes().all(|byte| byte.is_ascii_hexdigit()) {
        return Err(mismatch("adapter requires an AfterFXLib SHA-256"));
    }
    let mode = if version == AE_2020_DRAW_BUILD {
        DrawMode::LegacyExact2020
    } else if version.starts_with("17.") {
        DrawMode::Adapter2020
    } else {
        DrawMode::Standard
    };
    draw_with_image(path, Some(sha), true, mode)
}

// Keep the exact image whose hash and draw signature were verified until
// all dependent checks finish. Reopening the path for each check can mix
// different module versions and allocate three additional full images.
pub(crate) fn draw_with_image(
    path: &Path,
    sha: Option<&str>,
    allow_unknown: bool,
    mode: DrawMode,
) -> Result<(Value, PeImage)> {
    let (image, sha) = verified_image(path, sha, "afterfxlib", allow_unknown)?;
    let exports = image.export_refs()?;
    let expected: &[&str] = match mode {
        DrawMode::Standard => &[EDB_SIGNATURE_SHA256],
        DrawMode::LegacyExact2020 => &[EDB_2020_SHA256],
        DrawMode::Adapter2020 => &[EDB_SIGNATURE_SHA256, EDB_2020_SHA256],
    };
    let (target, offsets, mut profile, signature_sha) = edb_draw_calls(&image, &exports, expected)?;
    let modern_anchor = (mode != DrawMode::LegacyExact2020).then(|| draw_anchor(false));
    let legacy_anchor = (mode != DrawMode::Standard).then(|| draw_anchor(true));
    let (text, text_rva) = image.text()?;
    let mut scored: Vec<(f64, usize)> = Vec::new();
    for &pos in &offsets {
        if pos >= ANCHOR_BEFORE && pos + ANCHOR_AFTER <= text.len() {
            let window = &text[pos - ANCHOR_BEFORE..pos + ANCHOR_AFTER];
            let score = [modern_anchor.as_deref(), legacy_anchor.as_deref()]
                .into_iter()
                .flatten()
                .map(|anchor| difflib::ratio(anchor, window))
                .fold(0.0_f64, f64::max);
            scored.push((score, pos));
        }
    }
    if scored.is_empty() {
        return Err(mismatch("no direct call EDB_DrawString"));
    }
    scored.sort_unstable_by(|a, b| b.0.total_cmp(&a.0).then(b.1.cmp(&a.1)));
    let (top_score, top_off) = scored[0];
    let runner = scored.get(1).map(|(score, _)| *score).unwrap_or(0.0);
    if mode == DrawMode::LegacyExact2020 && (top_score != 1.0 || top_score - runner < MIN_MARGIN) {
        return Err(mismatch("AE 2020 requires a unique exact draw anchor"));
    }
    if top_score < MIN_SCORE {
        return Err(mismatch(format!(
            "draw callsite not recognized (score={top_score:.3})"
        )));
    }
    let (site, additional, family) = if top_score - runner < MIN_MARGIN {
        let ambiguous = format!("draw callsite ambiguous ({top_score:.3} vs {runner:.3})");
        let close = scored.partition_point(|(score, _)| *score >= MIN_SCORE && top_score - *score < MIN_MARGIN);
        if !(2..=4).contains(&close) {
            return Err(mismatch(ambiguous));
        }
        let sites = scored[..close].iter().map(|&(_, off)| draw_site(text, text_rva, off)).collect::<Result<_>>()?;
        let mut verified = verified_topic_panes(&image, &exports, sites)
            .map_err(|error| mismatch(format!("{ambiguous}: {error}")))?;
        let family = if verified.len() == 1 { "topic-pane-single" } else { "topic-pane-pair" };
        (verified.remove(0), verified, family)
    } else {
        (draw_site(text, text_rva, top_off)?, Vec::new(), "single")
    };
    let version = known_version("afterfxlib", &sha);
    let checkboxes = if mode == DrawMode::LegacyExact2020 || signature_sha != EDB_SIGNATURE_SHA256 {
        Vec::new()
    } else {
        verified_checkbox_label(&image, target, &offsets)?
    };
    merge(&mut profile, site);
    merge(&mut profile, json!({
        "kind": "afterfxlib", "sha256": sha, "known_version": version,
        "verified_build": !version.is_empty(), "draw_family": family, "arg5_slot": DRAW_ARG5_SLOT,
        "confidence": round3(top_score), "runner_up": round3(runner), "callsites": scored.len(),
    }));
    profile["additional_sites"] = Value::Array(additional);
    profile["checkbox_sites"] = Value::Array(checkboxes);
    Ok((profile, image))
}

fn merge(dst: &mut Value, src: Value) {
    let Value::Object(fields) = src else { unreachable!("profile fields must be an object") };
    dst.as_object_mut().expect("profile object").extend(fields);
}

pub fn checkbox_draw_candidate(path: &Path, sha: Option<&str>) -> Result<Value> {
    let (image, sha) = verified_image(path, sha, "afterfxlib", true)?;
    let (target, offsets, mut profile, _) =
        edb_draw_calls(&image, &image.export_refs()?, &[EDB_SIGNATURE_SHA256])?;
    let sites = verified_checkbox_label(&image, target, &offsets)?;
    let [site] = sites.as_slice() else {
        return Err(mismatch("native Effect Controls checkbox draw site is not unique"));
    };
    merge(&mut profile, site.clone());
    profile["kind"] = json!("afterfxlib_checkbox");
    profile["sha256"] = Value::String(sha);
    profile["checkbox_sites"] = Value::Array(sites);
    Ok(profile)
}

type Exports<'a> = [(&'a [u8], u32)];

#[derive(Clone, Debug, PartialEq, Eq)]
enum TopicTarget {
    Address(u32),
    PaneGetter,
}

type TopicShape = (Vec<u8>, Vec<(u32, TopicTarget)>, u32, u32);

fn normalize_rel(code: &mut [u8], pos: u32, len: usize) {
    let end = pos as usize + len;
    code[end - len.min(4)..end].fill(0);
}

fn verified_topic_panes(
    image: &PeImage,
    exports: &Exports,
    sites: Vec<Value>,
) -> Result<Vec<Value>> {
    let functions = image.functions()?;
    let getters: BTreeMap<u32, &str> = [
        (
            b"?GetODataPtr@CTopicPane@@QEAAPEAUOutlineData@@XZ".as_slice(),
            "classic",
        ),
        (
            b"?GetODataPtr@CTopicPaneV2@@QEAAPEAUOutlineData@@XZ".as_slice(),
            "v2",
        ),
    ]
    .into_iter()
    .filter_map(|(name, tag)| exports_rva(exports, name).map(|rva| (rva, tag)))
    .collect();
    let drawing_calls: [&[u8]; 2] = [
        b"?EDB_GetFontFromStyleSheet@@",
        b"?EDB_GetBaselineForCenteredText@@",
    ];
    let by_address: BTreeMap<_, _> = exports.iter().filter_map(|(name, rva)| {
        drawing_calls.iter().find(|prefix| name.starts_with(prefix)).map(|&prefix| (*rva, prefix))
    }).collect();
    let mut verified = Vec::new();
    let mut shapes: Vec<TopicShape> = Vec::new();
    let mut owners: Vec<&str> = Vec::new();
    for site in sites {
        let call = site["call_rva"].as_u64().unwrap_or(0) as u32;
        let pre = site["pre_rva"].as_u64().unwrap_or(0) as u32;
        let ret = site["ret_rva"].as_u64().unwrap_or(0) as u32;
        let index = function_index(&functions, call)
            .ok_or_else(|| mismatch("draw call outside function table"))?;
        let start = functions[index].start;
        let end = functions[index].end;
        if !(start <= pre && pre < call && call < end && end - start <= 2048) {
            return Err(mismatch("draw call outside a bounded topic-pane function"));
        }
        let raw = image.read_rva(start, (end - start) as usize)?;
        let decoded = disasm::decode(raw, start);
        let mut normalized = raw.to_vec();
        let mut targets: Vec<(u32, TopicTarget)> = Vec::new();
        let mut pane_getters: Vec<&str> = Vec::new();
        let mut helpers = Vec::new();
        let mut cursor = start;
        let mut boundaries = 0;
        let mut stable_stack = true;
        for instruction in &decoded {
            boundaries += usize::from([pre, call, ret].contains(&instruction.address));
            let pos = instruction.address - start;
            cursor = instruction.next_ip();
            if pre <= instruction.address && instruction.address < call {
                stable_stack &=
                    !(instruction.is_call() || instruction.is_jump() || instruction.writes_rsp());
            }
            let Some(target) = instruction.direct_branch_target() else {
                if instruction.instruction.is_ip_rel_memory_operand() {
                    targets.push((pos, TopicTarget::Address(instruction.instruction.ip_rel_memory_address() as u32)));
                    normalize_rel(&mut normalized, pos, instruction.bytes.len());
                }
                continue;
            };
            if instruction.is_call() {
                if instruction.address < pre && let Some(&name) = by_address.get(&target) {
                    helpers.push(name);
                }
                let marker = if let Some(tag) = getters.get(&target) {
                    pane_getters.push(*tag);
                    TopicTarget::PaneGetter
                } else { TopicTarget::Address(target) };
                targets.push((pos, marker));
            } else if !(start..end).contains(&target) {
                return Err(mismatch("topic-pane branch leaves the verified function"));
            }
            normalize_rel(&mut normalized, pos, instruction.bytes.len());
        }
        if pane_getters.is_empty() {
            continue;
        }
        let boundary = (pre as usize)
            .checked_sub(start as usize + 5)
            .ok_or_else(|| mismatch("topic-pane evidence or draw instruction boundary missing"))?;
        if cursor != end
            || pane_getters.len() != 1
            || helpers != drawing_calls
            || !stable_stack
            || raw.get(boundary..boundary + 5) != Some(&[0x48, 0x89, 0x5c, 0x24, 0x28])
            || boundaries != 3
        {
            return Err(mismatch(
                "topic-pane evidence or draw instruction boundary missing",
            ));
        }
        verified.push(site);
        owners.push(pane_getters[0]);
        shapes.push((normalized, targets, call - start, pre - start));
    }
    if verified.is_empty() {
        return Err(mismatch("no candidate calls a verified topic-pane getter"));
    }
    if verified.len() > 1
        && (verified.len() != 2
            || owners[0] == owners[1]
            || shapes[0] != shapes[1])
    {
        return Err(mismatch("topic-pane function bodies disagree"));
    }
    Ok(verified)
}

fn exports_rva(exports: &Exports, name: &[u8]) -> Option<u32> {
    exports
        .iter()
        .find(|(export, _)| *export == name)
        .map(|(_, rva)| *rva)
}

fn chained_arguments(args: &[Decoded], cleanup: &[Decoded]) -> bool {
    let [a, b, c] = args else { return false };
    if !(a.mov(R8, RAX) && b.mov(RDX, RDI) && c.mov(RCX, RSI)) { return false }
    let moves = cleanup.iter().take_while(|op| op.mnemonic() == Mnemonic::Mov).count();
    let [cmp, jump, ..] = &cleanup[moves..] else { return false };
    matches!(moves, 1 | 2) && cmp.mnemonic() == Mnemonic::Cmp && cmp.qword_at(R14, 0x18)
        && matches!((cmp.instruction.try_immediate(1).ok(), jump.mnemonic()),
            (Some(8), Mnemonic::Jb) | (Some(7), Mnemonic::Jbe))
}

type Leaves = BTreeMap<u32, Vec<Value>>;

fn verified_checkbox_label(image: &PeImage, target: u32, offsets: &[usize]) -> Result<Vec<Value>> {
    let tables = rtti_vt_candidates(image, ".?AVCECCheckBox@@");
    let [table] = tables.as_slice() else { return Ok(Vec::new()) };
    let (text, base) = image.text()?;
    let functions = image.functions()?;
    let mut leaves = Leaves::new();
    let mut chained_leaves = Leaves::new();
    for &offset in offsets {
        let Some(pre) = arg5_store(text, offset).filter(|&i| i >= 5) else { continue };
        let store = &text[pre - 5..pre];
        let chained = match store {
            [0x48, 0x89, 0x5c, 0x24, 0x28] => false,
            [0x4c, 0x89, 0x74, 0x24, 0x28] => true,
            _ => continue,
        };
        let call = base + offset as u32;
        let pre_rva = base + pre as u32;
        let Some(i) = function_index(&functions, call) else { continue };
        let RuntimeFunction { start, end, .. } = functions[i];
        if start > pre_rva - 5 || call >= end || end - start > 1024 { continue }
        let body = popup_function(image, &functions, start)?;
        let Ok(p) = body.binary_search_by_key(&pre_rva, |op| op.address) else { continue };
        let Ok(c) = body.binary_search_by_key(&call, |op| op.address) else { continue };
        let Some(after) = body.get(c + 1) else { continue };
        if p == 0 || body[p - 1].address != pre_rva - 5 || body[p - 1].mnemonic() != Mnemonic::Mov
            || !body[c].calls(target) || after.address != call + 5 { continue }
        if chained {
            if !matches!(body[p].mnemonic(), Mnemonic::Movss | Mnemonic::Vmovss)
                || !chained_arguments(&body[p + 1..c], &body[c + 1..]) { continue }
        } else if pre + 6 != offset || body[p].mnemonic() != Mnemonic::Vmovss
            || after.mnemonic() != Mnemonic::Cmp || !after.qword_at(RBX, 0x18)
            || after.instruction.try_immediate(1).ok() != Some(7) { continue }
        let mut site = draw_site(text, base, offset)?;
        site["arg6_bytes"] = Value::String(hex(store));
        if chained {
            site["pre_bytes"] = Value::String(hex(&text[pre..offset]));
            chained_leaves.entry(start).or_default().push(site);
        } else {
            leaves.entry(start).or_default().push(site);
        }
    }
    if leaves.is_empty() && chained_leaves.is_empty() { return Ok(Vec::new()) }
    let methods = table_methods(image, *table)?.into_iter().filter_map(|method| {
        let f = functions[function_start_index(&functions, method)?];
        (method < f.end && f.end - method <= 4096).then_some((method, f.end))
    }).collect::<BTreeMap<_, _>>();
    if !chained_leaves.is_empty() {
        let callers = functions.iter().filter_map(|&function| {
            let owner = chained_owner(image, &functions, &methods, function)?;
            Some((function.start, function.end, owner))
        });
        if let Some(sites) = resolve_checkbox_callers(
            image, &functions, *table, callers, &chained_leaves, &leaves,
        )? {
            return Ok(sites);
        }
    }
    if leaves.is_empty() { return Ok(Vec::new()) }
    let callers = methods.into_iter().map(|(start, end)| (start, end, start));
    let sites = resolve_checkbox_callers(image, &functions, *table, callers, &leaves, &chained_leaves)?;
    Ok(sites.unwrap_or_default())
}

// Chained unwind records carry the complete parent entry. Verify it in the
// sorted x64 function table before walking up to a checkbox method.
fn chained_owner(
    image: &PeImage, functions: &[RuntimeFunction], methods: &BTreeMap<u32, u32>,
    mut function: RuntimeFunction,
) -> Option<u32> {
    for _ in 0..8 {
        if function.unwind == 0 { return None }
        let header = image.read_rva(function.unwind, 4).ok()?;
        if header[0] >> 3 != 4 { return None }
        let slots = (u32::from(header[2]) + 1) & !1;
        let tail = function.unwind.checked_add(4 + 2 * slots)?;
        let parent = RuntimeFunction::parse(image.read_rva(tail, 12).ok()?.first_chunk()?);
        function = functions[function_start_index(functions, parent.start)?];
        if function != parent { return None }
        if methods.contains_key(&parent.start) { return Some(parent.start) }
    }
    None
}

fn resolve_checkbox_callers(
    image: &PeImage,
    functions: &[RuntimeFunction],
    vtable_rva: u32,
    callers: impl IntoIterator<Item = (u32, u32, u32)>,
    candidates: &Leaves,
    other: &Leaves,
) -> Result<Option<Vec<Value>>> {
    let mut matched = None;
    let mut calls = Vec::new();
    let mut owners = BTreeSet::new();
    for (first, end, owner) in callers {
        if first >= end || end - first > 4096 { continue }
        let code = image.read_rva(first, (end - first) as usize)?;
        if !direct_calls(code, first).any(|(_, to)| candidates.contains_key(&to)) { continue }
        let Ok(body) = popup_function(image, functions, first) else { continue };
        for op in body.iter().filter(|op| op.is_call() && op.bytes[0] == 0xe8) {
            let Some(to) = op.direct_branch_target().filter(|to| candidates.contains_key(to)) else { continue };
            if matched.is_some_and(|previous| previous != to) { return Ok(Some(Vec::new())) }
            matched = Some(to);
            owners.insert(owner);
            calls.push(json!({"rva": op.address, "bytes": hex(op.bytes), "owner_rva": owner}));
        }
    }
    let Some(function) = matched else { return Ok(None) };
    let [site] = candidates[&function].as_slice() else { return Ok(Some(Vec::new())) };
    if other.contains_key(&function) { return Ok(Some(Vec::new())) }
    let mut owner_values = Vec::with_capacity(owners.len());
    for owner in owners {
        owner_values.push(json!({"rva": owner, "bytes": hex(image.read_rva(owner, 16)?)}));
    }
    let mut site = site.clone();
    site["checkbox_scope"] = json!({
        "entry_rva": function, "entry_bytes": hex(image.read_rva(function, 16)?),
        "vtable_rva": vtable_rva, "owners": owner_values, "calls": calls,
    });
    Ok(Some(vec![site]))
}

fn popup_export<'a>(exports: &Exports<'a>, prefixes: &[&[u8]]) -> Result<(&'a [u8], u32)> {
    unique(exports.iter().filter(|(name, _)| prefixes.iter().any(|p| name.starts_with(p))))
        .map(|(name, rva)| (*name, *rva))
        .ok_or_else(|| mismatch("popup display export unavailable or ambiguous"))
}

fn default_tdb_path(afterfxlib: &Path) -> PathBuf {
    afterfxlib
        .parent()
        .unwrap_or_else(|| Path::new("."))
        .join("TDB.dll")
}

pub fn popup_path_helpers(path: &Path, tdb_path: Option<&Path>) -> Result<Value> {
    let tdb = PeImage::open(
        tdb_path
            .map(Path::to_path_buf)
            .unwrap_or_else(|| default_tdb_path(path)),
    )?;
    let exports = tdb.export_refs()?;
    let specs: [(&str, &[u8]); 5] = [
        ("length", b"?GetLength@TDB_StreamIDPath@@QEBAIXZ"),
        (
            "component",
            b"?GetComponent@TDB_StreamIDPath@@QEBAAEBVTDB_StreamID@@I@Z",
        ),
        (
            "match",
            b"?GetMatchName@TDB_StreamID@@QEBAAEBVTDB_MatchName@@XZ",
        ),
        ("name", b"?GetName@TDB_MatchName@@QEBAPEBEXZ"),
        ("dtor", b"??1TDB_StreamIDPath@@UEAA@XZ"),
    ];
    let mut helpers = serde_json::Map::new();
    for (key, prefix) in specs {
        let (name, rva) = popup_export(&exports, &[prefix])?;
        helpers.insert(key.to_owned(), symbol(&tdb, name, rva, 12)?);
    }
    Ok(Value::Object(helpers))
}

fn returns_path(body: &[Decoded], reg: Register) -> bool {
    body.iter().take(12).any(|op| op.mov(reg, RDX))
        && body.iter().rev().take(12).any(|op| op.mov(RAX, reg))
}

fn classic_stream_path(image: &PeImage, exports: &Exports, functions: &[RuntimeFunction]) -> Result<(Value, u32)> {
    let (name, getter) = popup_export(exports, &[b"?StreamPath@CECStream@@UEAA?AVTDB_StreamIDPath@@XZ"])?;
    let ops = popup_function(image, functions, getter)?;
    if ![RDI, RSI].into_iter().any(|reg| returns_path(&ops, reg)) {
        return Err(mismatch("classic stream path return ABI changed"));
    }
    Ok((symbol(image, name, getter, 32)?, getter))
}

fn symbol(image: &PeImage, name: &[u8], rva: u32, len: usize) -> Result<Value> {
    Ok(json!({"name": String::from_utf8_lossy(name), "bytes": hex(image.read_rva(rva, len)?)}))
}

/// The title override must return its stream path through the same vtable slot as CECStream.
pub fn effect_title_owner_profile(path: &Path, tdb_path: Option<&Path>) -> Result<Value> {
    let image = PeImage::open(path)?;
    let exports = image.export_refs()?;
    let functions = image.functions()?;
    let (_, getter) = classic_stream_path(&image, &exports, &functions)?;
    let base_tables = rtti_vt_candidates(&image, ".?AVCECStream@@");
    let title_tables = rtti_vt_candidates(&image, ".?AVCECTitle@@");
    if base_tables.len() != 1 || title_tables.len() != 1 {
        return Err(mismatch("effect title class layout unavailable"));
    }
    let base_table = base_tables[0];
    let table = title_tables[0];
    let (text, base) = image.text()?;
    let mut slots = Vec::new();
    for slot in (0..0x1000).step_by(8) {
        let method = image
            .u64_rva(base_table + slot)?
            .wrapping_sub(image.image_base) as u32;
        if !(base..base + text.len() as u32).contains(&method) {
            break;
        }
        if method == getter {
            slots.push(slot);
        }
    }
    if slots.len() != 1 {
        return Err(mismatch("effect title path slot unavailable or ambiguous"));
    }
    let slot = slots[0];
    let override_rva = image.u64_rva(table + slot)?.wrapping_sub(image.image_base) as u32;
    let body = popup_function(&image, &functions, override_rva)?;
    if !returns_path(&body, RSI) {
        return Err(mismatch("effect title path return ABI changed"));
    }
    let helpers = popup_path_helpers(path, tdb_path)?;
    if helpers["length"]["bytes"].as_str() != Some("488bc1488b4910482b480848") {
        return Err(mismatch("effect title path bounds layout changed"));
    }
    Ok(json!({
        "table": table,
        "path_slot": slot,
        "path_rva": override_rva,
        "path_bytes": hex(image.read_rva(override_rva, 32)?),
        "helpers": helpers,
        "caption": effect_title_caption_layout(&image, &exports)?,
    }))
}

fn effect_title_caption_layout(image: &PeImage, exports: &Exports) -> Result<Value> {
    let (_, getter) = popup_export(exports, &[b"?GetName@CTopicPane@@"])?;
    let (_, setter) = popup_export(exports, &[b"?SetName@CTopicPane@@"])?;
    let get_code = image.read_rva(getter, 38)?;
    // 40 53 48 83 EC <stack> 48 8B 49 <topic> 48 8B DA E8 <rel32>
    // 48 8B D0 48 8B CB E8 <rel32> 48 8B C3 48 83 C4 <stack> 5B C3
    let prefix = [0x40, 0x53, 0x48, 0x83, 0xEC];
    if get_code.get(..5) != Some(prefix.as_slice()) {
        return Err(mismatch("effect title getter prologue changed"));
    }
    let stack = get_code[5];
    if !matches!(stack, 0x20 | 0x30)
        || get_code.get(6..9) != Some(&[0x48, 0x8B, 0x49])
        || get_code.get(10..13) != Some(&[0x48, 0x8B, 0xDA])
        || get_code.get(13) != Some(&0xE8)
        || get_code.get(18..25) != Some(&[0x48, 0x8B, 0xD0, 0x48, 0x8B, 0xCB, 0xE8])
        || get_code.get(29..32) != Some(&[0x48, 0x8B, 0xC3])
        || get_code.get(32..35) != Some(&[0x48, 0x83, 0xC4])
        || get_code.get(35) != Some(&stack)
        || get_code.get(36..38) != Some(&[0x5B, 0xC3])
    {
        return Err(mismatch("effect title getter ABI changed"));
    }
    let topic_offset = get_code[9];
    let set_code = image.read_rva(setter, 9)?;
    let expected_set = [0x48, 0x83, 0xEC, 0x28, 0x48, 0x8B, 0x49, topic_offset, 0xE8];
    if set_code != expected_set {
        return Err(mismatch(
            "effect title getter and setter no longer share a topic layout",
        ));
    }
    let rel = i32::from_le_bytes(
        get_code[14..18]
            .try_into()
            .expect("checked getter displacement"),
    );
    let reference_rva = (getter as i64 + 18 + rel as i64) as u32;
    let reference = image.read_rva(reference_rva, 5)?;
    if reference.get(..3) != Some(&[0x48, 0x8D, 0x41]) || reference.get(4) != Some(&0xC3) {
        return Err(mismatch("effect title string reference ABI changed"));
    }
    let string_offset = reference[3];
    Ok(json!({
        "topic_offset": topic_offset,
        "string_offset": string_offset,
        "getter_bytes": hex(get_code),
        "setter_bytes": hex(set_code),
        "reference_rva": reference_rva,
        "reference_bytes": hex(reference),
    }))
}

pub fn classic_text_profile(path: &Path, sites: &[Value]) -> Result<Value> {
    classic_text_sites(path, sites.iter())
}

pub fn classic_text_sites<'a>(path: &Path, sites: impl Iterator<Item = &'a Value>) -> Result<Value> {
    classic_text_from_image(&PeImage::open(path)?, sites)
}

pub(crate) fn classic_text_from_image<'a>(image: &PeImage, sites: impl Iterator<Item = &'a Value>) -> Result<Value> {
    let exports = image.export_refs()?;
    let functions = image.functions()?;
    let (path_reader, _) = classic_stream_path(image, &exports, &functions)?;
    let (_, methods) = virtual_methods(image, ".?AVCECStream@@")?;
    let mut owners = serde_json::Map::new();
    for site in sites {
        let (Some(call), Some(pre)) = (site["call_rva"].as_u64(), site["pre_rva"].as_u64()) else { continue };
        let (Ok(call), Ok(pre)) = (u32::try_from(call), u32::try_from(pre)) else { continue };
        let Some(index) = function_index(&functions, call) else { continue };
        let RuntimeFunction { start, end, .. } = functions[index];
        if start < pre && pre < call && call < end && methods.contains(&start) {
            owners.insert(call.to_string(), json!({"rva": start, "bytes": hex(image.read_rva(start, 16)?)}));
        }
    }
    Ok(json!({
        "path": path_reader,
        "helpers": popup_path_helpers(&image.path, None)?,
        "owners": owners,
    }))
}

fn virtual_methods(image: &PeImage, class_name: &str) -> Result<(u32, Vec<u32>)> {
    let tables = rtti_vt_candidates(image, class_name);
    if tables.len() != 1 {
        return Err(mismatch("classic popup vtable unavailable or ambiguous"));
    }
    Ok((tables[0], table_methods(image, tables[0])?))
}

fn table_methods(image: &PeImage, table: u32) -> Result<Vec<u32>> {
    let (code, base) = image.text()?;
    Ok((0..0x500).step_by(8)
        .map_while(|offset| method_rva(image, table.checked_add(offset)?))
        .take_while(|&rva| rva >= base && ((rva - base) as usize) < code.len()).collect())
}

pub fn classic_popup_paint_profile(path: &Path) -> Result<Value> {
    classic_popup_from_image(&PeImage::open(path)?)
}

pub(crate) fn classic_popup_from_image(image: &PeImage) -> Result<Value> {
    let exports = image.export_refs()?;
    let (owner_name, owner) = popup_export(
        &exports,
        &[b"?Draw@CECStream@@UEAAXPEAVDrawbot@drawbot@dvaui@@@Z"],
    )?;
    let functions = image.functions()?;
    let (path_reader, _) = classic_stream_path(image, &exports, &functions)?;
    let (owner_table, owner_methods) = virtual_methods(image, ".?AVCECPopup@@")?;
    if !owner_methods.contains(&owner) {
        return Err(mismatch("classic popup no longer uses CECStream::Draw"));
    }
    let slot = image.import_slot(b"dvaui.dll", DVAUI_POPUP_DRAW)?
        .ok_or_else(|| mismatch("classic popup paint import unavailable or ambiguous"))?;
    let (_, control_methods) = virtual_methods(image, ".?AVCPopupControl@@")?;
    let mut control_targets = BTreeSet::new();
    for method in control_methods {
        let Ok(body) = popup_function(image, &functions, method) else { continue };
        control_targets.extend(body.iter().filter(|op| op.bytes[0] == 0xe8).filter_map(Decoded::direct_branch_target));
    }
    // Only direct callees of CPopupControl methods can own the paint call.
    let mut site = None;
    for target in control_targets {
        let Ok(body) = popup_function(image, &functions, target) else { continue };
        for op in body {
            if op.is_call() && op.bytes.len() == 6 && op.bytes.starts_with(&[0xff, 0x15])
                && op.instruction.ip_rel_memory_address() == u64::from(slot) {
                if site.is_some() { return Err(mismatch("classic popup paint callsite ambiguous")) }
                site = Some(op);
            }
        }
    }
    let site = site.ok_or_else(|| mismatch("classic popup paint callsite unavailable"))?;
    Ok(json!({
        "owner": symbol(image, owner_name, owner, 16)?,
        "owner_vtable": owner_table,
        "path": path_reader,
        "helpers": popup_path_helpers(&image.path, None)?,
        "draw": String::from_utf8_lossy(DVAUI_POPUP_DRAW).into_owned(),
        "call_rva": site.address,
        "call_bytes": hex(site.bytes),
    }))
}

pub fn popup_draw_profile(
    path: &Path,
    sha: Option<&str>,
    allow_unknown: bool,
    scoped: bool,
) -> Result<Value> {
    let (image, sha) = verified_image(path, sha, "dvaui", allow_unknown)?;
    let known = build("dvaui", &sha);
    let exports = image.export_refs()?;
    let (getter, rva) = popup_export(&exports, &[b"?GetString@DrawPopupParameters@controls@dvaui@@QEBAAEBV?$basic_string@_W"])?;
    let offset = string_offset(code_at(&image, rva)?, false)?;
    if !(1..=0x1000).contains(&offset) || offset % 8 != 0 || known.is_some_and(|b| b.popup_offset != offset) {
        return Err(mismatch("popup paint wstring offset mismatch"));
    }
    let draws = [
        DVAUI_POPUP_DRAW,
        b"?Draw@UI_PopupButton@controls@dvaui@@SAXAEBVDrawPopupParameters@23@PEAVDrawbot@drawbot@3@@Z",
    ];
    let mut profile = json!({
        "kind":"dvaui_popup_paint", "module":"dvaui.dll", "path": abspath(path), "sha256": sha,
        "known_version": known.map_or("", |b| b.version), "verified_build": known.is_some(),
        "text_offset":offset, "len_offset":TEXT_LEN_OFFSET, "cap_offset":TEXT_CAP_OFFSET,
        "inline_capacity":TEXT_INLINE_CAPACITY, "gettext_export": String::from_utf8_lossy(getter),
        "draw_exports": draws.map(String::from_utf8_lossy),
    });
    let functions = scoped.then(|| image.functions()).transpose()?;
    let mut sources = Vec::new();
    let prefixes: [&[u8];2] = [b"?UI_Draw@UI_Popup@", b"?UI_Draw@UI_PopupButton@"];
    for (draw, prefix) in draws.into_iter().zip(prefixes) {
        let draw_rva = exports_rva(&exports, draw).ok_or_else(|| mismatch("popup draw export missing"))?;
        profile["draw_bytes"][String::from_utf8_lossy(draw).as_ref()] = prologue(&image, draw_rva)?;
        if let Some(functions) = &functions {
            let (name, source) = popup_export(&exports, &[prefix])?;
            let body = popup_function(&image, functions, source)?;
            let call = &body[popup_call_index(&body, draw_rva)?];
            sources.push(json!({
                "name": String::from_utf8_lossy(name), "bytes": prologue(&image, source)?,
                "return_offset": call.next_ip() - source,
            }));
        }
    }
    if scoped {
        profile["supplemental"] = json!(true);
        profile["paint_sources"] = Value::Array(sources);
    }
    Ok(profile)
}

fn code_at(image: &PeImage, rva: u32) -> Result<&[u8]> {
    let (code, base) = image.text()?;
    rva.checked_sub(base).and_then(|off| code.get(off as usize..))
        .ok_or_else(|| mismatch(format!("export {rva:#x} outside .text")))
}

fn prologue(image: &PeImage, rva: u32) -> Result<Value> {
    let bytes = code_at(image, rva)?.get(..12).ok_or_else(|| mismatch("truncated popup prologue"))?;
    Ok(Value::String(hex(bytes)))
}

fn string_offset(code: &[u8], short: bool) -> Result<i32> {
    match code {
        [0x48, 0x8d, 0x81, a, b, c, d, 0xc3, ..] => Ok(i32::from_le_bytes([*a, *b, *c, *d])),
        [0x48, 0x8d, 0x41, d, 0xc3, ..] if short => Ok(i32::from(*d as i8)),
        _ => Err(mismatch("unexpected string getter ABI")),
    }
}

fn label_slot(op: &Decoded) -> Option<(Register, Register, u32, u64, Register)> {
    let i = &op.instruction;
    (op.mnemonic() == Mnemonic::Lea).then(|| (
        i.memory_base(), i.memory_index(), i.memory_index_scale(), i.memory_displacement64(), i.memory_segment()
    ))
}

pub fn popup_label_profile(path: &Path) -> Result<Value> {
    popup_label_from_image(&PeImage::open(path)?)
}

pub(crate) fn popup_label_from_image(image: &PeImage) -> Result<Value> {
    let exports = image.export_refs()?;
    let (scope_name, scope) = popup_export(
        &exports,
        &[
            b"?RebuildPopupParamMenu@CLayer@@QEAAXAEBVTDB_StreamIDPath@@_NAEAVUI_MenuSpec@@",
            b"?RebuildPopupParamMenu@CLayer@@QEBA?AVUI_MenuSpec@@AEBVTDB_StreamIDPath@@",
        ],
    )?;
    let path_arg = if contains(scope_name, b"@@QEAAX") {
        1
    } else {
        2
    };
    let (_, leaf) = popup_export(
        &exports,
        &[
            b"?MakePopupData@CLayer@@AEBA?AVUI_MenuSpec@@AEBUPF_ParamDef@@",
            b"?GetPopupData@CLayer@@AEAAXAEBUPF_ParamDef@@AEAVUI_MenuSpec@@",
        ],
    )?;
    let (_, getter) = popup_export(&exports, &[b"?GetPopupItemString@CLayer@"])?;
    let functions = image.functions()?;
    let code = popup_function(image, &functions, leaf)?;
    let mut label = None;
    let mut conversion = None;
    for (index, op) in code.iter().enumerate().filter(|(_, op)| op.is_call()) {
        if op.calls(getter) {
            // Fifth argument is the address of the local string later passed in RDX.
            label = code[index.saturating_sub(13)..index].windows(2).rev().find_map(|pair| {
                let (load, store) = (&pair[0], &pair[1]);
                (store.mnemonic() == Mnemonic::Mov && store.qword_at(RSP, 0x20)
                    && store.instruction.op1_register() == load.instruction.op0_register())
                    .then(|| label_slot(load)).flatten()
            });
        } else if index >= 2 && op.bytes.starts_with(&[0xff, 0x15]) && let Some(slot) = label.take() {
            let (arg, dst) = (&code[index - 2], &code[index - 1]);
            if label_slot(arg) == Some(slot) && arg.instruction.op0_register() == RDX
                && dst.mnemonic() == Mnemonic::Lea && dst.instruction.op0_register() == RCX {
                if conversion.is_some() { return Err(mismatch("popup label conversion ambiguous")) }
                conversion = Some(op);
            }
        }
    }
    let call = conversion.ok_or_else(|| mismatch("popup label conversion unavailable"))?;
    let mut profile = json!({
        "scope_rva": scope, "scope_bytes": hex(image.read_rva(scope, 12)?),
        "path_arg": path_arg, "helpers": popup_path_helpers(&image.path, None)?,
        "call_rva": call.address, "call_bytes": hex(call.bytes), "ret_rva": call.next_ip(),
        "ret_bytes": hex(image.read_rva(call.next_ip(), 8)?),
    });
    match popup_stream_scopes(image, &exports, &functions, leaf, &image.path) {
        Ok(Value::Null) => (),
        Ok(scopes) => profile["stream_scopes"] = scopes,
        Err(error) => eprintln!("optional stream scopes unavailable: {error}"),
    }
    Ok(profile)
}

fn popup_stream_scopes(
    image: &PeImage,
    exports: &Exports,
    functions: &[RuntimeFunction],
    leaf: u32,
    path: &Path,
) -> Result<Value> {
    let tdb = PeImage::open(default_tdb_path(path))?;
    let tdb_exports = tdb.export_refs()?;
    let mut accessors = serde_json::Map::new();
    for (key, symbols, code) in [
        (
            "match",
            &[b"?GetMatchName@TDB_StreamBase@@QEBAAEBVTDB_MatchName@@XZ".as_slice()][..],
            "488d4108c3",
        ),
        (
            "parent",
            &[
                b"?GetParent@TDB_StreamBase@@QEBAPEBVTDB_StreamGroup@@XZ".as_slice(),
                b"?GetParent@TDB_StreamBase@@QEBAPEAVTDB_StreamGroup@@XZ".as_slice(),
            ][..],
            "488b4120c3",
        ),
    ] {
        let (name, rva) = popup_export(&tdb_exports, symbols)?;
        if hex(tdb.read_rva(rva, 5)?) != code {
            return Err(mismatch("popup stream owner layout changed"));
        }
        accessors.insert(
            key.to_owned(),
            json!({"name": String::from_utf8_lossy(name), "bytes": code}),
        );
    }
    let mut builders = Vec::new();
    for (symbol, argument, moved) in [
        (
            b"?BuildParamPopup@CLayer@@QEBAGAEBVTDB_Stream@@_NPEAVOS_Menu@utility@dvaui@@1@Z"
                .as_slice(),
            1,
            RDX,
        ),
        (
            b"?MakePopupData@CLayer@@QEBA?AVUI_MenuSpec@@AEBVTDB_Stream@@_N1@Z".as_slice(),
            2,
            R8,
        ),
    ] {
        let (_, rva) = match popup_export(exports, &[symbol]) {
            Ok(value) => value,
            Err(_) => continue,
        };
        let Ok(body) = popup_function(image, &functions, rva) else {
            continue;
        };
        let Ok(index) = popup_call_index(&body, leaf) else {
            continue;
        };
        if !body[..index]
            .iter()
            .any(|instruction| instruction.mov(RCX, moved))
        {
            continue;
        }
        let site = &body[index];
        builders.push(json!({
            "rva": rva,
            "bytes": hex(image.read_rva(rva, 16)?),
            "argument": argument,
            "call_rva": site.address,
            "call_bytes": hex(site.bytes),
        }));
    }
    legacy_popup_stream_scopes(image, exports, functions, leaf, &mut builders)?;
    if builders.is_empty() {
        return Ok(Value::Null);
    }
    Ok(json!({"accessors": accessors, "builders": builders}))
}

fn legacy_popup_stream_scopes(
    image: &PeImage,
    exports: &Exports,
    functions: &[RuntimeFunction],
    leaf: u32,
    builders: &mut Vec<Value>,
) -> Result<()> {
    let getter = b"?GetParamDef@TDB_StreamBase@@QEAAPEAUPF_ParamDef@@XZ";
    let Some(param_def_slot) = image.import_slot(b"tdb.dll", getter)? else { return Ok(()) };

    let param_builder = popup_export(
        exports,
        &[b"?BuildParamPopup@CLayer@@QEAAGAEBUPF_ParamDef@@_NPEAVOS_Menu@utility@dvaui@@"],
    )
    .ok()
    .map(|(_, rva)| rva)
    .filter(|rva| {
        popup_function(image, functions, *rva)
            .is_ok_and(|body| popup_call_index(&body, leaf).is_ok())
    });

    // The legacy CLayer stream overloads obtain the parameter definition and
    // tail-call the menu builder. Only the entry still has the owning stream.
    for (symbol, target) in [
        (
            b"?BuildParamPopup@CLayer@@QEAAGQEAVTDB_Stream@@_NPEAVOS_Menu@utility@dvaui@@"
                .as_slice(),
            param_builder,
        ),
        (
            b"?GetPopupData@CLayer@@QEAAXQEAVTDB_Stream@@AEAVUI_MenuSpec@@".as_slice(),
            Some(leaf),
        ),
    ] {
        let (Some(target), Ok((_, rva))) = (target, popup_export(exports, &[symbol])) else {
            continue;
        };
        let Ok(body) = popup_function(image, functions, rva) else {
            continue;
        };
        let Some(transfer) = body.last().filter(|instruction| {
            instruction.bytes.starts_with(&[0xe9])
                && instruction.direct_branch_target() == Some(target)
        }) else {
            continue;
        };
        let verified = body.windows(3).any(|window| {
            window[0].bytes == [0x48, 0x8b, 0xca]
                && window[1..].iter().any(|instruction| {
                    instruction.bytes.starts_with(&[0xff, 0x15])
                        && instruction.instruction.ip_rel_memory_address()
                            == u64::from(param_def_slot)
                })
        });
        if verified {
            builders.push(json!({
                "rva": rva,
                "bytes": hex(image.read_rva(rva, 16)?),
                "argument": 1,
                "call_rva": transfer.address,
                "call_bytes": hex(transfer.bytes),
            }));
        }
    }
    Ok(())
}

pub fn text_draw_profile(path: &Path, sha: Option<&str>, allow_unknown: bool) -> Result<Value> {
    let (image, sha) = verified_image(path, sha, "dvaui", allow_unknown)?;
    let exports = image.export_refs()?;
    let known = build("dvaui", &sha);
    let source_draw = b"?UI_Draw@UI_StaticText@controls@dvaui@@MEBAXPEAVDrawbot@drawbot@3@@Z";
    let source_rva = exports_rva(&exports, source_draw).ok_or_else(|| mismatch("UI_StaticText source draw export missing"))?;
    let draw = unique(exports.iter().filter(|(name, _)| *name == DVAUI_DRAW_EXPORT))
        .ok_or_else(|| mismatch("UI_StaticText::Draw unavailable or ambiguous"))?;
    let (getter, rva) = popup_export(&exports, &[DVAUI_GETTEXT_PREFIX])?;
    let disp = string_offset(code_at(&image, rva)?, true)?;
    if disp <= 0 || disp % 8 != 0 || known.is_some_and(|b| b.text_offset != disp) {
        return Err(mismatch(format!("unexpected text offset {disp:#x}")));
    }
    let code = code_at(&image, draw.1)?;
    let pro = &code[..code.len().min(0x18)];
    if !pro.starts_with(&[0x48, 0x8b, 0xc4]) || !pro.windows(4).any(|w| {
        matches!(w, [0x48, 0x89, 0x58, 0x10 | 0x18]) && known.is_none_or(|b| b.text_store == w[3])
    }) {
        return Err(mismatch("UI_StaticText::Draw prologue or store missing"));
    }
    Ok(json!({
        "kind": "dvaui_text",
        "path": abspath(path),
        "sha256": sha,
        "known_version": known.map_or("", |b| b.version),
        "verified_build": known.is_some(),
        "module": "dvaui.dll",
        "draw_export": String::from_utf8_lossy(DVAUI_DRAW_EXPORT).into_owned(),
        "gettext_export": String::from_utf8_lossy(getter),
        "source_draw_export": String::from_utf8_lossy(source_draw).into_owned(),
        "source_draw_bytes": hex(image.read_rva(source_rva, 12)?),
        "source_class": ".?AVCECStaticTextElement@internal@ecp@@",
        "text_offset": disp,
        "len_offset": TEXT_LEN_OFFSET,
        "cap_offset": TEXT_CAP_OFFSET,
        "inline_capacity": TEXT_INLINE_CAPACITY,
    }))
}

pub fn checkbox_widget_profile(path: &Path) -> Result<Value> {
    let image = PeImage::open(path)?;
    let exports = image.export_refs()?;
    let (wrapper_name, wrapper) =
        popup_export(&exports, &[b"?UI_Draw@UI_Checkbox@controls@dvaui@@"])?;
    let (draw_name, draw) = popup_export(&exports, &[b"?Draw@UI_Checkbox@controls@dvaui@@"])?;
    let (getter_name, getter) = popup_export(
        &exports,
        &[b"?GetString@DrawCheckBoxParams@controls@dvaui@@QEBAAEBV?$basic_string@_W"],
    )?;
    let (parent_name, parent) =
        popup_export(&exports, &[b"?UI_GetParentNode@UI_Node@ui@dvaui@@QEBAPEBV"])?;
    let offset = string_offset(image.read_rva(getter, 8)?, false)?;
    if !(0x40..=0x400).contains(&offset) || offset % 8 != 0 {
        return Err(mismatch("checkbox draw buffer offset is not plausible"));
    }
    let functions = image.functions()?;
    let body = popup_function(&image, &functions, wrapper)?;
    let index = popup_call_index(&body, draw)?;
    let call = &body[index];
    let mut symbols = serde_json::Map::new();
    for (key, name, address, length) in [
        ("wrapper", wrapper_name, wrapper, 16usize),
        ("draw", draw_name, draw, 16),
        ("getter", getter_name, getter, 8),
        ("parent", parent_name, parent, 12),
    ] {
        symbols.insert(key.to_owned(), symbol(&image, name, address, length)?);
    }
    Ok(json!({
        "path": abspath(path),
        "text_offset": offset,
        "len_offset": TEXT_LEN_OFFSET,
        "cap_offset": TEXT_CAP_OFFSET,
        "inline_capacity": TEXT_INLINE_CAPACITY,
        "return_offset": call.next_ip() - wrapper,
        "symbols": symbols,
    }))
}

pub fn v2_path_export(image: &PeImage) -> Result<(Vec<u8>, u32)> {
    let exports = image.export_refs()?;
    let (name, rva) = popup_export(&exports, &[b"?GetStreamPath@CECStreamV2@internal@ecp@@"])?;
    validate_v2_path(image, rva)?;
    Ok((name.to_vec(), rva))
}

fn validate_v2_path(image: &PeImage, rva: u32) -> Result<()> {
    let getter = image.read_rva(rva, 27)?;
    let fixed: &[u8] = &[
        0x40, 0x53, 0x48, 0x83, 0xec, 0x30, 0x48, 0x8b, 0x01, 0x48, 0x8b, 0xda, 0xff, 0x90,
    ];
    let tail: &[u8] = &[0x48, 0x8b, 0xc3, 0x48, 0x83, 0xc4, 0x30, 0x5b, 0xc3];
    if !getter.starts_with(fixed) || getter.get(18..27) != Some(tail) {
        return Err(mismatch("effect stream path return ABI changed"));
    }
    Ok(())
}

pub fn widget_stream_path_profile(afterfxlib: &Path, dvaui: &Path) -> Result<Value> {
    let host = PeImage::open(afterfxlib)?;
    let ui = PeImage::open(dvaui)?;
    let (path_name, path_rva) = v2_path_export(&host)?;
    let ui_exports = ui.export_refs()?;
    let (parent_name, parent) = popup_export(
        &ui_exports,
        &[b"?UI_GetParentNode@UI_Node@ui@dvaui@@QEBAPEBV"],
    )?;
    Ok(json!({
        "path": {
            "name": String::from_utf8_lossy(&path_name).into_owned(),
            "bytes": hex(host.read_rva(path_rva, 27)?),
        },
        "parent": {
            "name": String::from_utf8_lossy(&parent_name).into_owned(),
            "bytes": hex(ui.read_rva(parent, 12)?),
        },
        "helpers": popup_path_helpers(afterfxlib, None)?,
    }))
}

pub fn popup_menu_profile(path: &Path) -> Result<Value> {
    let folder = path.parent().unwrap_or_else(|| Path::new("."));
    let dvaui = PeImage::open(path)?;
    let afterfxlib = PeImage::open(folder.join("AfterFXLib.dll"))?;
    let tdb = PeImage::open(folder.join("TDB.dll"))?;
    let dvaui_exports = dvaui.export_refs()?;
    let host_exports = afterfxlib.export_refs()?;
    let tdb_exports = tdb.export_refs()?;
    let specs: [(&str, &[u8], &[u8]); 13] = [
        ("osbuilder", b"?DoPopupMenu@UI_Popup@controls@dvaui@@MEAAX", b"dvaui"),
        ("custom", b"?DoCustomDrawnFlyoutMenu@UI_Popup@", b"dvaui"),
        ("flyoutitem", b"?CreateFlyoutMenuItem@UI_Popup@", b"dvaui"),
        ("flyoutctor", b"??0BasicMenuItem@controls@dvaui@@QEAA@HAEBV?$basic_string@E", b"dvaui"),
        ("osappend", b"?AppendItem@OS_Menu@utility@dvaui@@UEAAHAEBV?$basic_string@_WU?$char_traits@_W@std@@U?$STLAllocator@_W@allocator@dvacore@@@std@@V?$IntrusivePtr", b"dvaui"),
        ("items", b"?GetItems@UI_Popup@", b"dvaui"),
        ("parent", b"?UI_GetParentNode@UI_Node@ui@dvaui@@QEBAPEBV", b"dvaui"),
        ("path", b"?GetStreamPath@CECStreamV2@internal@ecp@@", b"afterfxlib"),
        ("dtor", b"??1TDB_StreamIDPath@@", b"tdb"),
        ("length", b"?GetLength@TDB_StreamIDPath@@", b"tdb"),
        ("component", b"?GetComponent@TDB_StreamIDPath@@", b"tdb"),
        ("match", b"?GetMatchName@TDB_StreamID@@", b"tdb"),
        ("name", b"?GetName@TDB_MatchName@@", b"tdb"),
    ];
    let mut symbols = serde_json::Map::new();
    let mut address = BTreeMap::new();
    let mut add = |key: &'static str, prefix: &[u8], kind: &[u8]| -> Result<()> {
        let (image, exports) = match kind {
            b"dvaui" => (&dvaui, &dvaui_exports),
            b"afterfxlib" => (&afterfxlib, &host_exports),
            _ => (&tdb, &tdb_exports),
        };
        let (name, rva) = popup_export(exports, &[prefix])?;
        let mut data = symbol(image, name, rva, 12)?;
        data["module"] = json!(String::from_utf8_lossy(kind));
        symbols.insert(key.to_owned(), data);
        address.insert(key, rva);
        Ok(())
    };
    for (key, prefix, kind) in specs { add(key, prefix, kind)?; }
    if dvaui_exports
        .iter()
        .any(|(name, _)| name.starts_with(b"?BuildUIMenuFromItems@UI_Popup@"))
    {
        for (key, prefix) in [
            ("builder", b"?BuildUIMenuFromItems@UI_Popup@".as_slice()),
            (
                "append",
                b"?AppendItem@UI_Menu@controls@dvaui@@QEAA?AV?$IntrusivePtr@VUI_MenuItem@"
                    .as_slice(),
            ),
        ] {
            add(key, prefix, b"dvaui")?;
        }
    }
    validate_v2_path(&afterfxlib, address["path"])?;
    if symbols["length"]["bytes"] != "488bc1488b4910482b480848" {
        return Err(mismatch("effect popup path bounds layout changed"));
    }
    let functions = dvaui.functions()?;
    let return_ip = |from: &str, to: &str| -> Result<u32> {
        let body = popup_function(&dvaui, &functions, address[from])?;
        Ok(body[popup_call_index(&body, address[to])?].next_ip())
    };
    let osbuilder = address["osbuilder"];
    let body = popup_function(&dvaui, &functions, osbuilder)?;
    let call = unique(body.windows(3).filter(|ops| {
        ops[2].bytes == [0xff, 0x50, 0x38]
            && ops[0].mnemonic() == Mnemonic::Mov && ops[0].instruction.op0_register() == RDX
            && ops[1].mnemonic() == Mnemonic::Mov && ops[1].instruction.op0_register() == RCX
    })).ok_or_else(|| mismatch("OS popup menu label callsite unavailable or ambiguous"))?;
    let item = return_ip("custom", "flyoutitem")?;
    let step = dvaui.read_rva(item, 8)?;
    let stride = u32::from_le_bytes(step[4..].try_into().unwrap());
    if !step.starts_with(&[0x90, 0x48, 0x81, 0xc3])
        || !(32..=2048).contains(&stride)
        || stride % 8 != 0
    {
        return Err(mismatch("popup descriptor stride changed"));
    }
    let mut profile = json!({
        "descriptor_stride": stride, "flyout_item_return_offset": item - address["custom"],
        "flyout_ctor_return_offset": return_ip("flyoutitem", "flyoutctor")? - address["flyoutitem"],
        "os_builder_bytes": symbols["osbuilder"]["bytes"], "os_label_return_offset": call[2].next_ip() - osbuilder,
    });
    if let Some(builder) = address.get("builder") {
        profile["builder_bytes"] = symbols["builder"]["bytes"].clone();
        profile["label_return_offset"] = json!(return_ip("builder", "append")? - builder);
    }
    profile["symbols"] = Value::Object(symbols);
    Ok(profile)
}

#[cfg(test)]
mod draw_families {
    use super::*;

    const NAME_2021_PLUS: &str = "?EDB_DrawString@@YAXPEAVDrawbot@drawbot@dvaui@@AEBVColorRGBA@23@\
        PEBUFontInterface@23@MMAEBV?$basic_string@_WU?$char_traits@_W@std@@U?$STLAllocator@_W@allocator@dvacore@@@std@@W4TextAlignment@23@W4TextTruncation@23@M@Z";
    const NAME_2020: &str = "?EDB_DrawString@@YAXPEAVDrawbot@drawbot@dvaui@@AEBVColorRGBA@23@\
        PEBUFontInterface@23@MMAEBV?$basic_string@_WU?$char_traits@_W@std@@U?$SBAAllocator@_W@allocator@dvacore@@@std@@W4TextAlignment@23@W4TextTruncation@23@M@Z";
    const NAME_2018: &str = "?EDB_DrawString@@YAXPEAVDrawbot@drawbot@dvaui@@AEBVColorRGBA@23@\
        PEBUFontInterface@23@MMAEBV?$basic_string@_WU?$char_traits@_W@std@@V?$STLAllocator@_W@SmallBlockAllocator@utility@dvacore@@@std@@W4TextAlignment@23@W4TextTruncation@23@M@Z";

    #[test]
    fn draw_signatures_are_allocator_specific() {
        assert_eq!(sha256_bytes(NAME_2021_PLUS.as_bytes()), EDB_SIGNATURE_SHA256);
        assert_eq!(sha256_bytes(NAME_2020.as_bytes()), EDB_2020_SHA256);
        for name in [
            NAME_2018,
            "?EDB_DrawString@@YAXXZ",
            &NAME_2020.replace("SBAAllocator", "allocator"),
        ] {
            let sha = sha256_bytes(name.as_bytes());
            assert_ne!(sha, EDB_2020_SHA256);
            assert_ne!(sha, EDB_SIGNATURE_SHA256);
        }
    }

    #[test]
    fn ae_2020_requires_valid_sha_and_supported_call_shape() {
        let old = draw_anchor(true);
        let current = draw_anchor(false);
        assert_eq!(old.len(), ANCHOR_BEFORE + ANCHOR_AFTER);
        assert_eq!(old[ANCHOR_BEFORE], 0xe8);
        let site = draw_site(&old, 0, ANCHOR_BEFORE).unwrap();
        assert_eq!(site["pre_bytes"], "f30f11442420");
        assert_eq!(site["call_bytes"], "e86156f0ff");
        assert_ne!(old, current);
        assert_eq!(difflib::ratio(&old, &old), 1.0);
        for version in ["17.7.0.45", AE_2020_DRAW_BUILD] {
            let absent = adapter_draw_candidate(Path::new("absent.dll"), "", version);
            assert!(matches!(
                absent, Err(ProfileError::Mismatch(message)) if message.contains("SHA-256")
            ));
        }
        let missing = adapter_draw_candidate(Path::new("absent.dll"), &"0".repeat(64), "17.7.0.45");
        assert!(matches!(
            missing, Err(ProfileError::Mismatch(message)) if message.contains("cannot read absent.dll")
        ));
    }
}
