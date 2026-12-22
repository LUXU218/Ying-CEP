param(
    [Parameter(Mandatory = $true)]
    [string]$OutputDirectory,
    [string]$Version = "0.1.0",
    [string]$FridaDevKit = $env:FRIDA_DEVKIT_DIR,
    [switch]$Offline
)

$ErrorActionPreference = 'Stop'
$repo = Split-Path -Parent $PSScriptRoot
$manifest = Join-Path $repo 'native/rust/guard-host/Cargo.toml'
$target = 'x86_64-pc-windows-msvc'

if (-not (Get-Command cargo -ErrorAction SilentlyContinue)) {
    throw '未找到 cargo；请从已配置 Rust MSVC 工具链的终端运行。'
}
if (-not (Get-Command link.exe -ErrorAction SilentlyContinue)) {
    throw '未找到 MSVC link.exe；请先调用 vcvars64.bat 或使用 Developer PowerShell。'
}
if (-not $FridaDevKit) {
    throw '未设置 FRIDA_DEVKIT_DIR；请指向包含 frida-core.lib 的 Frida DevKit 目录。'
}
$FridaDevKit = (Resolve-Path -LiteralPath $FridaDevKit).Path
if (-not (Test-Path -LiteralPath (Join-Path $FridaDevKit 'frida-core.lib') -PathType Leaf)) {
    throw "Frida DevKit 缺少 frida-core.lib：$FridaDevKit"
}
$env:FRIDA_DEVKIT_DIR = $FridaDevKit
if (Test-Path -LiteralPath $OutputDirectory) {
    throw '请选择尚未存在的输出目录。'
}

$cargoOptions = @('build', '--locked', '--release', '--manifest-path', $manifest, '--target', $target)
if ($Offline) { $cargoOptions += '--offline' }
$originalFlags = $env:CARGO_ENCODED_RUSTFLAGS
try {
    # MSVC normally writes build timestamps and debug records into the PE image.
    $flags = @('-C', 'link-arg=/Brepro', '-C', 'strip=debuginfo')
    if ($originalFlags) {
        $flags += $originalFlags -split [char]31
    }
    $flags += "--remap-path-prefix=$repo=/src"
    $env:CARGO_ENCODED_RUSTFLAGS = $flags -join [char]31
    & cargo @cargoOptions
    if ($LASTEXITCODE -ne 0) { throw 'Rust guard-host 编译失败。' }
} finally {
    $env:CARGO_ENCODED_RUSTFLAGS = $originalFlags
}

$targetDirectory = if ($env:CARGO_TARGET_DIR) {
    [IO.Path]::GetFullPath($env:CARGO_TARGET_DIR)
} else {
    Join-Path $repo 'native/rust/guard-host/target'
}
$binary = Join-Path $targetDirectory "$target/release/aelocalizer-guard-host.exe"
if (-not (Test-Path -LiteralPath $binary -PathType Leaf)) {
    throw "未找到编译产物：$binary"
}
$dist = (New-Item -ItemType Directory -Path $OutputDirectory).FullName
Copy-Item -LiteralPath $binary -Destination (Join-Path $dist 'aelocalizer-guard-host.exe')
Copy-Item -LiteralPath (Join-Path $repo 'LICENSE') -Destination (Join-Path $dist 'LICENSE')
$sha = (Get-FileHash -Algorithm SHA256 -LiteralPath (Join-Path $dist 'aelocalizer-guard-host.exe')).Hash.ToLowerInvariant()
[ordered]@{
    schema = 1
    runtime = 'rust-guard'
    protocol = 'aeloc-managed-guard/1'
    version = $Version
    target = $target
    binary = 'aelocalizer-guard-host.exe'
    sha256 = $sha
} | ConvertTo-Json -Depth 4 | Set-Content -LiteralPath (Join-Path $dist 'version.json') -Encoding UTF8
Write-Output $dist
