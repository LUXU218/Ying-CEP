[CmdletBinding()]
param(
    [Parameter(Mandatory)][string]$OutputDirectory,
    [Parameter(Mandatory)][string]$CsInterface,
    [Parameter(Mandatory, ParameterSetName='Archive')][string]$LocalizationArchive,
    [Parameter(Mandatory, ParameterSetName='Foundation')][string]$FoundationDirectory,
    [Parameter(Mandatory)][string]$ServiceExecutable,
    [string]$MediaDirectory,
    [string]$MediaModels,
    [string]$LlmDirectory,
    [string]$DragExecutable,
    [string]$QuickEffectsExecutable,
    [string]$TutorialBrowserExecutable,
    [string]$InstallerExecutable,
    [string]$NodeExecutable,
    [string]$LayersModel
)

$ErrorActionPreference = 'Stop'
$OutputDirectory = [IO.Path]::GetFullPath($OutputDirectory)
$archiveHash = 'DB65E7273491F098BD19431DF81DE71A14173647DD7914BD27129413C6EA4091'
$foundationHash = '4B363BB61FD9F5FF403ACF981FC1DF23DDC6763779A2E0BA1D401D313CAE5520'
$sdkHash = '3C45400984772B88CDF4604B4763A29219F8071FDEDB9A1FA19D997349003783'
if ($LocalizationArchive -and (Get-FileHash -LiteralPath $LocalizationArchive).Hash -ne $archiveHash) { throw 'Rust 守卫来源 ZIP 校验失败。' }
if ((Get-FileHash -LiteralPath $CsInterface).Hash -ne $sdkHash) { throw 'Adobe CEP 12 CSInterface.js 校验失败。' }
if (!(Test-Path -LiteralPath $ServiceExecutable -PathType Leaf)) { throw '请先构建 CEP 宿主绑定版 Rust 服务。' }
if ($DragExecutable -and !(Test-Path -LiteralPath $DragExecutable -PathType Leaf)) { throw '找不到已构建的素材拖放程序。' }
if ($QuickEffectsExecutable -and !(Test-Path -LiteralPath $QuickEffectsExecutable -PathType Leaf)) { throw '找不到快速找效果程序。' }
if ($TutorialBrowserExecutable -and !(Test-Path -LiteralPath $TutorialBrowserExecutable -PathType Leaf)) { throw '找不到已构建的教程浏览器程序。' }
if ($InstallerExecutable -and !(Test-Path -LiteralPath $InstallerExecutable -PathType Leaf)) { throw '找不到已构建的安装与模型管理器。' }
if (!$NodeExecutable) {
    $bundledNode = Join-Path $PSScriptRoot 'runtime/node/node.exe'
    if (Test-Path -LiteralPath $bundledNode -PathType Leaf) { $NodeExecutable = $bundledNode }
    else {
        $foundNode = Get-Command node.exe -ErrorAction SilentlyContinue | Select-Object -First 1
        if ($foundNode) { $NodeExecutable = $foundNode.Source }
    }
}
if (!$NodeExecutable -or !(Test-Path -LiteralPath $NodeExecutable -PathType Leaf)) { throw '找不到旧版 CEP 所需的 Node.js 运行库（node.exe），请通过 -NodeExecutable 指定。' }
if (Test-Path -LiteralPath $OutputDirectory) { throw '请为本次开发包使用新的输出目录。' }
if (!(Test-Path -LiteralPath (Join-Path $PSScriptRoot 'frontend/dist/index.html'))) { throw '请先构建 CEP 前端。' }
$layersModelHash = '1FAEF5301D78DB7DDA502FE59966957EC4B79DD64E16F03ED96913C7A4EB68D6'
if ($LayersModel) {
    if (!(Test-Path -LiteralPath $LayersModel -PathType Leaf)) { throw "找不到拆图修补模型：$LayersModel" }
    if ((Get-FileHash -LiteralPath $LayersModel -Algorithm SHA256).Hash -ne $layersModelHash) { throw '拆图修补模型（lama_fp32.onnx）SHA-256 校验失败。' }
}
if ($MediaDirectory) {
    foreach ($file in 'ffmpeg.exe', 'ffprobe.exe') {
        if (!(Test-Path -LiteralPath (Join-Path $MediaDirectory $file) -PathType Leaf)) { throw "缺少 $file。" }
    }
}

function Read-LockedFiles([string]$Directory, $Files) {
    $root = [IO.Path]::GetFullPath($Directory).TrimEnd('\', '/') + [IO.Path]::DirectorySeparatorChar
    foreach ($record in $Files.GetEnumerator()) {
        $relative = [string]$record.Key
        $full = [IO.Path]::GetFullPath((Join-Path $root $relative))
        if ([IO.Path]::IsPathRooted($relative) -or !$full.StartsWith($root, [StringComparison]::OrdinalIgnoreCase) -or
            $record.Value -notmatch '^[a-f0-9]{64}$' -or !(Test-Path -LiteralPath $full -PathType Leaf)) {
            throw "无效的模型锁文件路径：$relative"
        }
        if ((Get-FileHash -LiteralPath $full).Hash -ne $record.Value) { throw "模型文件校验失败：$relative" }
        [PSCustomObject]@{ Relative = $relative; Full = $full }
    }
}

function Copy-LockedFiles($Files, [string]$Destination) {
    foreach ($file in $Files) {
        $target = Join-Path $Destination $file.Relative
        New-Item -ItemType Directory -Force -Path (Split-Path -Parent $target) | Out-Null
        Copy-Item -LiteralPath $file.Full -Destination $target
    }
}

if ($FoundationDirectory) {
    $inventory = Join-Path $FoundationDirectory 'build-inventory.json'
    if ((Get-FileHash -LiteralPath $inventory).Hash -ne $foundationHash) { throw '0.1.0 开发基线清单校验失败。' }
    $foundation = @{}
    foreach ($file in (Get-Content -Raw -LiteralPath $inventory | ConvertFrom-Json)) {
        if ($file.path -match '^runtime[\\/]localization[\\/](?<local>.+)$' -and $Matches['local'] -ne 'AeLocalizerService.exe') {
            $foundation[$Matches['local']] = $file.sha256
        }
    }
    $foundationFiles = @(Read-LockedFiles (Join-Path $FoundationDirectory 'runtime/localization') $foundation)
}

if ($MediaModels) {
    $mediaLock = Join-Path $MediaModels 'models.lock.json'
    $manifest = Get-Content -Raw -LiteralPath $mediaLock | ConvertFrom-Json -AsHashtable
    if (!$manifest.models.Count) { throw '媒体模型锁未列出任何运行时。' }
    $entries = @{}
    foreach ($entry in $manifest.models.Values) {
        if (!$entry.version -or !$entry.source -or !$entry.license -or !$entry.files.Count -or
            !$entry.files.Contains($entry.executable) -or !$entry.files.Contains($entry.weight)) {
            throw '媒体模型锁缺少版本、来源、许可证或文件哈希。'
        }
        foreach ($record in $entry.files.GetEnumerator()) {
            if ($entries.ContainsKey($record.Key) -and $entries[$record.Key] -ne $record.Value) { throw "模型文件哈希冲突：$($record.Key)" }
            $entries[$record.Key] = $record.Value
        }
    }
    $mediaFiles = @(Read-LockedFiles $MediaModels $entries)
    $transitionsLock = Join-Path $MediaModels 'models.transitions.lock.json'
    $transitionsFiles = @()
    if (Test-Path -LiteralPath $transitionsLock -PathType Leaf) {
        $tManifest = Get-Content -Raw -LiteralPath $transitionsLock | ConvertFrom-Json -AsHashtable
        if ($tManifest.schemaVersion -ne 1 -or !$tManifest.models -or !$tManifest.models.transnetv2) {
            throw '转场模型锁（models.transitions.lock.json）结构无效。'
        }
        $tEntry = $tManifest.models.transnetv2
        if (!$tEntry.version -or !$tEntry.source -or !$tEntry.license -or !$tEntry.files.Count -or
            !$tEntry.files.Contains($tEntry.executable) -or !$tEntry.files.Contains($tEntry.weight)) {
            throw '转场模型锁缺少版本、来源、许可证或文件哈希。'
        }
        $tEntries = @{}
        foreach ($record in $tEntry.files.GetEnumerator()) {
            if ($entries.ContainsKey($record.Key) -and $entries[$record.Key] -ne $record.Value) {
                throw "转场模型文件与基线模型锁哈希冲突：$($record.Key)"
            }
            if (!$entries.ContainsKey($record.Key)) {
                $tEntries[$record.Key] = $record.Value
            }
        }
        if ($tEntries.Count) {
            $transitionsFiles = @(Read-LockedFiles $MediaModels $tEntries)
        }
    }
}
if ($LlmDirectory) {
    $llmLock = Join-Path $LlmDirectory 'llm.lock.json'
    $manifest = Get-Content -Raw -LiteralPath $llmLock | ConvertFrom-Json -AsHashtable
    if (!$manifest.runtime.version -or !$manifest.runtime.source -or !$manifest.runtime.license -or
        !$manifest.model.version -or !$manifest.model.source -or !$manifest.model.license -or
        !$manifest.files.Contains('llama/llama-server.exe') -or !$manifest.files.Contains('Qwen3-4B-Instruct-2507-Q4_K_M.gguf')) {
        throw '本地翻译模型锁缺少 llama.cpp、Qwen 权重或来源信息。'
    }
    $llmFiles = @(Read-LockedFiles $LlmDirectory $manifest.files)
}

New-Item -ItemType Directory -Path $OutputDirectory | Out-Null
Copy-Item -Path (Join-Path $PSScriptRoot 'frontend/dist/*') -Destination $OutputDirectory -Recurse
Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'CSXS') -Destination $OutputDirectory -Recurse
foreach ($module in 'host', 'local', 'media') {
    $moduleOut = Join-Path $OutputDirectory $module
    New-Item -ItemType Directory -Path $moduleOut | Out-Null
    Get-ChildItem -File -LiteralPath (Join-Path $PSScriptRoot $module) |
        Where-Object { $_.Extension -in '.jsx', '.cjs', '.py' -and $_.Name -notlike '*.test.*' } |
        Copy-Item -Destination $moduleOut
}
$integrationsSource = Join-Path $PSScriptRoot 'integrations'
if (Test-Path -LiteralPath $integrationsSource -PathType Container) {
    $integrationsOut = Join-Path $OutputDirectory 'integrations'
    New-Item -ItemType Directory -Path $integrationsOut | Out-Null
    foreach ($file in Get-ChildItem -LiteralPath $integrationsSource -Recurse -File) {
        $relative = [IO.Path]::GetRelativePath($integrationsSource, $file.FullName).Replace('\', '/')
        if ($relative -match '(^|/)(tests|__pycache__)/|\.(pyc|cs)$|/build\.ps1$') { continue }
        # 仅保留 integrations/layers/node_modules 中的生产依赖（过滤测试、类型声明和源码映射），避免拆图功能缺 pngjs/ag-psd。
        if ($relative -match '(^|/)node_modules/') {
            if ($relative -notlike 'layers/node_modules/*' -or $relative -match '(^|/)(test|tests|__tests__|example|examples|docs|coverage)/|\.(d\.ts|map|md|ts)$') {
                continue
            }
        }
        $target = Join-Path $integrationsOut $relative
        New-Item -ItemType Directory -Force -Path (Split-Path -Parent $target) | Out-Null
        Copy-Item -LiteralPath $file.FullName -Destination $target
    }
}
. (Join-Path $PSScriptRoot 'packaging/IntegrationDependencies.ps1')
Confirm-CepIntegrations -CepRoot $OutputDirectory -NodeExecutable $NodeExecutable -Development
$nodeRuntime = Join-Path $OutputDirectory 'runtime/node'
New-Item -ItemType Directory -Force -Path $nodeRuntime | Out-Null
Copy-Item -LiteralPath $NodeExecutable -Destination (Join-Path $nodeRuntime 'node.exe')
$nodeLicense = Join-Path (Split-Path -Parent $NodeExecutable) 'LICENSE'
if (Test-Path -LiteralPath $nodeLicense -PathType Leaf) {
    Copy-Item -LiteralPath $nodeLicense -Destination (Join-Path $nodeRuntime 'LICENSE')
}
$vendor = Join-Path $OutputDirectory 'vendor'
New-Item -ItemType Directory -Path $vendor | Out-Null
Copy-Item -LiteralPath $CsInterface -Destination (Join-Path $vendor 'CSInterface.js')

Add-Type -AssemblyName System.IO.Compression.FileSystem
$runtime = Join-Path $OutputDirectory 'runtime/localization'
New-Item -ItemType Directory -Path $runtime | Out-Null
if ($FoundationDirectory) {
    Copy-LockedFiles $foundationFiles $runtime
} else {
    $zip = [IO.Compression.ZipFile]::OpenRead([IO.Path]::GetFullPath($LocalizationArchive))
    try {
        foreach ($entry in $zip.Entries) {
            if ($entry.FullName -notmatch '^AeLocalizer/(?<local>resources/[^/]+(?:/[^/]+)?|licenses/[^/]+|LICENSE|(?:concrt|msvcp|vccorlib|vcruntime)\w+\.dll)$') { continue }
            $relative = $Matches['local']
            if ($relative -match '(^|/)(\.|\.\.)(/|$)') { throw 'Rust ZIP 包含无效路径。' }
            if ($relative -like 'licenses/Slint-*') { continue }
            $destination = Join-Path $runtime $relative
            New-Item -ItemType Directory -Force -Path (Split-Path -Parent $destination) | Out-Null
            [IO.Compression.ZipFileExtensions]::ExtractToFile($entry, $destination)
        }
    } finally {
        $zip.Dispose()
    }
}
Copy-Item -LiteralPath $ServiceExecutable -Destination (Join-Path $runtime 'AeLocalizerService.exe')

if ($InstallerExecutable) {
    $installer = New-Item -ItemType Directory -Path (Join-Path $OutputDirectory 'runtime/installer')
    Copy-Item -LiteralPath $InstallerExecutable -Destination (Join-Path $installer.FullName 'AeLocalizerSetup.exe')
}

if ($DragExecutable) {
    $dragRuntime = Join-Path $OutputDirectory 'runtime/drag'
    New-Item -ItemType Directory -Path $dragRuntime | Out-Null
    Copy-Item -LiteralPath $DragExecutable -Destination (Join-Path $dragRuntime 'AeLocalizerDragFile.exe')
}

if ($QuickEffectsExecutable) {
    $quickEffects = Join-Path $OutputDirectory 'runtime/quick-effects'
    $quickEffectsSource = Split-Path -Parent (Resolve-Path -LiteralPath $QuickEffectsExecutable).Path
    New-Item -ItemType Directory -Path $quickEffects | Out-Null
    Copy-Item -LiteralPath $QuickEffectsExecutable -Destination (Join-Path $quickEffects 'AeLocalizerQuickEffects.exe')
    foreach ($name in 'LICENSE.txt','NOTICE.txt') {
        Copy-Item -LiteralPath (Join-Path $quickEffectsSource $name) -Destination $quickEffects
    }
}

if ($TutorialBrowserExecutable) {
    $browserRuntime = Join-Path $OutputDirectory 'runtime/tutorial-browser'
    $browserDirectory = Split-Path -Parent (Resolve-Path -LiteralPath $TutorialBrowserExecutable).Path
    New-Item -ItemType Directory -Path $browserRuntime | Out-Null
    Copy-Item -LiteralPath $TutorialBrowserExecutable -Destination (Join-Path $browserRuntime 'AeLocalizerTutorialBrowser.exe')
    foreach ($name in 'LICENSE.txt','NOTICE.txt') {
        Copy-Item -LiteralPath (Join-Path $browserDirectory $name) -Destination $browserRuntime
    }
}

$layersModelHash = '1FAEF5301D78DB7DDA502FE59966957EC4B79DD64E16F03ED96913C7A4EB68D6'
if ($LayersModel) {
    if (!(Test-Path -LiteralPath $LayersModel -PathType Leaf)) { throw "找不到拆图修补模型：$LayersModel" }
    if ((Get-FileHash -LiteralPath $LayersModel -Algorithm SHA256).Hash -ne $layersModelHash) { throw '拆图修补模型（lama_fp32.onnx）SHA-256 校验失败。' }
}
if ($MediaDirectory) {
    $media = Join-Path $OutputDirectory 'runtime/media'
    New-Item -ItemType Directory -Path $media | Out-Null
    Get-ChildItem -LiteralPath $MediaDirectory -File |
        Where-Object { $_.Name -in 'ffmpeg.exe', 'ffprobe.exe' -or $_.Extension -eq '.dll' -or $_.Name -match '^(COPYING|LICENSE|NOTICE)' } |
        Copy-Item -Destination $media
}
if ($MediaModels) {
    $media = Join-Path $OutputDirectory 'runtime/media'
    Copy-LockedFiles $mediaFiles $media
    Copy-Item -LiteralPath $mediaLock -Destination $media
    if (Test-Path -LiteralPath $transitionsLock -PathType Leaf) {
        if ($transitionsFiles.Count) {
            Copy-LockedFiles $transitionsFiles $media
        }
        Copy-Item -LiteralPath $transitionsLock -Destination $media
    }
}
if ($LlmDirectory) {
    $llm = Join-Path $OutputDirectory 'runtime/models'
    Copy-LockedFiles $llmFiles $llm
    Copy-Item -LiteralPath $llmLock -Destination $llm
}
if ($LayersModel) {
    $layersRuntime = Join-Path $OutputDirectory 'runtime/layers'
    New-Item -ItemType Directory -Force -Path $layersRuntime | Out-Null
    Copy-Item -LiteralPath $LayersModel -Destination (Join-Path $layersRuntime 'lama_fp32.onnx')
}

Get-ChildItem -LiteralPath $OutputDirectory -Recurse -File |
    Sort-Object FullName |
    ForEach-Object {
        [ordered]@{ path = [IO.Path]::GetRelativePath($OutputDirectory, $_.FullName); sha256 = (Get-FileHash -LiteralPath $_.FullName).Hash }
    } | ConvertTo-Json | Set-Content -Encoding UTF8 -LiteralPath (Join-Path $OutputDirectory 'build-inventory.json')
$OutputDirectory
