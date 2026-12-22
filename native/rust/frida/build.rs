use std::{env, fs, path::Path};

fn main() {
    println!("cargo:rerun-if-env-changed=FRIDA_DEVKIT_DIR");

    let manifest_dir = env::var("CARGO_MANIFEST_DIR").expect("manifest dir");
    let manifest = Path::new(&manifest_dir);
    let version_path = manifest.join("version.txt");
    println!("cargo:rerun-if-changed={}", version_path.display());
    let version = fs::read_to_string(&version_path)
        .unwrap_or_else(|error| panic!("read {}: {error}", version_path.display()));
    let version = version.trim();
    assert!(
        !version.is_empty() && !version.chars().any(char::is_whitespace),
        "{} must contain one Frida version",
        version_path.display()
    );
    println!("cargo:rustc-env=AELOCALIZER_FRIDA_VERSION={version}");

    if std::env::var("CARGO_CFG_TARGET_ENV").as_deref() != Ok("msvc") {
        return;
    }

    let dir = std::env::var("FRIDA_DEVKIT_DIR").expect(
        "FRIDA_DEVKIT_DIR must point at the Frida DevKit directory containing frida-core.lib",
    );
    println!("cargo:rustc-link-search=native={dir}");
    println!("cargo:rustc-link-lib=static=frida-core");

    for lib in [
        "user32",
        "gdi32",
        "advapi32",
        "shell32",
        "ole32",
        "oleaut32",
        "uuid",
        "comdlg32",
        "winspool",
        "odbc32",
        "odbccp32",
        "ws2_32",
        "iphlpapi",
        "psapi",
        "dbghelp",
        "winmm",
        "setupapi",
        "cfgmgr32",
        "bcrypt",
        "crypt32",
        "wintrust",
        "shlwapi",
        "version",
        "imm32",
        "secur32",
        "ntdll",
        "userenv",
        "synchronization",
        "netapi32",
        "wtsapi32",
        "rpcrt4",
        "comctl32",
        "dwmapi",
        "dnsapi",
        "winhttp",
        "wininet",
        "mswsock",
        "powrprof",
        "avrt",
    ] {
        println!("cargo:rustc-link-lib=dylib={lib}");
    }
}
