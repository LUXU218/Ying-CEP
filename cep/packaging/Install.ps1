#Requires -Version 5.1
[CmdletBinding()]
param(
    [string]$ExtensionsDirectory,
    [switch]$SkipVCRedist
)

$ErrorActionPreference = 'Stop'
[AppContext]::SetSwitch('Switch.System.IO.UseLegacyPathHandling', $false)
[AppContext]::SetSwitch('Switch.System.IO.BlockLongPaths', $false)
Add-Type -AssemblyName System.IO.Compression.FileSystem
if (![Environment]::Is64BitProcess) { throw 'Run the 64-bit Windows installer.' }

function Confirm-Archive($File, $ExpectedHash) {
    if ($ExpectedHash -notmatch '^[0-9a-f]{64}$' -or
        (Get-FileHash -LiteralPath $File -Algorithm SHA256).Hash -ne $ExpectedHash) {
        throw "Package SHA-256 mismatch: $File"
    }
}

function Install-VCRuntime($Installer, $RequiredVersion) {
    $key = 'HKEY_LOCAL_MACHINE\SOFTWARE\Microsoft\VisualStudio\14.0\VC\Runtimes\x64'
    if ([Microsoft.Win32.Registry]::GetValue($key, 'Installed', 0) -eq 1) {
        $installed = [Microsoft.Win32.Registry]::GetValue($key, 'Version', 'v0.0')
        if ([version]$installed.TrimStart('v') -ge [version]$RequiredVersion) { return }
    }

    $result = Start-Process -FilePath $Installer -ArgumentList '/install','/quiet','/norestart' -WindowStyle Hidden -Wait -PassThru
    if ($result.ExitCode -in 1641, 3010) {
        throw 'Microsoft Visual C++ Runtime requires a restart. Restart Windows and run this installer again.'
    }
    if ($result.ExitCode -ne 0) { throw "Microsoft Visual C++ Runtime installer returned $($result.ExitCode)." }
}

$defaultExtensions = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath(
    (Join-Path ([Environment]::GetFolderPath('ApplicationData')) 'Adobe\CEP\extensions')
)
$systemExtensions = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath(
    (Join-Path ([Environment]::GetFolderPath('CommonProgramFiles')) 'Adobe\CEP\extensions')
)
if (!$ExtensionsDirectory) {
    $ExtensionsDirectory = $defaultExtensions
}
$ExtensionsDirectory = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($ExtensionsDirectory)
$normTarget = $ExtensionsDirectory.TrimEnd('\', '/')
$isLiveExtensions = ($normTarget -ieq $defaultExtensions.TrimEnd('\', '/')) -or
    ($normTarget -ieq $systemExtensions.TrimEnd('\', '/'))
function Assert-AfterEffectsClosed {
    if ($isLiveExtensions -and (Get-Process AfterFX -ErrorAction SilentlyContinue)) {
        throw 'Close After Effects and run this installer again.'
    }
}
Assert-AfterEffectsClosed
$cepDirectory = [IO.DirectoryInfo]::new($ExtensionsDirectory).Parent.FullName
if (!$cepDirectory) { throw 'The extensions directory cannot be a drive root.' }
$destination = Join-Path $ExtensionsDirectory 'AeLocalizer-CEP'
$core = Join-Path $PSScriptRoot 'AeLocalizer-CEP.zxp'
$payload = Join-Path $PSScriptRoot 'runtime.zip'
$redist = Join-Path $PSScriptRoot 'VC_redist.x64.exe'
$package = Get-Content -Encoding UTF8 -Raw -LiteralPath (Join-Path $PSScriptRoot 'package.json') | ConvertFrom-Json
if ($package.schemaVersion -ne 1) { throw 'Unknown offline package format.' }

Confirm-Archive $core $package.coreSHA256
Confirm-Archive $payload $package.payloadSHA256
Confirm-Archive $redist $package.vcRedistSHA256

New-Item -ItemType Directory -Path $ExtensionsDirectory -Force | Out-Null
$lockPath = Join-Path $cepDirectory 'AeLocalizer-CEP-install.lock'
$lock = [IO.File]::Open($lockPath, 'OpenOrCreate', 'ReadWrite', 'None')
$stage = Join-Path $cepDirectory ('AeLocalizer-CEP-stage-' + [guid]::NewGuid().ToString('N'))
$backup = $null
try {
    if ((Test-Path -LiteralPath $destination) -and
        ((Get-Item -Force -LiteralPath $destination).Attributes -band [IO.FileAttributes]::ReparsePoint)) {
        throw "Will not replace a linked extension directory: $destination"
    }
    [IO.Compression.ZipFile]::ExtractToDirectory($core, $stage)
    $binding = Get-Content -Encoding UTF8 -Raw -LiteralPath (Join-Path $stage 'offline-payload.json') | ConvertFrom-Json
    foreach ($key in 'schemaVersion','candidate','payloadSHA256','vcRedistSHA256','vcRedistVersion') {
        if (!$binding.$key -or $binding.$key -ne $package.$key) {
            throw "The signed core and offline runtime disagree on $key."
        }
    }
    $manifest = [xml]::new()
    $manifest.Load((Join-Path $stage 'CSXS/manifest.xml'))
    if ($manifest.ExtensionManifest.ExtensionBundleId -ne 'com.aelocalizer.cep' -or
        !(Test-Path -LiteralPath (Join-Path $stage 'META-INF/signatures.xml') -PathType Leaf)) {
        throw 'AeLocalizer CEP signature metadata or extension manifest is missing.'
    }
    # Windows PowerShell's ZIP extractor rejects some bundled license paths in the default profile.
    $tar = Join-Path $env:SystemRoot 'System32\tar.exe'
    if (!(Test-Path -LiteralPath $tar -PathType Leaf)) {
        throw 'Windows tar.exe is required to extract the offline runtime.'
    }
    $zip = [IO.Compression.ZipFile]::OpenRead($payload)
    try {
        foreach ($entry in $zip.Entries) {
            $name = $entry.FullName.Replace('\', '/')
            if ($name -notlike 'runtime/*' -or $name -match ':|//|[. ](/|$)' -or
                (($entry.ExternalAttributes -shr 16) -band 0xF000) -eq 0xA000) {
                throw "Invalid runtime path or link: $name"
            }
        }
    } finally { $zip.Dispose() }
    & $tar -xkf $payload -C $stage
    if ($LASTEXITCODE -ne 0) { throw "Offline runtime extraction failed with exit code $LASTEXITCODE." }
    if (!$SkipVCRedist) { Install-VCRuntime $redist $binding.vcRedistVersion }

    # 真正切换运行扩展目录前再次复检 AfterFX，避免漫长解压/装运期间用户启动 AE 导致替换冲突。
    Assert-AfterEffectsClosed
    if (Test-Path -LiteralPath $destination) {
        $backup = Join-Path $cepDirectory ('AeLocalizer-CEP-backup-' + [guid]::NewGuid().ToString('N'))
        [IO.Directory]::Move($destination, $backup)
    }
    try {
        [IO.Directory]::Move($stage, $destination)
    } catch {
        if ($backup) { [IO.Directory]::Move($backup, $destination) }
        throw
    }
    [pscustomobject]@{ Installed = $destination; Backup = $backup; CoreSHA256 = $package.coreSHA256 }
} finally {
    try {
        if (Test-Path -LiteralPath $stage) {
            $item = Get-Item -Force -LiteralPath $stage
            if ($item.Parent.FullName -ne $cepDirectory -or $item.Name -notmatch '^AeLocalizer-CEP-stage-[0-9a-f]{32}$' -or
                ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
                throw "Unexpected staging directory: $stage"
            }
            $extended = if ($stage.StartsWith('\\')) { '\\?\UNC\' + $stage.Substring(2) } else { '\\?\' + $stage }
            [IO.Directory]::Delete($extended, $true)
        }
    } finally { $lock.Dispose() }
}
