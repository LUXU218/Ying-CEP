use std::fmt;

#[derive(Debug)]
pub enum Error {
    Frida {
        context: &'static str,
        message: String,
        domain: u32,
        code: i32,
    },
    Null(&'static str),
    Nul(&'static str),
    Json(serde_json::Error),
    Timeout(&'static str),
    State(&'static str),
    RuntimeBusy,
    VersionMismatch {
        expected: String,
        actual: String,
    },
    Rpc(String),
}

impl fmt::Display for Error {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Frida {
                context,
                message,
                domain,
                code,
            } => write!(f, "{context}: {message} (domain {domain}, code {code})"),
            Self::Null(context) => write!(f, "{context}: Frida returned null"),
            Self::Nul(context) => write!(f, "{context}: string contains an interior NUL"),
            Self::Json(error) => write!(f, "JSON error: {error}"),
            Self::Timeout(context) => write!(f, "{context}: timed out"),
            Self::State(message) => write!(f, "invalid state: {message}"),
            Self::RuntimeBusy => write!(f, "another Frida runtime is already active"),
            Self::VersionMismatch { expected, actual } => write!(
                f,
                "Frida version mismatch: declared {expected}, linked core reports {actual}"
            ),
            Self::Rpc(message) => write!(f, "RPC failed: {message}"),
        }
    }
}

impl std::error::Error for Error {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        match self {
            Self::Json(error) => Some(error),
            _ => None,
        }
    }
}

impl From<serde_json::Error> for Error {
    fn from(error: serde_json::Error) -> Self {
        Self::Json(error)
    }
}
