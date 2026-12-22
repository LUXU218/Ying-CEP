//! Find FLT/TDB display caches by their UTF-16 names. Only the display string
//! and its length are updated. AE owns the backing storage and project data.

use std::{
    collections::{HashMap, HashSet},
    fs,
    path::Path,
};

use windows_sys::Win32::System::Memory::MEM_COMMIT;

use crate::{
    Error, Result, display,
    display::{INLINE_CAPACITY, MAX_NAME_UNITS},
    verified_flt, find_module,
    win::{Process, Region},
};

/// AE 18.2/22.6/23.0 display-cache offset; newer builds use the profile value.
pub const DEFAULT_DISPLAY_OFFSET: u64 = 0xE8;
/// Effect/parade root vtable RVA measured on AE 22.6.
pub const DEFAULT_ROOT_VTABLE: u64 = 0x978F8;
pub const PF_NAME_OFFSET: u64 = 0x40;
pub const PF_NAME_SIZE: usize = 32;
pub const CHUNK: usize = 8 << 20;
pub const MAX_PARADE_VECTOR: u64 = 8192 * 8;

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum SlotKind {
    Effect,
    Param,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Slot {
    pub stream: u64,
    pub kind: SlotKind,
    pub pf_name: String,
    pub english: String,
    pub inline: bool,
    pub capacity: u64,
}

#[derive(Clone, Debug)]
pub struct Layout {
    pub display_offset: u64,
    /// Absolute FLT/TDB code ranges; stream vtables must fall inside.
    pub code: Vec<(u64, u64)>,
    pub flt_base: u64,
    pub root_vtable: u64,
    pub group_vector: u64,
}

impl Layout {
    pub fn open(process: &Process, data_root: Option<&Path>) -> Result<Self> {
        let modules = process.modules()?;
        let (flt, profile) = verified_flt(process, &modules, data_root)?;
        let tdb = find_module(&modules, "tdb.dll")
            .ok_or_else(|| Error::Message("AE 尚未加载 tdb.dll，请等待启动完成".into()))?;
        let mut code = Vec::with_capacity(2);
        for module in [flt, tdb] {
            let size = fs::metadata(&module.path)?.len();
            code.push((module.base, module.base.saturating_add(size)));
        }
        let display_offset = profile.display_cache;
        let root_vtable = profile.root_vtable;
        Ok(Self {
            display_offset: if display_offset == 0 { DEFAULT_DISPLAY_OFFSET } else { display_offset },
            root_vtable: if root_vtable == 0 { DEFAULT_ROOT_VTABLE } else { root_vtable },
            code,
            flt_base: flt.base,
            group_vector: profile.group_vector,
        })
    }

    pub fn in_code(&self, value: u64) -> bool {
        self.code.iter().any(|(start, end)| *start <= value && value < *end)
    }
}

pub struct LiveSession<'a> {
    process: &'a Process,
    layout: Layout,
}

impl<'a> LiveSession<'a> {
    pub fn open(process: &'a Process, data_root: Option<&Path>) -> Result<Self> {
        Ok(Self::from_layout(process, Layout::open(process, data_root)?))
    }

    pub fn from_layout(process: &'a Process, layout: Layout) -> Self {
        Self { process, layout }
    }

    pub fn layout(&self) -> &Layout { &self.layout }

    /// Read a stream's current display name. Missing or invalid heads read as
    /// an empty string, matching the legacy scanner.
    pub fn read_display(&self, stream: u64) -> String {
        display::read_display(self.process, stream, self.layout.display_offset).unwrap_or_default()
    }

    pub fn slot_from_stream(&self, stream: u64) -> Option<Slot> { self.slot(stream, None) }

    // A scan hit may be a substring or a stale copy. Check both the current
    // buffer address and the complete string before accepting a display slot.
    fn slot(&self, stream: u64, hit: Option<(u64, &str)>) -> Option<Slot> {
        let offset = self.layout.display_offset;
        let head = display::read_head(self.process, stream, offset).ok()?;
        let address = stream.checked_add(offset)?;
        let inline = head.inline();
        let buffer = if inline { address } else { head.buffer };
        if head.size > MAX_NAME_UNITS || hit.is_some_and(|(at, _)| at != buffer || head.size == 0)
            || !self.layout.in_code(self.process.read_u64(stream).ok()?) {
            return None;
        }
        let english = display::read_text(self.process, address, head).ok()?;
        if hit.is_some_and(|(_, name)| name != english) { return None; }
        let mut raw = [0; PF_NAME_SIZE];
        self.process.read_into(stream.checked_add(PF_NAME_OFFSET)?, &mut raw).ok()?;
        let pf_name: String = raw.into_iter().take_while(|&b| b != 0).map(char::from).collect();
        Some(Slot {
            stream, english, inline,
            kind: if pf_name.is_empty() { SlotKind::Effect } else { SlotKind::Param },
            pf_name,
            capacity: head.slot_capacity(),
        })
    }

    /// Enumerate the roots held by a parade object's group vector.
    pub fn parade_roots(&self, parade: u64) -> Vec<u64> {
        let offset = self.layout.group_vector;
        let Some(position) = parade.checked_add(offset).filter(|_| offset != 0) else {
            return Vec::new();
        };
        let Ok((begin, end)) = self.process.read_vector(position) else { return Vec::new(); };
        let span = end.saturating_sub(begin);
        if begin == 0 || span == 0 || span > MAX_PARADE_VECTOR || span % 8 != 0 {
            return Vec::new();
        }
        let Ok(raw) = self.process.read(begin, span as usize) else { return Vec::new(); };
        let expected = self.layout.flt_base.saturating_add(self.layout.root_vtable);
        let mut roots = Vec::with_capacity(raw.len() / 8);
        for chunk in raw.as_chunks::<8>().0 {
            let root = u64::from_le_bytes(*chunk);
            if root == 0 || self.process.read_u64(root).ok() != Some(expected) { continue; }
            if self.process.read_u64(root + 32).ok() != Some(parade)
                && self.slot_from_stream(root).is_none() {
                continue;
            }
            roots.push(root);
        }
        roots
    }

    pub fn slots_from_roots(&self, roots: &[u64]) -> Vec<Slot> {
        let mut seen = HashSet::with_capacity(roots.len());
        roots.iter().copied().filter(|&root| seen.insert(root))
            .filter_map(|root| self.slot_from_stream(root)).collect()
    }

    pub fn find<S: AsRef<str>>(&self, names: &[S]) -> Result<Vec<Slot>> {
        self.find_within(names, &self.process.regions())
    }

    pub fn find_within<S: AsRef<str>>(&self, names: &[S], regions: &[Region]) -> Result<Vec<Slot>> {
        let trie = NameTrie::new(names);
        if trie.children.is_empty() { return Ok(Vec::new()); }
        // Most byte positions in a memory region cannot start any of the requested names.
        let mut initial = [false; 256];
        for unit in trie.children.keys() {
            initial[unit.to_le_bytes()[0] as usize] = true;
        }
        let mut found = Vec::new();
        let mut seen = HashSet::new();
        let mut heap = HashMap::new();
        let mut scratch = Vec::new();
        let mut inspect = |head: u64, buffer, name| {
            let Some(stream) = head.checked_sub(self.layout.display_offset) else { return };
            if stream > 0x1_0000 && !seen.contains(&stream)
                && let Some(slot) = self.slot(stream, Some((buffer, name))) {
                seen.insert(stream);
                found.push(slot);
            }
        };
        // Long strings cannot fit in the inline cache. Keep only borrowed
        // names for the second pass, which finds the corresponding pointers.
        self.scan(regions, &mut scratch, |base, data| {
            trie.scan(data, base, &initial, |address, name, units| {
                if units > INLINE_CAPACITY as usize {
                    heap.insert(address, name);
                } else {
                    inspect(address, address, name);
                }
            });
        });
        if !heap.is_empty() {
            self.scan(regions, &mut scratch, |base, data| {
                for (i, word) in data.as_chunks::<8>().0.iter().enumerate() {
                    let buffer = u64::from_le_bytes(*word);
                    if let Some(&name) = heap.get(&buffer) {
                        inspect(base + (8 * i) as u64, buffer, name);
                    }
                }
            });
        }
        Ok(found)
    }

    fn scan(&self, regions: &[Region], bytes: &mut Vec<u8>, mut visit: impl FnMut(u64, &[u8])) {
        for region in regions.iter().filter(|r| r.state == MEM_COMMIT && r.writable()
            && matches!(r.protect & 0xFF, 0x04 | 0x08 | 0x40)) {
            for offset in (0..region.size).step_by(CHUNK) {
                let address = region.base + offset as u64;
                let len = CHUNK.min(region.size - offset);
                if bytes.len() < len {
                    bytes.resize(len, 0);
                }
                // AE may have freed a region since the page snapshot was taken.
                if self.process.read_into(address, &mut bytes[..len]).is_ok() {
                    visit(address, &bytes[..len]);
                }
            }
        }
    }

    pub fn write_slot(&self, slot: &Slot, value: &str) -> Result<()> {
        display::write_cache(self.process, slot.stream, self.layout.display_offset, value, Some(slot))
    }
}

#[derive(Default)]
struct NameTrie<'a> {
    children: HashMap<u16, Self>,
    terminal: Option<&'a str>,
}

impl<'a> NameTrie<'a> {
    fn new<S: AsRef<str>>(names: &'a [S]) -> Self {
        let mut root = Self::default();
        let mut units = Vec::new();
        for name in names {
            let text = name.as_ref();
            units.clear();
            units.extend(text.encode_utf16().take(MAX_NAME_UNITS as usize + 1));
            if !(2..=MAX_NAME_UNITS as usize).contains(&units.len()) { continue; }
            let mut node = &mut root;
            for &unit in &units {
                node = node.children.entry(unit).or_default();
            }
            node.terminal = Some(text);
        }
        root
    }

    fn scan(&self, data: &[u8], base: u64, initial: &[bool; 256], mut emit: impl FnMut(u64, &'a str, usize)) {
        let mut pos = 0;
        while pos + 1 < data.len() {
            if !initial[data[pos] as usize] {
                pos += 1;
                continue;
            }
            let mut node = self;
            let mut best = None;
            for (i, pair) in data[pos..].as_chunks::<2>().0.iter().enumerate() {
                let Some(next) = node.children.get(&u16::from_le_bytes(*pair)) else { break };
                node = next;
                if let Some(text) = node.terminal {
                    best = Some((text, i + 1));
                }
            }
            if let Some((text, units)) = best {
                emit(base + pos as u64, text, units);
                pos += 2 * units;
            } else {
                pos += 1;
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::win::{Process, own_pid};
    use windows_sys::Win32::System::Memory::{MEM_PRIVATE, PAGE_READWRITE};

    fn put_u64(block: &mut [u8], offset: usize, value: u64) {
        block[offset..offset + 8].copy_from_slice(&value.to_le_bytes());
    }

    fn put_display(block: &mut [u8], head: usize, buffer: &[u16], size: u64, capacity: u64) {
        for (index, unit) in buffer.iter().enumerate() {
            block[head + index * 2..head + index * 2 + 2].copy_from_slice(&unit.to_le_bytes());
        }
        put_u64(block, head + display::SIZE_OFFSET as usize, size);
        put_u64(block, head + display::CAPACITY_OFFSET as usize, capacity);
    }

    fn utf16(text: &str) -> Vec<u16> {
        let mut units: Vec<u16> = text.encode_utf16().collect();
        units.push(0);
        units
    }

    fn fixture() -> (Vec<u8>, Process, Layout) {
        let mut block = vec![0u8; 0x4000];
        let base = block.as_ptr() as u64;
        let layout = Layout {
            display_offset: DEFAULT_DISPLAY_OFFSET,
            code: vec![(base, base + 0x4000)],
            flt_base: base,
            root_vtable: 0x1000,
            group_vector: 0x80,
        };
        // Inline "Blur" param stream at 0x200 with a PF name.
        put_u64(&mut block, 0x200, base + 0x1000);
        block[0x240..0x249].copy_from_slice(b"Run Size\0");
        put_display(&mut block, 0x2E8, &utf16("Blur"), 4, 7);
        // Long "BCC Unsharp Mask" effect stream at 0x500.
        put_u64(&mut block, 0x500, base + 0x1000);
        put_display(&mut block, 0x5E8, &utf16("BCC Unsharp Mask"), 16, 24);
        put_u64(&mut block, 0x5E8, base + 0x2000);
        for (index, unit) in utf16("BCC Unsharp Mask").iter().enumerate() {
            block[0x2000 + index * 2..0x2000 + index * 2 + 2].copy_from_slice(&unit.to_le_bytes());
        }
        // Parade at 0x800 whose vector holds a root at 0x1000.
        put_u64(&mut block, 0x880, base + 0x3000);
        put_u64(&mut block, 0x888, base + 0x3008);
        put_u64(&mut block, 0x3000, base + 0x1000);
        put_u64(&mut block, 0x1000, base + 0x1000);
        put_u64(&mut block, 0x1020, base + 0x800);
        let process = Process::open(own_pid(), true).unwrap();
        (block, process, layout)
    }

    fn region(block: &[u8]) -> Region {
        Region {
            base: block.as_ptr() as u64,
            size: block.len(),
            state: MEM_COMMIT,
            protect: PAGE_READWRITE,
            kind: MEM_PRIVATE,
        }
    }

    #[test]
    fn finds_inline_and_long_names_and_reads_parade_roots() {
        let (block, process, layout) = fixture();
        let base = block.as_ptr() as u64;
        let session = LiveSession::from_layout(&process, layout);
        let regions = [region(&block)];
        let slots = session
            .find_within(&["Blur", "BCC Unsharp Mask"], &regions)
            .unwrap();
        assert_eq!(slots.len(), 2);
        let inline = slots
            .iter()
            .find(|slot| slot.stream == base + 0x200)
            .unwrap();
        assert_eq!(inline.english, "Blur");
        assert_eq!(inline.kind, SlotKind::Param);
        assert_eq!(inline.pf_name, "Run Size");
        assert!(inline.inline);
        let long = slots
            .iter()
            .find(|slot| slot.stream == base + 0x500)
            .unwrap();
        assert_eq!(long.english, "BCC Unsharp Mask");
        assert_eq!(long.kind, SlotKind::Effect);
        assert!(!long.inline);
        assert_eq!(session.parade_roots(base + 0x800), vec![base + 0x1000]);
        assert_eq!(
            session
                .slots_from_roots(&[base + 0x1000])
                .iter()
                .map(|slot| slot.stream)
                .collect::<Vec<_>>(),
            vec![base + 0x1000]
        );
    }

    #[test]
    fn writes_display_names_and_keeps_the_size_field_in_sync() {
        let (block, process, layout) = fixture();
        let base = block.as_ptr() as u64;
        let session = LiveSession::from_layout(&process, layout);
        let regions = [region(&block)];
        let slots = session.find_within(&["Blur"], &regions).unwrap();
        session.write_slot(&slots[0], "模糊").unwrap();
        assert_eq!(session.read_display(base + 0x200), "模糊");
        let head = display::read_head(&process, base + 0x200, DEFAULT_DISPLAY_OFFSET).unwrap();
        assert_eq!(head.size, 2);
        let error = session
            .write_slot(&slots[0], "超出容量超出容量超出容量")
            .unwrap_err();
        assert!(error.to_string().contains("显示容量"));
    }

    #[test]
    fn long_names_need_a_matching_heap_buffer() {
        let (block, process, layout) = fixture();
        let base = block.as_ptr() as u64;
        let session = LiveSession::from_layout(&process, layout);
        let regions = [region(&block)];
        let slots = session
            .find_within(&["BCC Unsharp Mask"], &regions)
            .unwrap();
        assert_eq!(slots.len(), 1);
        session.write_slot(&slots[0], "BCC 模糊").unwrap();
        assert_eq!(session.read_display(base + 0x500), "BCC 模糊");
        let head = display::read_head(&process, base + 0x500, DEFAULT_DISPLAY_OFFSET).unwrap();
        assert_eq!(head.buffer, base + 0x2000);
        assert_eq!(head.size, 6);
    }
}
