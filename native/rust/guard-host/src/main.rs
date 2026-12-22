//! Entry point for the opt-in Rust managed guard control plane.

#[cfg(all(windows, target_env = "msvc"))]
fn main() {
    use std::path::PathBuf;

    use aelocalizer_guard_host::{GuardHost, HostConfig};

    fn invalid(detail: impl std::fmt::Display) -> ! {
        eprintln!("{detail}");
        std::process::exit(64);
    }

    fn backend(arg: &str, value: &str) -> bool {
        match value.to_ascii_lowercase().as_str() {
            "rust" | "native" => true,
            "off" | "python" => false,
            _ => invalid(format!("{arg} must be rust or off")),
        }
    }

    let (mut root, mut dict, mut agent) = (None, None, None);
    let (mut popup, mut title) = (None, None);
    let mut self_check = false;
    let mut args = std::env::args().skip(1);
    while let Some(arg) = args.next() {
        let mut value = |kind| args.next().unwrap_or_else(|| invalid(format!("{arg} requires {kind}")));
        match arg.as_str() {
            "--self-check" => self_check = true,
            "--data-root" => root = Some(PathBuf::from(value("a path"))),
            "--engine-dict" => dict = Some(PathBuf::from(value("a path"))),
            "--language-agent" => agent = Some(PathBuf::from(value("a path"))),
            "--popup-backend" => popup = Some(value("rust or off")),
            "--title-backend" => title = Some(value("rust or off")),
            "-h" | "--help" => {
                println!(
                    "AeLocalizer managed guard control plane\n\
                     --data-root <path> --engine-dict <path> [--language-agent <path>] \
                     [--popup-backend rust|off] [--title-backend rust|off] [--self-check]"
                );
                return;
            }
            other => invalid(format!("unknown argument: {other}")),
        }
    }
    if self_check {
        return;
    }
    let mut config = HostConfig::resolve(root, dict)
        .unwrap_or_else(|error| invalid(format!("cannot resolve data root: {error}")));
    if let Some(path) = agent {
        config.language_agent = Some(path);
    }
    if let Ok(value) = std::env::var("AELOC_GUARD_CEP_OWNER") {
        config.cep_owner = Some(serde_json::from_str(&value)
            .unwrap_or_else(|_| invalid("invalid CEP guard owner identity")));
    }
    if let Some(value) = popup {
        config.popup_enabled = backend("--popup-backend", &value);
    }
    if let Some(value) = title {
        config.title_enabled = backend("--title-backend", &value);
    }

    let exit = match GuardHost::with_production_language(config) {
        Ok(host) => host.run(),
        Err(exit) => exit,
    };
    if exit.code != 0 {
        eprintln!("{}", exit.message);
    }
    std::process::exit(exit.code);
}

#[cfg(not(all(windows, target_env = "msvc")))]
fn main() {
    eprintln!("aelocalizer-guard-host requires Windows MSVC");
    std::process::exit(1);
}
