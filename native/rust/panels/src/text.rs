use crate::{Result, fail};
use encoding_rs::{Encoding, UTF_8, UTF_16BE, UTF_16LE};

pub(crate) struct Text {
    pub value: String,
    encoding: &'static Encoding,
    bom: Vec<u8>,
}

impl Text {
    pub fn decode(raw: &[u8]) -> Result<Self> {
        let (encoding, size) = Encoding::for_bom(raw).unwrap_or((UTF_8, 0));
        if let Some(value) = encoding.decode_without_bom_handling_and_without_replacement(&raw[size..]) {
            return Ok(Self { value: value.into_owned(), encoding, bom: raw[..size].to_vec() });
        }
        if size == 0 && let Some(encoding) = local_charset()
            && let Some(value) = encoding.decode_without_bom_handling_and_without_replacement(raw) {
            let (bytes, _, lossy) = encoding.encode(&value);
            if !lossy && bytes == raw {
                return Ok(Self { value: value.into_owned(), encoding, bom: Vec::new() });
            }
        }
        fail("文件编码无法严格识别")
    }

    pub fn encode(&self, value: &str) -> Result<Vec<u8>> {
        let mut bytes = Vec::with_capacity(self.bom.len() + value.len());
        bytes.extend_from_slice(&self.bom);
        if self.encoding == UTF_16LE {
            bytes.extend(value.encode_utf16().flat_map(u16::to_le_bytes));
        } else if self.encoding == UTF_16BE {
            bytes.extend(value.encode_utf16().flat_map(u16::to_be_bytes));
        } else {
            let (content, _, lossy) = self.encoding.encode(value);
            if lossy {
                return fail("译文无法用文件原有编码表示");
            }
            bytes.extend_from_slice(&content);
        }
        Ok(bytes)
    }
}

fn local_charset() -> Option<&'static Encoding> {
    #[cfg(windows)]
    {
        #[link(name = "kernel32")]
        unsafe extern "system" {
            fn GetACP() -> u32;
        }
        let page = unsafe { GetACP() };
        let label = match page {
            874 => "windows-874".into(),
            932 => "shift_jis".into(),
            936 => "gbk".into(),
            949 => "euc-kr".into(),
            950 => "big5".into(),
            1250..=1258 => format!("windows-{page}"),
            54936 => "gb18030".into(),
            _ => return None,
        };
        Encoding::for_label(label.as_bytes())
    }
    #[cfg(not(windows))]
    None
}
