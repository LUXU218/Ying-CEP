//! Read-only view of the live effect registry in FLT.dll.

use std::path::Path;

use crate::{
    Error, Result,
    profile::{self, Profile},
    text,
    win::{self, Module, Process},
};

pub const RECORD_SIZE: usize = 160;
pub const MAX_RECORDS: u64 = 32768;

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RegistryRecord {
    pub display_name: String,
    pub match_name: String,
    pub category: String,
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct RegistrySnapshot {
    pub records: Vec<RegistryRecord>,
    pub unnamed: Vec<String>,
}

pub struct Registry<'a> {
    process: &'a Process,
    base: u64,
    profile: Profile,
    manager: u64,
}

impl<'a> Registry<'a> {
    pub fn open(process: &'a Process, data_root: Option<&Path>) -> Result<Self> {
        let modules = process.modules()?;
        let (flt, profile) = crate::verified_flt(process, &modules, data_root)?;
        Self::from_layout(process, flt.base, profile, Some(&modules))
    }

    pub(crate) fn from_layout(
        process: &'a Process,
        base: u64,
        profile: Profile,
        modules: Option<&[Module]>,
    ) -> Result<Self> {
        if profile.native_dynamic && let Some(modules) = modules {
            for (name, sha) in [
                ("tdb.dll", profile.tdb_sha.as_str()),
                ("u.dll", profile.codec_sha.as_str()),
            ] {
                if sha.is_empty() { continue; }
                const CHANGED: &str = "本机适配的依赖模块发生变化，请重新验证";
                let module = crate::find_module(modules, name)
                    .ok_or_else(|| Error::Message(CHANGED.into()))?;
                if win::digest_file(&module.path)? != sha {
                    return Err(Error::Message(CHANGED.into()));
                }
            }
        }
        for (rva, expected) in [
            (profile.name_get, &b"\x48\x8d\x41\x10\xc3"[..]),
            (profile.match_get, &b"\x48\x8d\x41\x40\xc3"[..]),
            (profile.category_get, &b"\x48\x8d\x41\x60\xc3"[..]),
        ] {
            let address = base.checked_add(rva).ok_or(Error::InvalidAddress(base))?;
            if process.read(address, expected.len())?.as_slice() != expected {
                return Err(Error::Message("AE 名称字段接口校验失败，未执行写入".into()));
            }
        }
        let manager = process.read_u64(
            base.checked_add(profile.manager).ok_or(Error::InvalidAddress(base))?,
        )?;
        Ok(Self { process, base, profile, manager })
    }

    pub fn profile(&self) -> &Profile { &self.profile }

    pub fn records(&self) -> Result<RegistrySnapshot> {
        let vector_offset = self.manager.checked_add(self.profile.registry_vector)
            .ok_or(Error::InvalidAddress(self.manager))?;
        let (begin, end) = self.process.read_vector(vector_offset)?;
        let span = end.saturating_sub(begin);
        if span % 16 != 0 || !(1..=MAX_RECORDS).contains(&(span / 16)) {
            return Err(Error::Message("AE 效果目录结构不符，未执行写入".into()));
        }
        let vector = self.process.read(begin, span as usize)?;
        let expected = self.base.checked_add(self.profile.fc_vtable).ok_or(Error::InvalidAddress(self.base))?;
        let encoding = &self.profile.encoding;
        let match_encoding = profile::match_encoding(&self.profile);
        let mut records = Vec::with_capacity(vector.len() / 16);
        let mut unnamed = Vec::new();
        let mut data = [0; RECORD_SIZE];
        for chunk in vector.as_chunks::<8>().0.iter().step_by(2) {
            let address = u64::from_le_bytes(*chunk);
            if address == 0 { continue; }
            self.process.read_into(address, &mut data)?;
            if data[..8] != expected.to_le_bytes() {
                return Err(Error::Message("AE 效果目录对象类型不符，未执行写入".into()));
            }
            let display = &data[16..64];
            let name = &data[64..96];
            let category = &data[96..];
            if [display, name, category].iter().any(|field| !field.contains(&0)) {
                return Err(Error::Message("AE 效果名称字段未终止，未执行写入".into()));
            }
            let display_name = text::decode_name(display, encoding);
            if text::nameless(name, match_encoding) {
                unnamed.push(display_name);
            } else {
                records.push(RegistryRecord {
                    display_name, match_name: text::decode_name(name, match_encoding),
                    category: text::decode_name(category, encoding),
                });
            }
        }
        Ok(RegistrySnapshot { records, unnamed })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::win::{Process, own_pid};

    fn put_u64(block: &mut [u8], offset: usize, value: u64) {
        block[offset..offset + 8].copy_from_slice(&value.to_le_bytes());
    }

    fn fixture() -> (Vec<u8>, Process) {
        let mut block = vec![0u8; 0x2000];
        let base = block.as_ptr() as u64;
        put_u64(&mut block, 0x100, base + 0x200);
        put_u64(&mut block, 0x220, base + 0x400);
        put_u64(&mut block, 0x228, base + 0x440);
        put_u64(&mut block, 0x400, base + 0x800);
        put_u64(&mut block, 0x410, base + 0x1000);
        put_u64(&mut block, 0x800, base + 0x800);
        block[0x810..0x815].copy_from_slice(b"Glow\0");
        block[0x840..0x847].copy_from_slice(b"S_Glow\0");
        block[0x860..0x869].copy_from_slice(b"Sapphire\0");
        put_u64(&mut block, 0x1000, base + 0x800);
        block[0x1010..0x1017].copy_from_slice(b"Mosaic\0");
        block[0x1040..0x1047].copy_from_slice(b"Broken\0");
        block[0x1040] = 0xff;
        block[0x1060..0x1067].copy_from_slice(b"Puzzle\0");
        block[0x900..0x905].copy_from_slice(b"\x48\x8d\x41\x10\xc3");
        block[0x910..0x915].copy_from_slice(b"\x48\x8d\x41\x40\xc3");
        block[0x920..0x925].copy_from_slice(b"\x48\x8d\x41\x60\xc3");
        let process = Process::open(own_pid(), false).unwrap();
        (block, process)
    }

    fn profile_for() -> Profile {
        Profile {
            version: "test".into(),
            flt_sha: "test".into(),
            manager: 0x100,
            registry_vector: 0x20,
            fc_vtable: 0x800,
            name_get: 0x900,
            match_get: 0x910,
            category_get: 0x920,
            encoding: "utf8".into(),
            enabled: true,
            ..Profile::default()
        }
    }

    #[test]
    fn reads_a_synthetic_catalog_and_reports_unnamed_entries() {
        let (block, process) = fixture();
        let base = block.as_ptr() as u64;
        let registry = Registry::from_layout(&process, base, profile_for(), None).unwrap();
        let snapshot = registry.records().unwrap();
        assert_eq!(snapshot.records.len(), 1);
        assert_eq!(snapshot.records[0].display_name, "Glow");
        assert_eq!(snapshot.records[0].match_name, "S_Glow");
        assert_eq!(snapshot.records[0].category, "Sapphire");
        assert_eq!(snapshot.unnamed, ["Mosaic"]);
    }

    #[test]
    fn rejects_objects_with_a_foreign_vtable() {
        let (mut block, process) = fixture();
        put_u64(&mut block, 0x1000, 0xdead_beef);
        let base = block.as_ptr() as u64;
        let registry = Registry::from_layout(&process, base, profile_for(), None).unwrap();
        let error = registry.records().unwrap_err();
        assert!(error.to_string().contains("对象类型不符"));
    }
}
