param(
    [Parameter(Mandatory)]
    [string]$OutputDirectory,
    [Parameter(Mandatory)]
    [string]$GuardDirectory,
    [Parameter(Mandatory)]
    [string]$ZipPath,
    [switch]$Offline
)

$ErrorActionPreference = 'Stop'
$repo = Split-Path -Parent $PSScriptRoot
$manifest = Join-Path $repo 'native/rust/Cargo.toml'
if (-not $env:AELOC_BUILD) {
    throw '请设置 AELOC_BUILD 指向本轮专用构建目录。'
}
$build = Join-Path ([IO.Path]::GetFullPath($env:AELOC_BUILD)) 'desktop-portable'
$target = 'x86_64-pc-windows-msvc'
$rustVersion = & rustc -vV
if ($LASTEXITCODE -ne 0 -or "host: $target" -notin $rustVersion) {
    throw '此脚本需要 Windows x64 MSVC Rust 工具链。'
}
if ((Test-Path -LiteralPath $OutputDirectory) -or (Test-Path -LiteralPath $ZipPath)) {
    throw '请选择尚未存在的输出目录和 ZIP 路径。'
}

$guard = (Resolve-Path -LiteralPath $GuardDirectory).Path
$guardBinary = Join-Path $guard 'aelocalizer-guard-host.exe'
$guardInfo = Get-Content -LiteralPath (Join-Path $guard 'version.json') -Raw | ConvertFrom-Json
if ($guardInfo.schema -ne 1 -or $guardInfo.runtime -ne 'rust-guard' -or
    $guardInfo.protocol -ne 'aeloc-managed-guard/1' -or $guardInfo.target -ne $target -or
    $guardInfo.binary -ne 'aelocalizer-guard-host.exe' -or -not $guardInfo.version -or
    (Get-FileHash -Algorithm SHA256 -LiteralPath $guardBinary).Hash -ne $guardInfo.sha256) {
    throw 'Rust 引擎清单或二进制校验失败。'
}

$gcc = (Get-Command gcc.exe -CommandType Application).Source
$mingw = Split-Path -Parent (Split-Path -Parent $gcc)
$gccTarget = & $gcc -dumpmachine
if ($LASTEXITCODE -ne 0 -or $gccTarget -notmatch '^x86_64-.*mingw32$') {
    throw 'AE 宿主身份模块需要 x64 MinGW-w64 GCC。'
}
$redist = Join-Path $env:VCToolsRedistDir 'x64'
$crt = Get-ChildItem -LiteralPath $redist -Directory -Filter 'Microsoft.VC*.CRT' |
    Select-Object -First 1 -ExpandProperty FullName
if (-not $crt) { throw 'Visual Studio 工具缺少 x64 C++ 运行库。' }

$packages = @('aelocalizer-workbench', 'aelocalizer-desktop', 'aelocalizer-platform')
$cargoOptions = @('--locked', '--manifest-path', $manifest)
if ($Offline) { $cargoOptions += '--offline' }
$packageOptions = foreach ($package in $packages) { '-p'; $package }
$originalFlags = $env:CARGO_ENCODED_RUSTFLAGS
try {
    $env:CARGO_ENCODED_RUSTFLAGS = @('-C', 'link-arg=/Brepro') -join [char]31
    & cargo build @cargoOptions --release --target $target --target-dir $build @packageOptions --bins
    if ($LASTEXITCODE -ne 0) { throw 'Rust 便携包编译失败。' }
} finally {
    $env:CARGO_ENCODED_RUSTFLAGS = $originalFlags
}

$dist = (New-Item -ItemType Directory -Path $OutputDirectory).FullName
$resources = (New-Item -ItemType Directory -Path (Join-Path $dist 'resources')).FullName
New-Item -ItemType File -Path (Join-Path $resources 'rust-portable') | Out-Null
$licenses = (New-Item -ItemType Directory -Path (Join-Path $dist 'licenses')).FullName
$guardResources = (New-Item -ItemType Directory -Path (Join-Path $resources 'rust-guard')).FullName

foreach ($program in @('AeLocalizer.exe', 'AeLocalizerService.exe', 'AeLocalizerStartup.exe', 'AeLocalizerUpdate.exe')) {
    Copy-Item -LiteralPath (Join-Path $build "$target/release/$program") -Destination $dist
}
foreach ($file in @('aelocalizer-guard-host.exe', 'version.json', 'LICENSE')) {
    Copy-Item -LiteralPath (Join-Path $guard $file) -Destination $guardResources
}
Get-ChildItem -LiteralPath $crt -Filter '*.dll' -File |
    ForEach-Object { Copy-Item -LiteralPath $_.FullName -Destination $dist }
$identity = Join-Path $resources 'ae_host_identity.dll'
# MinGW derives the preferred image base from the output path unless it is supplied.
& $gcc -std=c11 -Os -Wall -Wextra -shared -s '-Wl,--no-insert-timestamp,--image-base,0x180000000' -o $identity `
    (Join-Path $repo 'native/ae_host_identity.c') -lkernel32 -luser32
if ($LASTEXITCODE -ne 0) { throw 'AE 宿主身份模块编译失败。' }

Copy-Item -LiteralPath (Join-Path $repo 'LICENSE') -Destination (Join-Path $dist 'LICENSE')
Copy-Item -LiteralPath (Join-Path $repo 'THIRD_PARTY_NOTICES.md') -Destination $licenses
Copy-Item -LiteralPath (Join-Path $repo 'native/rust/panels/LICENSE') -Destination (Join-Path $licenses 'Panels-MIT.txt')
foreach ($name in @('frida-core-COPYING.txt', 'frida-core-LGPL-2.0.txt')) {
    Copy-Item -LiteralPath (Join-Path $PSScriptRoot "portable_licenses/$name") -Destination $licenses
}
foreach ($name in @('gcc/COPYING3', 'gcc/COPYING.RUNTIME', 'winpthreads/COPYING')) {
    $source = Join-Path $mingw "licenses/$name"
    if (-not (Test-Path -LiteralPath $source -PathType Leaf)) {
        throw "缺少 MinGW 运行库许可 $source"
    }
    Copy-Item -LiteralPath $source -Destination (Join-Path $licenses ($name.Replace('/', '-')))
}

$metadataText = & cargo metadata @cargoOptions --format-version 1 --filter-platform $target
if ($LASTEXITCODE -ne 0) { throw '无法获取便携包依赖的许可清单。' }
$metadata = $metadataText | ConvertFrom-Json
$compiled = & cargo tree @cargoOptions --target $target @packageOptions --edges normal --prefix none --format '{p}'
if ($LASTEXITCODE -ne 0) { throw '无法获取随 Windows x64 便携包编译的依赖。' }
$used = @{}
foreach ($line in $compiled) {
    if ($line -match '^([^ ]+) v([^ ]+)') {
        $used["$($Matches[1])@$($Matches[2])"] = $true
    }
}
$distributable = $metadata.packages | Where-Object {
    $_.source -and $used.ContainsKey("$($_.name)@$($_.version)")
}
$slint = $distributable | Where-Object name -eq 'slint' |
    Select-Object -First 1
if (-not $slint) { throw '便携包的工作台依赖缺少 Slint。' }
$slintLicense = Join-Path (Split-Path -Parent $slint.manifest_path) 'LICENSES/LicenseRef-Slint-Royalty-free-2.0.md'
Copy-Item -LiteralPath $slintLicense -Destination (Join-Path $licenses 'Slint-Royalty-Free-2.0.md')
@"
# 第三方许可

- Slint $($slint.version) 使用 Slint Royalty-free Desktop, Mobile, and Web Applications License 2.0。许可文本见 Slint-Royalty-Free-2.0.md，工作台顶层菜单的「关于」提供 Slint 署名。
- Microsoft Visual C++ 运行库依 Visual Studio 的再分发条款随包附带。
- MinGW 运行库的许可随包附带。源码见 <https://gcc.gnu.org/releases.html> 和 <https://www.mingw-w64.org/downloads/>。
- 面板和脚本本地化包含改编自 After Effects Plugin Localizer 的代码，原署名见 Panels-MIT.txt。
- Rust 守卫链接 Frida Core 17.29.0。许可见 frida-core-COPYING.txt 与 frida-core-LGPL-2.0.txt。对应源码见 <https://github.com/frida/frida-core/tree/17.29.0>。
- Rust 依赖及许可见 rust-licenses.txt。
"@ | Set-Content -LiteralPath (Join-Path $licenses 'README.md') -Encoding UTF8

# These crate archives omit the upstream license files. The bundled copies are tied to
# the pinned versions so a dependency upgrade cannot silently reuse different notices.
$upstream = @{
    'accesskit@0.25.2' = 'accesskit'
    'accesskit_consumer@0.39.2' = 'accesskit'
    'accesskit_windows@0.35.2' = 'accesskit'
    'accesskit_winit@0.34.2' = 'accesskit'
    'clipboard-win@5.4.3' = 'clipboard-win'
    'lyon_algorithms@1.0.22' = 'lyon'
    'lyon_extra@1.1.0' = 'lyon'
    'lyon_geom@1.0.20' = 'lyon'
    'lyon_path@1.0.19' = 'lyon'
    'rspolib@0.1.2' = 'rspolib'
    'taffy@0.15.1' = 'taffy'
}
$upstreamDirectory = Join-Path $PSScriptRoot 'portable_licenses'
$notices = foreach ($package in ($distributable | Sort-Object name, version)) {
    $folder = Split-Path -Parent $package.manifest_path
    $files = @(Get-ChildItem -LiteralPath $folder -File | Where-Object Name -Match '^(LICENSE|COPYING|COPYRIGHT|UNLICENSE|NOTICE)')
    if ($package.license_file) {
        $files += Get-Item -LiteralPath (Join-Path $folder $package.license_file)
    }
    $licenseFolder = Join-Path $folder 'LICENSES'
    if (Test-Path -LiteralPath $licenseFolder -PathType Container) {
        $files += Get-ChildItem -LiteralPath $licenseFolder -File
    }
    $fallback = $upstream["$($package.name)@$($package.version)"]
    if ($fallback -and !$files) {
        $files = Get-ChildItem -LiteralPath $upstreamDirectory -File -Filter "$fallback-*.txt"
    }
    if (-not $files) { throw "缺少 Rust 依赖的许可文本 $($package.id)" }
    "$($package.name) $($package.version) ($($package.license))"
    foreach ($file in ($files | Sort-Object FullName -Unique)) {
        $file.Name
        Get-Content -LiteralPath $file.FullName -Raw -Encoding UTF8
    }
}
$notices | Set-Content -LiteralPath (Join-Path $licenses 'rust-licenses.txt') -Encoding UTF8

$files = [string[]]@(Get-ChildItem -LiteralPath $dist -File -Recurse | ForEach-Object FullName)
[Array]::Sort($files, [StringComparer]::Ordinal)
foreach ($path in $files) {
    if ([IO.Path]::GetFileName($path) -match '(?i)^(python(?:w|\d*)\.(exe|dll|zip)|pyside.*\.dll|Qt[56].*\.dll|QtWebEngineProcess\.exe|qt\.conf)$|\.(py[cozd]?|pyd|qml)$') {
        throw "便携包包含不适用的运行时文件：$path"
    }
}

Add-Type -AssemblyName System.IO.Compression
$archivePath = [IO.Path]::GetFullPath($ZipPath)
New-Item -ItemType Directory -Force -Path ([IO.Path]::GetDirectoryName($archivePath)) | Out-Null
$archiveFile = [IO.File]::Open($archivePath, [IO.FileMode]::CreateNew)
try {
    $archive = [IO.Compression.ZipArchive]::new($archiveFile, [IO.Compression.ZipArchiveMode]::Create)
    try {
        $stamp = [DateTimeOffset]::new(2000, 1, 1, 0, 0, 0, [TimeSpan]::Zero)
        foreach ($path in $files) {
            $entryName = 'AeLocalizer/' + $path.Substring($dist.Length + 1).Replace('\', '/')
            $entry = $archive.CreateEntry($entryName, [IO.Compression.CompressionLevel]::Optimal)
            $entry.LastWriteTime = $stamp
            $destination = $entry.Open()
            try {
                $source = [IO.File]::OpenRead($path)
                try { $source.CopyTo($destination) } finally { $source.Dispose() }
            } finally {
                $destination.Dispose()
            }
        }
    } finally {
        $archive.Dispose()
    }
} finally {
    $archiveFile.Dispose()
}
Get-FileHash -Algorithm SHA256 -LiteralPath $archivePath
