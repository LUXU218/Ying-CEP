use std::{
    fs, io,
    path::{Path, PathBuf},
};

/// RPC method names used by the existing `param_draw_hook` agent. Keeping the
/// names configurable lets diagnostics agents and future agents use the same
/// transport without changing the session code.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RpcNames {
    pub ready: String,
    pub mode: String,
    pub stats: String,
    pub observe: String,
    pub set_map: String,
}

impl Default for RpcNames {
    fn default() -> Self {
        Self {
            ready: "ready".to_owned(),
            mode: "mode".to_owned(),
            stats: "stats".to_owned(),
            observe: "observe".to_owned(),
            set_map: "setmap".to_owned(),
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Agent {
    pub name: String,
    pub source: String,
    pub rpc: RpcNames,
}

#[derive(Debug, thiserror::Error)]
pub enum AgentError {
    #[error("language agent path is empty")]
    EmptyPath,
    #[error("cannot read language agent {path}: {source}")]
    Io {
        path: PathBuf,
        #[source]
        source: io::Error,
    },
    #[error("language agent is empty: {0}")]
    Empty(PathBuf),
    #[error("language agent is not UTF-8: {0}")]
    NotUtf8(PathBuf),
}

impl Agent {
    pub fn load(path: impl AsRef<Path>) -> Result<Self, AgentError> {
        let path = path.as_ref();
        if path.as_os_str().is_empty() {
            return Err(AgentError::EmptyPath);
        }
        let bytes = fs::read(path).map_err(|source| AgentError::Io {
            path: path.to_path_buf(),
            source,
        })?;
        if bytes.is_empty() {
            return Err(AgentError::Empty(path.to_path_buf()));
        }
        let source =
            String::from_utf8(bytes).map_err(|_| AgentError::NotUtf8(path.to_path_buf()))?;
        let name = path
            .file_stem()
            .and_then(|name| name.to_str())
            .filter(|name| !name.is_empty())
            .unwrap_or("aeloc-language")
            .to_owned();
        Ok(Self {
            name,
            source,
            rpc: RpcNames::default(),
        })
    }

    pub fn from_source(name: impl Into<String>, source: impl Into<String>) -> Self {
        Self {
            name: name.into(),
            source: source.into(),
            rpc: RpcNames::default(),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use tempfile::tempdir;

    #[test]
    fn loads_verbatim_bytes_and_uses_the_file_stem() {
        let folder = tempdir().unwrap();
        let path = folder.path().join("draw-agent.js");
        fs::write(&path, "rpc.exports = { ready: () => true };").unwrap();
        let agent = Agent::load(&path).unwrap();
        assert_eq!(agent.name, "draw-agent");
        assert_eq!(agent.source, "rpc.exports = { ready: () => true };");
        assert_eq!(agent.rpc, RpcNames::default());
    }

    #[test]
    fn empty_or_missing_agents_are_rejected() {
        let folder = tempdir().unwrap();
        let empty = folder.path().join("empty.js");
        fs::write(&empty, b"").unwrap();
        assert!(matches!(Agent::load(&empty), Err(AgentError::Empty(_))));
        assert!(matches!(
            Agent::load(folder.path().join("missing.js")),
            Err(AgentError::Io { .. })
        ));
    }
}
