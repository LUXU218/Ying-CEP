//! Process-lifetime named mutex keyed by DATA_ROOT, matching the Python guard
//! name so two implementations can never own the same runtime at once.

use std::{
    collections::BTreeSet,
    os::windows::io::{FromRawHandle, OwnedHandle},
    path::{Path, PathBuf},
};

use sha2::{Digest, Sha256};
use windows_sys::Win32::{
    Foundation::{ERROR_ALREADY_EXISTS, GetLastError},
    System::Threading::CreateMutexW,
};

#[cfg(all(test, windows))]
use std::{ffi::OsString, os::windows::ffi::OsStrExt};
#[cfg(all(test, windows))]
use windows_sys::Win32::Foundation::{CloseHandle, HANDLE};

pub struct NamedMutex {
    _handles: Vec<OwnedHandle>,
}

impl NamedMutex {
    pub fn acquire(data_root: &Path) -> Option<Self> {
        let mut handles = Vec::new();
        for name in mutex_names(data_root) {
            let wide: Vec<u16> = name.encode_utf16().chain([0]).collect();
            let handle = unsafe { CreateMutexW(std::ptr::null(), 0, wide.as_ptr()) };
            if handle.is_null() {
                eprintln!("create guard mutex: {}", std::io::Error::last_os_error());
                return None;
            }
            let exists = unsafe { GetLastError() } == ERROR_ALREADY_EXISTS;
            handles.push(unsafe { OwnedHandle::from_raw_handle(handle) });
            if exists {
                return None;
            }
        }
        Some(Self { _handles: handles })
    }
}

pub fn mutex_name(data_root: &Path) -> String {
    mutex_name_for_identity(&lock_identity(data_root))
}

fn mutex_name_for_identity(identity: &str) -> String {
    let digest = Sha256::digest(identity.as_bytes());
    let hex = format!("{digest:x}");
    format!(r"Global\AeLocalizerManagedGuard-{}", &hex[..24])
}

/// New canonical name first, then legacy names so old and new guards exclude
/// each other in both directions.
pub fn mutex_names(data_root: &Path) -> Vec<String> {
    let path = normalized_path(data_root);
    let canonical = canonical_lock_path(&path);
    let mut identities = BTreeSet::new();
    let trimmed = path.trim_end_matches('\\');
    if trimmed.is_empty() || drive_root(trimmed) || unc_root(trimmed) {
        identities.insert(format!("{trimmed}\\"));
    } else {
        identities.extend([trimmed.to_owned(), format!("{trimmed}\\")]);
    }
    for base in identities.clone() {
        identities.insert(base.to_lowercase());
        identities.insert(base.to_uppercase());
    }
    identities.remove(&canonical);
    std::iter::once(canonical).chain(identities).map(|s| mutex_name_for_identity(&s)).collect()
}

pub fn lock_identity(data_root: &Path) -> String {
    canonical_lock_path(&normalized_path(data_root))
}

fn normalized_path(data_root: &Path) -> String {
    let absolute = std::path::absolute(data_root).unwrap_or_else(|_| PathBuf::from(data_root));
    absolute.to_string_lossy().replace('/', "\\")
}

fn canonical_lock_path(path: &str) -> String {
    let trimmed = path.trim_end_matches('\\');
    let mut canonical = trimmed.to_lowercase();
    if trimmed.is_empty() || drive_root(trimmed) || unc_root(trimmed) {
        canonical.push('\\');
    }
    canonical
}

fn drive_root(text: &str) -> bool {
    let bytes = text.as_bytes();
    bytes.len() == 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':'
}

fn unc_root(text: &str) -> bool {
    if !text.starts_with(r"\\") || text.starts_with("\\\\?\\") || text.starts_with("\\\\.\\") {
        return false;
    }
    let mut parts = text[2..].split('\\').filter(|part| !part.is_empty());
    parts.next().is_some() && parts.next().is_some() && parts.next().is_none()
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    fn identity(path: &str) -> String {
        lock_identity(Path::new(path))
    }

    fn create_name(name: &str) -> HANDLE {
        let wide: Vec<u16> = OsString::from(name)
            .encode_wide()
            .chain(std::iter::once(0))
            .collect();
        unsafe { CreateMutexW(std::ptr::null(), 0, wide.as_ptr()) }
    }

    #[test]
    fn same_data_root_is_single_instance() {
        let folder = tempdir().unwrap();
        let root = folder.path().join("config");
        let first = NamedMutex::acquire(&root);
        assert!(first.is_some());
        assert!(NamedMutex::acquire(&root).is_none());
        drop(first);
        assert!(NamedMutex::acquire(&root).is_some());
    }

    #[test]
    fn equivalent_forms_share_identity() {
        let expected = r"e:\ae\guard";
        for path in [
            r"E:\AE\guard",
            "E:\\AE\\guard\\",
            "E:/AE/guard/",
            r"E:\AE\.\guard",
            r"E:\AE\sub\..\guard",
            r"e:\ae\GUARD",
        ] {
            assert_eq!(identity(path), expected, "{path}");
        }
        assert_eq!(identity(r"E:\Ä"), identity(r"e:\ä"));
    }

    #[test]
    fn roots_keep_their_separator() {
        assert_eq!(identity("E:\\"), "e:\\");
        assert_eq!(identity("E:/"), "e:\\");
        assert_eq!(identity(r"\\server\share"), "\\\\server\\share\\");
        assert_eq!(identity("\\\\server\\share\\\\"), "\\\\server\\share\\");
        assert_eq!(identity(r"\\SERVER\Share\sub\.."), "\\\\server\\share\\");
        assert_ne!(identity(r"\\server\share"), identity(r"\\server\share\sub"));
    }

    #[test]
    fn different_roots_get_different_names() {
        let one = mutex_name(Path::new("E:/fixtures/config-a"));
        let two = mutex_name(Path::new("E:/fixtures/config-b"));
        assert_ne!(one, two);
        assert!(one.starts_with(r"Global\AeLocalizerManagedGuard-"));
        assert_eq!(one.len(), r"Global\AeLocalizerManagedGuard-".len() + 24);
        assert_eq!(
            mutex_name(Path::new(r"E:\AE\guard")),
            format!(
                r"Global\AeLocalizerManagedGuard-{}",
                "44242d4ad703c62770bb0c45"
            )
        );
        assert_eq!(
            mutex_name(Path::new(r"\\server\share")),
            format!(
                r"Global\AeLocalizerManagedGuard-{}",
                "af69ebc65f06522ece8ff99f"
            )
        );
    }

    #[test]
    fn legacy_names_cover_old_python_and_rust_spellings() {
        let names = mutex_names(Path::new(r"E:\AE\guard"));
        assert_eq!(names[0], mutex_name(Path::new(r"E:\AE\guard")));
        assert!(names.contains(&format!(
            r"Global\AeLocalizerManagedGuard-{}",
            "4ed169ac12ba19946c64c975"
        )));
        assert!(names.contains(&format!(
            r"Global\AeLocalizerManagedGuard-{}",
            "d7c31694e5ce8b77c6dabd64"
        )));
    }

    #[test]
    fn legacy_lock_blocks_new_acquire() {
        let folder = tempdir().unwrap();
        let root = folder.path().join("config");
        let legacy = mutex_names(&root)[1].clone();
        let held = create_name(&legacy);
        assert!(!held.is_null(), "could not create {legacy}");
        assert!(NamedMutex::acquire(&root).is_none());
        unsafe { CloseHandle(held) };
        assert!(NamedMutex::acquire(&root).is_some());
    }

    #[test]
    fn new_lock_holds_legacy_name() {
        let folder = tempdir().unwrap();
        let root = folder.path().join("config");
        let first = NamedMutex::acquire(&root).expect("acquire new guard lock");
        let legacy = mutex_names(&root)[1].clone();
        let blocked = create_name(&legacy);
        assert!(!blocked.is_null(), "could not create {legacy}");
        assert_eq!(
            unsafe { GetLastError() },
            ERROR_ALREADY_EXISTS,
            "new guard did not hold {legacy}"
        );
        unsafe { CloseHandle(blocked) };
        drop(first);
    }
}
