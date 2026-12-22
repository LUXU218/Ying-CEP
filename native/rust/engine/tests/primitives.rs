use std::path::PathBuf;

use aelocalizer_engine::{Error, Process, digest_file, elevated, file_version, own_pid};

#[test]
fn opens_its_own_process_and_reads_modules() {
    let process = Process::open(own_pid(), true).unwrap();
    process.ensure_alive().unwrap();
    assert!(process.writable());
    let modules = process.modules().unwrap();
    assert!(!modules.is_empty());
    let exe = std::env::current_exe().unwrap();
    let name = exe.file_name().unwrap().to_string_lossy().into_owned();
    assert!(
        modules
            .iter()
            .any(|module| module.name.eq_ignore_ascii_case(&name)),
        "current executable not found in module list"
    );
    let digest = digest_file(&exe).unwrap();
    assert_eq!(digest.len(), 64);
    assert!(digest.bytes().all(|byte| byte.is_ascii_hexdigit()));
    let windows = PathBuf::from(std::env::var_os("SystemRoot").unwrap());
    let version = file_version(&windows.join("System32").join("cmd.exe")).unwrap();
    assert_eq!(version.split('.').count(), 4);
}

#[test]
fn reads_and_writes_its_own_memory_with_bounds() {
    let process = Process::open(own_pid(), true).unwrap();
    let buffer = [0u8; 64];
    let address = buffer.as_ptr() as u64;
    process.write_exact(address + 8, b"hello").unwrap();
    assert_eq!(process.read(address + 8, 5).unwrap(), b"hello");
    assert_eq!(buffer[8..13], *b"hello");
    assert!(matches!(process.read(0, 8), Err(Error::InvalidAddress(0))));
    process.write_name(address + 16, b"short").unwrap();
    assert_eq!(process.read(address + 16, 5).unwrap(), b"short");
    let long = [0u8; 49];
    assert!(matches!(
        process.write_name(address, &long),
        Err(Error::WriteRejected(_))
    ));
    assert_eq!(
        process.read_u64(address + 8).unwrap(),
        u64::from_le_bytes(*b"hello\0\0\0")
    );
}

#[test]
fn refuses_to_attach_to_a_non_ae_process() {
    let error = Process::attach_ae(own_pid(), false).unwrap_err();
    assert!(matches!(error, Error::NotAe));
}

#[test]
fn reads_the_current_elevation_state() {
    assert!(elevated(own_pid()).is_some());
}

#[test]
fn rejects_a_prefix_hit_and_rechecks_the_display_capacity_before_writing() {
    use aelocalizer_engine::{Layout, LiveSession, Region};
    use windows_sys::Win32::System::Memory::{MEM_COMMIT, MEM_PRIVATE, PAGE_READWRITE};

    let mut block = [0u8; 512];
    let base = block.as_ptr() as u64;
    block[..8].copy_from_slice(&(base + 8).to_le_bytes());
    block[128..138].copy_from_slice(b"B\0l\0u\0r\0X\0");
    block[144..152].copy_from_slice(&5u64.to_le_bytes());
    block[152..160].copy_from_slice(&7u64.to_le_bytes());
    let layout = Layout {
        display_offset: 128, code: vec![(base, base + 16)],
        flt_base: base, root_vtable: 8, group_vector: 0,
    };
    let regions = [Region {
        base, size: block.len(), state: MEM_COMMIT, protect: PAGE_READWRITE, kind: MEM_PRIVATE,
    }];
    let process = Process::open(own_pid(), true).unwrap();
    let session = LiveSession::from_layout(&process, layout);
    assert!(session.find_within(&["Blur"], &regions).unwrap().is_empty());
    let slots = session.find_within(&["BlurX"], &regions).unwrap();
    assert_eq!(slots.len(), 1);
    block[152..160].copy_from_slice(&5u64.to_le_bytes());
    assert!(session.write_slot(&slots[0], "123456").is_err());
    assert_eq!(session.read_display(base), "BlurX");
}
