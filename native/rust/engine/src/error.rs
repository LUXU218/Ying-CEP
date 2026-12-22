use std::io;

#[derive(Debug, thiserror::Error)]
pub enum Error {
    #[error("无法打开 AE 进程（pid {pid}）：{source}")]
    Open {
        pid: u32,
        #[source]
        source: io::Error,
    },
    #[error("AE 可能以管理员身份运行；本工具与 AE 必须同级权限，请用相同权限重新启动本工具")]
    OpenDenied { pid: u32 },
    #[error("目标不是 AE 进程")]
    NotAe,
    #[error("AE 进程已退出或无法确认状态，已停止操作")]
    NotAlive,
    #[error("读到了非法地址 0x{0:X}（内存布局不符，已停止）")]
    InvalidAddress(u64),
    #[error("读取被拒绝：{0}")]
    ReadRejected(&'static str),
    #[error("AE 内存读取失败（addr=0x{address:X}, {size} 字节）；进程可能已退出或正在切换状态")]
    Read { address: u64, size: usize },
    #[error("写入被拒绝：{0}")]
    WriteRejected(&'static str),
    #[error("AE 内存写入失败（addr=0x{address:X}, {size} 字节）：{reason}")]
    Write { address: u64, size: usize, reason: String },
    #[error("写入后回读不一致（addr=0x{0:X}）")]
    ReadbackMismatch(u64),
    #[error("无法枚举进程模块：{0}")]
    Modules(io::Error),
    #[error("{0}")]
    Profile(String),
    #[error("{0}")]
    Message(String),
    #[error(transparent)]
    Io(#[from] io::Error),
}

pub type Result<T> = std::result::Result<T, Error>;
