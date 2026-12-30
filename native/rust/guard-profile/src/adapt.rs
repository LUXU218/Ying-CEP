//! Read-only evidence for a local AE adapter candidate.
//!
//! The static profile has no verified live registry offset. The caller must
//! cross-check it against the running editor before enabling it.
//!
//! The registry recognition follows the deterministic MSVC evidence used by
//! After-Effects-Plugin-Localizer (MIT, Copyright (c) 2026 verse).

use std::{fs, path::Path};

use iced_x86::{Mnemonic, OpKind, Register};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

use crate::{
    ProfileError, Result, disasm,
    pe::{PeImage, mismatch, sha256_file},
    profile::{
        AE_2020_DRAW_BUILD, POPUP_FIELD_OFFSET, adapter_draw_candidate, PARADE_CLASS, POPUP_CLASS,
        flt_vtable, rtti_vt_candidates, hex,
    },
};

const MAX_MODULE: u64 = 128 * 1024 * 1024;
const MAX_IMAGE: u32 = 256 * 1024 * 1024;
const EXECUTE: u32 = 0x2000_0000;
const WRITE: u32 = 0x8000_0000;
const SET_PARAM_DEF: &[u8] = b"?SetParamDef@TDB_StreamBase@@QEAAXAEBUPF_ParamDef@@@Z";
const COPY_PARAM_DEF: &str = "?PF_ParamDefStr_Copy@PF_ParamDefStr@@QEBAXAEBUPF_ParamDef@@PEAU2@@Z";

struct Module {
    image: PeImage,
    sha: String,
    exports: Vec<(Vec<u8>, u32)>,
}

impl Module {
    fn open(path: &Path) -> Result<Self> {
        let meta = fs::symlink_metadata(path).map_err(|source| ProfileError::Io {
            path: path.display().to_string(),
            source,
        })?;
        if !meta.is_file() || meta.len() > MAX_MODULE {
            return Err(mismatch(format!(
                "invalid adapter module: {}",
                path.display()
            )));
        }
        #[cfg(windows)]
        {
            use std::os::windows::fs::MetadataExt;
            if meta.file_attributes() & 0x400 != 0 {
                return Err(mismatch(format!(
                    "adapter module is a reparse point: {}",
                    path.display()
                )));
            }
        }
        let image = PeImage::open(path)?;
        if image.machine != 0x8664
            || !(1..=MAX_IMAGE).contains(&image.size_of_image)
            || image.raw.len() as u64 > MAX_MODULE
            || image
                .image_base
                .checked_add(u64::from(image.size_of_image))
                .is_none()
            || image.sections.iter().any(|section| {
                section
                    .vaddr
                    .checked_add(section.vsize)
                    .is_none_or(|end| end > image.size_of_image)
                    || (section.rawsz != 0
                        && u64::from(section.rawptr) + u64::from(section.rawsz)
                            > image.raw.len() as u64)
            })
        {
            return Err(mismatch(format!(
                "adapter module is not a valid x64 image: {}",
                path.display()
            )));
        }
        let export_end = image
            .export_dir
            .0
            .checked_add(image.export_dir.1)
            .filter(|end| *end <= image.size_of_image)
            .ok_or_else(|| mismatch("adapter export directory outside image"))?;
        let exports = image
            .exports()?
            .into_iter()
            .filter(|(_, rva)| !(image.export_dir.0..export_end).contains(rva))
            .collect();
        let sha = format!("{:x}", Sha256::digest(&image.raw));
        Ok(Self {
            image,
            sha,
            exports,
        })
    }

    fn verify_file(&self) -> Result<()> {
        if sha256_file(&self.image.path)? != self.sha {
            return Err(mismatch(format!(
                "adapter module changed during analysis: {}",
                self.image.path.display()
            )));
        }
        Ok(())
    }

    fn code(&self, rva: u32, size: u32) -> Result<&[u8]> {
        let end = rva
            .checked_add(size)
            .ok_or_else(|| mismatch("adapter code range overflow"))?;
        self.image
            .section(rva)
            .filter(|sect| {
                sect.characteristics & EXECUTE != 0
                    && end <= sect.vaddr.saturating_add(sect.rawsz)
                    && end <= self.image.size_of_image
            })
            .ok_or_else(|| mismatch("adapter code outside an executable file section"))?;
        self.image.read_rva(rva, size as usize)
    }

    fn symbol(&self, prefix: &[u8]) -> Option<u32> {
        unique(self.exports.iter().filter(|(name, _)| name.starts_with(prefix)).map(|(_, rva)| *rva))
    }

    fn exact_symbol(&self, symbol: &[u8]) -> Option<u32> {
        unique(self.exports.iter().filter(|(name, _)| name == symbol).map(|(_, rva)| *rva))
    }

    // Both registry and stream getters must return the member directly.
    fn getter(&self, rva: u32, base: Register) -> Option<u32> {
        let mut code = disasm::instructions(self.code(rva, 32).ok()?, rva);
        let load = code.next()?;
        if code.next()?.mnemonic() != Mnemonic::Ret { return None }
        match load.mnemonic() {
            Mnemonic::Mov => register_field(&load.instruction, base),
            Mnemonic::Lea if base == Register::RCX => register_field(&load.instruction, base),
            _ => None,
        }
    }
}

/// Derive an inactive adapter profile from the supplied installed modules.
///
/// `codec` is the optional MediaFoundation module used by builds that
/// delegate popup string storage to it. A failed optional channel leaves its
/// evidence fields empty while the independently proven registry is retained.
pub fn analyze_adapter(
    version: &str,
    afterfxlib: &Path,
    flt: &Path,
    tdb: &Path,
    codec: Option<&Path>,
) -> Result<Value> {
    Ok(analyze_adapter_detailed(version, afterfxlib, flt, tdb, codec)?.0)
}

/// 同 `analyze_adapter`，同时返回 `AfterFXLib.dll` 静态校验失败时的原始原因，
/// 避免守卫在自动适配失败时把真实原因吞成笼统的模块摘要不匹配。
pub fn analyze_adapter_detailed(
    version: &str,
    afterfxlib: &Path,
    flt: &Path,
    tdb: &Path,
    codec: Option<&Path>,
) -> Result<(Value, Option<String>)> {
    let parts: Vec<&str> = version.split('.').collect();
    let [major, minor, revision, build] = parts.as_slice() else {
        return Err(mismatch("adapter requires a four-part AE build"));
    };
    if !parts.iter().all(|part| part.parse::<u32>().is_ok()) {
        return Err(mismatch("adapter requires a numeric AE build"));
    }
    let host_version = if *revision == "0" {
        format!("{major}.{minor}x{build}")
    } else {
        format!("{major}.{minor}.{revision}x{build}")
    };
    let flt = Module::open(flt)?;
    let tdb = Module::open(tdb)?;
    let name = registry_getter(&flt, b"?GetEffectName_MB@FLT_FCSpec@@", 16)?;
    let match_name = registry_getter(&flt, b"?GetMatchName@FLT_FCSpec@@", 64)?;
    let category = registry_getter(&flt, b"?GetCategoryName@FLT_FCSpec@@", 96)?;
    let manager = registry_manager(&flt)?;
    let vtable = registry_vtable(&flt)?;
    let parent = optional_getter(&tdb, b"?GetParent@TDB_StreamBase@@", 32);
    let stream_match = optional_getter(&tdb, b"?GetMatchName@TDB_StreamBase@@", 8);
    let (group_vector, count_get, count_bytes, named_vector, named_map) =
        parameter_container(&tdb, parent, stream_match);
    let root_vtable = optional(flt_vtable(&flt.image, &flt.sha, PARADE_CLASS)).unwrap_or(0);
    let (draw, draw_error) = match Module::open(afterfxlib).and_then(|module| {
        adapter_draw_candidate(&module.image.path, &module.sha, version)?;
        Ok(module)
    }) {
        Ok(module) => (Some(module), None),
        Err(error) => {
            eprintln!("optional AE profile unavailable: {error}");
            (None, Some(error.to_string()))
        }
    };
    let mut popup_layout_verified = false;
    let mut popup_media_sha = String::new();
    if version != AE_2020_DRAW_BUILD
        && root_vtable != 0
        && count_get != 0
        && draw.is_some()
        && optional(flt_vtable(&flt.image, &flt.sha, POPUP_CLASS)).is_some()
    {
        if classic_popup_layout(&tdb) {
            popup_layout_verified = true;
        } else if let Some(media) = codec.and_then(|path| optional(Module::open(path)))
            && media_popup_layout(&tdb, &media)
        {
            media.verify_file()?;
            popup_layout_verified = true;
            popup_media_sha = media.sha;
        }
    }
    flt.verify_file()?;
    tdb.verify_file()?;
    if let Some(module) = &draw {
        module.verify_file()?;
    }
    Ok((json!({
        "version": version,
        "host_version": host_version,
        "flt_sha": flt.sha,
        "tdb_sha": tdb.sha,
        "manager": manager,
        "registry_vector": 0,
        "fc_vtable": vtable,
        "name_get": name,
        "match_get": match_name,
        "category_get": category,
        "parent_get": parent,
        "stream_match_get": stream_match,
        "count_get": count_get,
        "count_bytes": count_bytes,
        "display_get": tdb.symbol(b"?GetDisplayName@TDB_StreamBase@@").unwrap_or(0),
        "root_vtable": root_vtable,
        "group_vector": group_vector,
        "named_vector": named_vector,
        "named_map": named_map,
        "named_tree": false,
        "match_pool": 0,
        "display_cache": 0,
        "codec_sha": "",
        "native_dynamic": false,
        "encoding": if major.parse::<u32>().expect("numeric major") >= 26 { "utf8" } else { "mbcs" },
        "match_encoding": "",
        "enabled": false,
        "parameter_draw_sha": draw.map(|module| module.sha).unwrap_or_default(),
        "popup_layout_verified": popup_layout_verified,
        "popup_media_sha": popup_media_sha,
    }), draw_error))
}

pub(crate) fn optional<T>(result: Result<T>) -> Option<T> {
    result.inspect_err(|e| eprintln!("optional AE profile unavailable: {e}")).ok()
}

// Several decorated names may resolve to the same entry point.
fn unique(mut values: impl Iterator<Item = u32>) -> Option<u32> {
    let first = values.next()?;
    values.all(|v| v == first).then_some(first)
}

fn register_field(instruction: &iced_x86::Instruction, base: Register) -> Option<u32> {
    if instruction.op_count() != 2
        || instruction.op0_kind() != OpKind::Register
        || instruction.op0_register() != Register::RAX
        || instruction.op1_kind() != OpKind::Memory
        || instruction.memory_base() != base
        || instruction.memory_index() != Register::None
    {
        return None;
    }
    u32::try_from(instruction.memory_displacement64()).ok()
}

fn optional_getter(module: &Module, prefix: &[u8], offset: u32) -> u32 {
    // TDB has const and non-const parent getters. Only the getter whose
    // signature and field agree with the read-only layout is accepted.
    let candidates = module.exports.iter().filter_map(|(name, rva)| {
        (name.starts_with(prefix) && module.getter(*rva, Register::RCX) == Some(offset)).then_some(*rva)
    });
    if prefix == b"?GetParent@TDB_StreamBase@@" {
        candidates.min().unwrap_or(0)
    } else {
        unique(candidates).unwrap_or(0)
    }
}

fn registry_getter(module: &Module, prefix: &[u8], offset: u32) -> Result<u32> {
    let name = String::from_utf8_lossy(prefix);
    let symbol = module.symbol(prefix)
        .ok_or_else(|| mismatch(format!("missing or ambiguous registry getter {name}")))?;
    if module.getter(symbol, Register::RCX) != Some(offset) {
        return Err(mismatch(format!("unexpected registry member for {name}")));
    }
    Ok(symbol)
}

fn registry_manager(module: &Module) -> Result<u32> {
    let entry = unique(module.exports.iter().filter_map(|(name, rva)| {
        (name.starts_with(b"?FLTp_GetFCAddress@@") && name.ends_with(b"@@F@Z")).then_some(*rva)
    }))
    .ok_or_else(|| mismatch("missing or ambiguous FLTp_GetFCAddress"))?;
    let slots = disasm::instructions(module.code(entry, 256)?, entry)
        .take_while(|op| op.mnemonic() != Mnemonic::Ret)
        .filter(|op| op.is_call())
        .filter_map(|op| module.getter(op.direct_branch_target()?, Register::RIP))
        .filter(|&slot| module.image.section(slot).is_some_and(|s| s.characteristics & WRITE != 0));
    unique(slots).ok_or_else(|| mismatch("no unique effect registry manager"))
}

fn registry_vtable(module: &Module) -> Result<u32> {
    let image = &module.image;
    let entries = rtti_vt_candidates(image, ".?AVFLT_FCSpec@@\0").into_iter().filter_map(|rva| {
        if rva % 8 != 0 || image.section(rva)?.characteristics & WRITE != 0 { return None }
        let address = image.u64_rva(rva.checked_sub(8)?).ok()?;
        let locator = u32::try_from(address.checked_sub(image.image_base)?).ok()?;
        (image.u32_rva(locator.checked_add(20)?).ok()? == locator).then_some(rva)
    });
    unique(entries).ok_or_else(|| mismatch("no unique FLT_FCSpec primary vtable"))
}

fn parameter_container(
    module: &Module,
    parent: u32,
    stream_match: u32,
) -> (u32, u32, String, bool, u32) {
    let group_vector = indexed_group_vector(module).unwrap_or(0);
    let count = module
        .symbol(b"?GetNumStreams@TDB_NamedStreamGroup@@")
        .unwrap_or(0);
    if parent != 0
        && stream_match != 0
        && group_vector != 0
        && let Ok(code) = module.code(count, 19)
    {
        if code.starts_with(b"\x48\x8b\x81")
            && code[7..10] == *b"\x48\x2b\x81"
            && code[14..19] == *b"\x48\xc1\xf8\x03\xc3"
        {
            return (group_vector, count, hex(&code[..14]), true, group_vector + 8);
        }
        if code.starts_with(b"\x8b\x81")
            && code[6] == 0xc3
            && let Some(map) = unsigned(code, 2)
                .checked_sub(8)
                .filter(|offset| *offset <= 4096)
        {
            return (group_vector, count, hex(&code[..7]), false, map);
        }
    }
    (group_vector, 0, String::new(), false, 0x228)
}

fn indexed_group_vector(module: &Module) -> Option<u32> {
    let entry = module.symbol(b"?GetNumStreams@TDB_IndexedStreamGroup@@")?;
    let mut code = disasm::instructions(module.code(entry, 32).ok()?, entry);
    let (first, second, _) = (code.next()?, code.next()?, code.next()?);
    if first.mnemonic() != Mnemonic::Mov || second.mnemonic() != Mnemonic::Sub { return None }
    let end = register_field(&first.instruction, Register::RCX)?;
    let begin = register_field(&second.instruction, Register::RCX)?;
    (begin <= 4096 && end.checked_sub(begin) == Some(8)).then_some(begin)
}

/// Recheck the enabled profile's exact TDB and optional MediaFoundation
/// fingerprints and the popup reader/writer agreement before using offset 0x70.
pub fn verify_popup_layout(tdb: &Path, tdb_sha: &str, media: Option<(&Path, &str)>) -> Result<()> {
    let tdb = Module::open(tdb)?;
    if !tdb.sha.eq_ignore_ascii_case(tdb_sha) {
        return Err(mismatch("popup TDB fingerprint changed"));
    }
    if let Some((path, sha)) = media {
        let media = Module::open(path)?;
        if !media.sha.eq_ignore_ascii_case(sha) {
            return Err(mismatch("popup MediaFoundation fingerprint changed"));
        }
        if !media_popup_layout(&tdb, &media) {
            return Err(mismatch(
                "MediaFoundation popup option pointer layout changed",
            ));
        }
        media.verify_file()?;
    } else if !classic_popup_layout(&tdb) {
        return Err(mismatch("TDB popup option pointer layout changed"));
    }
    tdb.verify_file()
}

fn unsigned(code: &[u8], at: usize) -> u32 {
    u32::from_le_bytes(code[at..at + 4].try_into().expect("four matched bytes"))
}

fn relative(code: &[u8], at: usize) -> Option<u32> {
    u32::try_from(at + 4)
        .ok()?
        .checked_add_signed(unsigned(code, at) as i32)
}

fn find_patterns<'a>(code: &'a [u8], signature: &str) -> impl Iterator<Item = (usize, &'a [u8])> + use<'a> {
    let pattern: Vec<Option<u8>> = signature
        .split_ascii_whitespace()
        .map(|token| (token != "??").then(|| u8::from_str_radix(token, 16).expect("hex opcode")))
        .collect();
    code.windows(pattern.len())
        .enumerate()
        .filter(move |(_, bytes)| {
            pattern.iter().zip(*bytes).all(|(expected, actual)| expected.is_none_or(|byte| byte == *actual))
        })
}

fn one_pattern<'a>(code: &'a [u8], signature: &str) -> Option<(usize, &'a [u8])> {
    crate::profile::unique(find_patterns(code, signature))
}

fn branch(module: &Module, entry: u32, opcode: u8) -> Option<u32> {
    let code = module.code(entry, 5).ok()?;
    if code[0] != opcode {
        return None;
    }
    entry
        .checked_add(5)?
        .checked_add_signed(unsigned(code, 1) as i32)
}

fn classic_popup_layout(module: &Module) -> bool {
    const WRAPPER: &str = "48 8b c2 48 8d 51 ?? 48 8b c8 e9 ?? ?? ?? ??";
    const COPY: &str =
        "48 8b d7 48 8d 4c 24 ?? e8 ?? ?? ?? ?? 90 45 33 c0 48 8b d0 48 8b cb e8 ?? ?? ?? ??";
    const MASK_READ: &str = "8b 42 0c 83 f8 0f 0f 87 ?? ?? ?? ?? b9 90 80 00 00 0f a3 c1 0f 83 ?? ?? ?? ?? 48 8d 42 ?? 48 85 c0 0f 84 ?? ?? ?? ?? 48 8b 10";
    const MASK_WRITE: &str = "8b 41 0c 83 f8 0f 0f 87 ?? ?? ?? ?? ba 90 80 00 00 0f a3 c2 0f 83 ?? ?? ?? ?? 48 8d 59 ?? 48 85 db 0f 84 ?? ?? ?? ?? 48 8b 0b";
    let offsets = || -> Option<(u32, u32, u32)> {
        let entry = module.exact_symbol(SET_PARAM_DEF)?;
        let (_, wrapper) = one_pattern(module.code(entry, 15).ok()?, WRAPPER)?;
        let copy = branch(module, entry + 10, 0xe9)?;
        let (call, _) = one_pattern(module.code(copy, 240).ok()?, COPY)?;
        let reader = branch(module, copy + call as u32 + 8, 0xe8)?;
        let writer = branch(module, copy + call as u32 + 23, 0xe8)?;
        let read_code = module.code(reader, 160).ok()?;
        let write_code = module.code(writer, 100).ok()?;
        let embedded = u32::from(wrapper[6]);
        if let (Some((_, read)), Some((_, write))) = (
            one_pattern(read_code, MASK_READ),
            one_pattern(write_code, MASK_WRITE),
        ) {
            return Some((embedded, u32::from(read[29]), u32::from(write[29])));
        }
        let read = compare_offset(
            read_code,
            "8b 42 0c",
            &[
                "48 8d 0c 02 48 85 c9 74 ?? 48 8b 11",
                "4c 8d 34 02 4c 89 74 24 ?? 4d 85 f6 0f 84 ?? ?? ?? ?? 49 83 3e 00",
            ],
        )?;
        let write = compare_offset(
            write_code,
            "8b 41 0c",
            &[
                "48 8d 1c 01 48 85 db 0f 84 ?? ?? ?? ?? 48 8b 0b",
                "48 8d 1c 08 48 85 db 0f 84 ?? ?? ?? ?? 48 8b 0b",
            ],
        )?;
        Some((embedded, read, write))
    };
    offsets().is_some_and(|(embedded, read, write)| {
        read == write && u64::from(embedded) + u64::from(read) == POPUP_FIELD_OFFSET
    })
}

fn compare_offset(code: &[u8], prefix: &str, pointer_uses: &[&str]) -> Option<u32> {
    // Cases 4, 7 and 15 must reach the same member calculation, with the
    // rejected case branching beyond the dereference.
    const TYPE_CHECK: &str =
        "83 f8 04 74 0e 83 f8 07 74 09 83 f8 0f 0f 85 ?? ?? ?? ?? b8 ?? ?? ?? ??";
    let prefix_len = prefix.split_ascii_whitespace().count();
    let (at, matched) = crate::profile::unique(pointer_uses.iter().flat_map(|pointer| {
        find_patterns(code, &format!("{prefix} {TYPE_CHECK} {pointer}"))
    }))?;
    let skip = relative(code, at + prefix_len + 15)? as usize;
    (skip >= at + matched.len()).then(|| unsigned(matched, prefix_len + 20))
}

fn media_popup_layout(tdb: &Module, media: &Module) -> bool {
    media_popup_offsets(tdb, media).is_some_and(|(embedded, read, write)| {
        write == read && u64::from(embedded) + u64::from(read) == POPUP_FIELD_OFFSET
    })
}

fn media_popup_offsets(tdb: &Module, media: &Module) -> Option<(u32, u32, u32)> {
    const WRAPPER: &str = "48 89 5c 24 08 57 48 83 ec 20 48 8b fa 48 8b d9 e8 ?? ?? ?? ?? 4c 8d 43 ?? 48 8b d7 48 8b c8 48 8b 5c 24 30 48 83 c4 20 5f 48 ff 25 ?? ?? ?? ??";
    let entry = tdb.exact_symbol(SET_PARAM_DEF)?;
    let (_, wrapper) = one_pattern(tdb.code(entry, 48).ok()?, WRAPPER)?;
    let slot = entry
        .checked_add(48)?
        .checked_add_signed(unsigned(wrapper, 44) as i32)?;
    let imported = optional(tdb.image.import_slot(b"mediafoundation.dll", COPY_PARAM_DEF.as_bytes()))?;
    if imported != Some(slot) { return None }

    let reader = media.symbol(b"?PF_ParamDefStr_GetParamValueLabel@PF_ParamDefStr@@")?;
    let writer = media.symbol(b"?PF_ParamDefStr_SetParamValueLabel@PF_ParamDefStr@@")?;
    let copier = media.exact_symbol(COPY_PARAM_DEF.as_bytes())?;
    let calls = disasm::instructions(media.code(copier, 480).ok()?, copier)
        .take_while(|op| op.instruction.mnemonic() != Mnemonic::Ret)
        .filter(|op| op.is_call() && op.bytes.first() == Some(&0xe8))
        .filter_map(|op| op.direct_branch_target())
        .filter(|target| *target == reader || *target == writer);
    if !calls.eq([reader, writer]) {
        return None;
    }
    let read_code = media.code(reader, 170).ok()?;
    let read = compare_offset(
        read_code,
        "41 8b 40 0c",
        &["49 8d 14 00 48 85 d2 0f 84 ?? ?? ?? ?? 4c 8b 02"],
    )
    .or_else(|| media_compare_offset(read_code))?;
    let write = media_write_offset(media.code(writer, 700).ok()?)?;
    Some((u32::from(wrapper[24]), read, write))
}

fn media_compare_offset(code: &[u8]) -> Option<u32> {
    const TYPED_MEMBER: &str = "bf 0f 00 00 00 48 89 7a 18 40 88 32 c7 44 24 20 01 00 00 00 41 8b 40 0c 83 f8 04 74 0d 83 f8 07 74 08 3b c7 0f 85 ?? ?? ?? ?? 49 8b c8 b8 ?? ?? ?? ?? 48 03 c8 0f 84 ?? ?? ?? ?? 48 8b 09 48 85 c9 0f 84 ?? ?? ?? ??";
    let (begin, bytes) = one_pattern(code, TYPED_MEMBER)?;
    let reject = relative(code, begin + 38)?;
    let missing_address = relative(code, begin + 55)?;
    let missing_value = relative(code, begin + 67)?;
    (reject == missing_address
        && reject == missing_value
        && (begin + bytes.len()..512).contains(&(reject as usize)))
    .then(|| unsigned(bytes, 46))
}

fn media_write_offset(code: &[u8]) -> Option<u32> {
    const SETTER_FORMS: [(&str, &[u8], usize); 2] = [
        (
            "8b 42 0c 83 f8 04 74 0a 83 f8 07 74 05 83 f8 0f 75 04 4c 8d 6a ?? 4d 85 ed 0f 84 ?? ?? ?? ??",
            b"\x49\x89\x45\x00",
            21,
        ),
        (
            "8b 42 0c 83 f8 04 74 0d 83 f8 07 74 08 45 33 f6 83 f8 0f 75 04 4c 8d 72 ?? 4d 85 f6 0f 84 ?? ?? ?? ??",
            b"\x49\x89\x06",
            24,
        ),
    ];
    crate::profile::unique(SETTER_FORMS.iter().flat_map(|&(pattern, store, offset)| {
        find_patterns(code, pattern)
            .filter(move |(at, matched)| code[at + matched.len()..].windows(store.len()).any(|b| b == store))
            .map(move |(_, matched)| u32::from(matched[offset]))
    }))
}
