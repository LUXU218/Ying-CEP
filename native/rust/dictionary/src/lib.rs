//! AeLocalizer dictionary services.
//!
//! The store and pack formats can be used directly by a standalone Rust process.
//! Callers can serialize store snapshots and operation results for the desktop UI.

#[path = "../../src/content_hash.rs"]
mod content_hash;
#[path = "../../src/file_names.rs"]
mod file_names;
#[path = "../../src/storage.rs"]
mod files;
#[path = "../../src/dictpack.rs"]
mod dictpack;
#[path = "../../src/legacy_dat.rs"]
mod legacy_dat;
mod legacy;
mod pack;
mod store;

use content_hash::sha256;
use std::{io, path::PathBuf};
use files::{atomic_write, lock_file, parent_directory, read_optional};

pub use legacy::{LayerEntries, LegacyKeys, load_legacy_layer, read_legacy_dict, write_legacy_dat};
pub use pack::{DictPack, PackBuildOptions, build_pack, read_pack, write_pack};
pub use store::{
    AutoBatch, AutoHistoryRow, AutoKind, AutoRow, DictStore, ImportPreview, Layer, PackInfo,
    Resolution,
};

#[derive(Debug, thiserror::Error)]
pub enum Error {
    #[error(transparent)]
    Io(#[from] io::Error),
    #[error(transparent)]
    Json(#[from] serde_json::Error),
    #[error(transparent)]
    Zip(#[from] zip::result::ZipError),
    #[error("{0}")]
    Pack(String),
    #[error("{0}")]
    State(&'static str),
    #[error("磁盘上的词典已发生更改，请重新加载后重试")]
    ConcurrentUpdate,
    #[error("{path}: {reason}")]
    Legacy { path: PathBuf, reason: &'static str },
}

pub type Result<T> = std::result::Result<T, Error>;
