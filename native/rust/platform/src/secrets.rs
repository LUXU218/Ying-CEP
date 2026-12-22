use std::{fs, io, path::{Path, PathBuf}};

use thiserror::Error;

use crate::files::{atomic_write, lock_file, read_optional};

pub const MAGIC: &[u8; 4] = b"LXK1";
pub const FILE_NAME: &str = "ai_key.dat";
pub const BACKUP_SUFFIX: &str = ".bak";

#[derive(Debug, Error)]
pub enum SecretError {
    #[error("Key 为空")]
    Empty,
    #[error("加密失败：{0}")]
    Protect(io::Error),
    #[error("写入失败：{0}")]
    Write(io::Error),
}

pub struct KeyStore {
    data_root: PathBuf,
}

impl KeyStore {
    pub fn new(data_root: &Path) -> Self {
        Self { data_root: data_root.to_path_buf() }
    }

    pub fn load_key(&self) -> String {
        read_key(&self.path())
    }

    pub fn previous_key(&self) -> String {
        read_key(&self.backup())
    }

    pub fn has_key(&self) -> bool {
        !self.load_key().is_empty()
    }

    pub fn has_previous(&self) -> bool {
        !self.previous_key().is_empty()
    }

    pub fn save_key(&self, key: &str, keep_previous: bool) -> Result<(), SecretError> {
        let key = key.trim();
        if key.is_empty() {
            return Err(SecretError::Empty);
        }
        let _lock = lock_file(&self.data_root, "ai_key.dat.lock").map_err(SecretError::Write)?;
        self.write_key(key, keep_previous)
    }

    pub fn clear_key(&self) -> bool {
        let Ok(_lock) = lock_file(&self.data_root, "ai_key.dat.lock") else {
            return false;
        };
        let first = remove_key(&self.path());
        let second = remove_key(&self.backup());
        first && second
    }

    pub fn restore_previous(&self) -> String {
        let Ok(_lock) = lock_file(&self.data_root, "ai_key.dat.lock")
            .inspect_err(|err| eprintln!("无法锁定密钥文件：{err}")) else {
            return String::new();
        };
        let previous = self.previous_key();
        if previous.trim().is_empty() {
            return String::new();
        }
        match self.write_key(previous.trim(), false) {
            Ok(()) => previous,
            Err(error) => {
                eprintln!("恢复之前的翻译密钥失败：{error}");
                String::new()
            }
        }
    }

    fn path(&self) -> PathBuf {
        self.data_root.join(FILE_NAME)
    }

    fn backup(&self) -> PathBuf {
        self.data_root.join(format!("{FILE_NAME}{BACKUP_SUFFIX}"))
    }

    fn write_key(&self, key: &str, keep_previous: bool) -> Result<(), SecretError> {
        let path = self.path();
        let mut encrypted = MAGIC.to_vec();
        encrypted.extend(dpapi(true, key.as_bytes()).map_err(SecretError::Protect)?);
        if keep_previous
            && let Some((previous_encrypted, previous)) = load_encrypted(&path).map_err(SecretError::Write)?
            && !previous.is_empty()
            && previous != key {
            // 只有旧密钥已安全备份后才替换当前密钥。
            atomic_write(&self.backup(), &previous_encrypted).map_err(SecretError::Write)?;
        }
        atomic_write(&path, &encrypted).map_err(SecretError::Write)
    }
}

fn read_key(path: &Path) -> String {
    match load_encrypted(path) {
        Ok(Some((_, key))) => key,
        Ok(None) => String::new(),
        Err(error) => {
            eprintln!("读取当前 Windows 用户的翻译密钥失败：{error}");
            String::new()
        }
    }
}

fn load_encrypted(path: &Path) -> io::Result<Option<(Vec<u8>, String)>> {
    let Some(raw) = read_optional(path)? else { return Ok(None) };
    // 旧版明文文件不能作为有效密钥或加密备份。
    let Some(encrypted) = raw.strip_prefix(MAGIC) else { return Ok(None) };
    let mut bytes = dpapi(false, encrypted)?;
    let key = std::str::from_utf8(&bytes).map(str::to_owned);
    clear_bytes(&mut bytes);
    Ok(Some((raw, key.map_err(|e| io::Error::new(io::ErrorKind::InvalidData, e))?)))
}

fn remove_key(path: &Path) -> bool {
    match fs::remove_file(path) {
        Ok(()) => true,
        Err(error) => error.kind() == io::ErrorKind::NotFound,
    }
}

fn clear_bytes(bytes: &mut [u8]) {
    for byte in bytes {
        // The decrypted buffer must be overwritten before it is released.
        unsafe { std::ptr::write_volatile(byte, 0) };
    }
}

#[cfg(windows)]
fn dpapi(protect: bool, bytes: &[u8]) -> io::Result<Vec<u8>> {
    use std::{ptr, slice};

    use windows_sys::Win32::{
        Foundation::LocalFree,
        Security::Cryptography::{
            CRYPT_INTEGER_BLOB, CRYPTPROTECT_UI_FORBIDDEN, CryptProtectData, CryptUnprotectData,
        },
    };

    if bytes.is_empty() {
        return Err(io::Error::new(io::ErrorKind::InvalidData, "empty DPAPI blob"));
    }
    let input = CRYPT_INTEGER_BLOB {
        cbData: u32::try_from(bytes.len())
            .map_err(|error| io::Error::new(io::ErrorKind::InvalidInput, error))?,
        pbData: bytes.as_ptr().cast_mut(),
    };
    let mut output = CRYPT_INTEGER_BLOB::default();
    let flags = CRYPTPROTECT_UI_FORBIDDEN;
    // The input buffer is valid for the call. Both APIs allocate the output with LocalAlloc.
    let ok = unsafe {
        if protect {
            let description: Vec<u16> = "AeLocalizer AI Key\0".encode_utf16().collect();
            CryptProtectData(&input, description.as_ptr(), ptr::null(), ptr::null(), ptr::null(), flags, &mut output)
        } else {
            CryptUnprotectData(&input, ptr::null_mut(), ptr::null(), ptr::null(), ptr::null(), flags, &mut output)
        }
    };
    if ok == 0 {
        return Err(io::Error::last_os_error());
    }
    if output.pbData.is_null() {
        return Err(io::Error::new(io::ErrorKind::InvalidData, "DPAPI 没有返回数据"));
    }
    // A successful call returns a mutable buffer of cbData bytes, owned until LocalFree.
    unsafe {
        let result = slice::from_raw_parts_mut(output.pbData, output.cbData as usize);
        let bytes = result.to_vec();
        if !protect {
            clear_bytes(result);
        }
        LocalFree(output.pbData.cast());
        Ok(bytes)
    }
}

#[cfg(not(windows))]
fn dpapi(_protect: bool, _bytes: &[u8]) -> io::Result<Vec<u8>> {
    Err(io::Error::new(io::ErrorKind::Unsupported, "Windows DPAPI"))
}
