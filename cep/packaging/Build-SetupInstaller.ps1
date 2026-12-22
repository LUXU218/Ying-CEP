#Requires -Version 5.1
[CmdletBinding()]
param(
    [Parameter(Mandatory)][string]$OutputDirectory,
    [string]$BuildDirectory,
    [string]$RustToolchainBin,
    [string]$CargoHome,
    [string]$RustupHome,
    [string]$VcVars64,
    [switch]$Offline
)

$ErrorActionPreference = 'Stop'
$repo = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
$manifest = Join-Path $repo 'native\rust\Cargo.toml'

if (!$BuildDirectory) {
    if (!$env:AELOC_BUILD) { throw '请传入 -BuildDirectory 或设置 $env:AELOC_BUILD。' }
    $BuildDirectory = Join-Path $env:AELOC_BUILD 'cep-installer'
}

$paths = $ExecutionContext.SessionState.Path
$buildFull = $paths.GetUnresolvedProviderPathFromPSPath($BuildDirectory)
$outFull = $paths.GetUnresolvedProviderPathFromPSPath($OutputDirectory)
$targetDir = Join-Path $buildFull 'target'
$tmpDir = Join-Path $buildFull 'tmp'
New-Item -ItemType Directory -Force -Path $targetDir, $tmpDir, $outFull | Out-Null

# Keep compiler paths and temporary directories scoped to the cargo process.
$cargo = if ($RustToolchainBin) {
    (Resolve-Path -LiteralPath "$RustToolchainBin/cargo.exe").Path
} else { (Get-Command cargo.exe -CommandType Application).Source }
$start = [Diagnostics.ProcessStartInfo]::new($cargo)
$start.UseShellExecute = $false
$start.WorkingDirectory = $repo
$vars = $start.EnvironmentVariables
if ($VcVars64) {
    $vc = (Resolve-Path -LiteralPath $VcVars64).Path
    $vcEnv = cmd.exe /d /c "call `"$vc`" >nul && set"
    if ($LASTEXITCODE) { throw "初始化 MSVC 环境失败，退出码 $LASTEXITCODE" }
    foreach ($line in $vcEnv) {
        if ($line -match '^([^=]+)=(.*)$') { $vars[$matches[1]] = $matches[2] }
    }
}
$vars['CARGO_TARGET_DIR'] = $targetDir
$vars['TEMP'] = $vars['TMP'] = $tmpDir
if ($CargoHome) { $vars['CARGO_HOME'] = $paths.GetUnresolvedProviderPathFromPSPath($CargoHome) }
if ($RustupHome) { $vars['RUSTUP_HOME'] = $paths.GetUnresolvedProviderPathFromPSPath($RustupHome) }
if ($RustToolchainBin) { $vars['PATH'] = (Resolve-Path -LiteralPath $RustToolchainBin).Path + ';' + $vars['PATH'] }
$start.Arguments = "build --release --manifest-path `"$manifest`" -p aelocalizer-cep-installer --bin AeLocalizerSetup"
if ($Offline) { $start.Arguments += ' --offline' }
$process = [Diagnostics.Process]::Start($start)
try {
    $process.WaitForExit()
    if ($process.ExitCode) { throw "编译 AeLocalizerSetup.exe 失败，退出码 $($process.ExitCode)" }
} finally { $process.Dispose() }

$builtExe = Join-Path $targetDir 'release\AeLocalizerSetup.exe'
$destExe = Join-Path $outFull 'AeLocalizerSetup.exe'
Copy-Item -LiteralPath $builtExe -Destination $destExe -Force
$hash = (Get-FileHash -Algorithm SHA256 -LiteralPath $destExe).Hash
$bytes = (Get-Item -LiteralPath $destExe).Length

$report = [ordered]@{
    executable = $destExe
    bytes = $bytes
    sizeMB = [math]::Round($bytes / 1MB, 2)
    sha256 = $hash
} | ConvertTo-Json
[IO.File]::WriteAllText((Join-Path $outFull 'setup-build.json'), $report)
$report
