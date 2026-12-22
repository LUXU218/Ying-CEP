#Requires -Version 7.0
[CmdletBinding()]
param(
    [Parameter(Mandatory)][string]$CoreDirectory,
    [string]$PayloadMediaDirectory,
    [string]$PayloadModelsDirectory,
    [string]$TrackingDirectory,
    [string]$PreparedPayloadDirectory,
    [string]$MediaModelsLock,
    [string]$Python = 'python.exe',
    [string]$NodeDirectory,
    [Parameter(Mandatory)][string]$FFmpegDirectory,
    [string]$VerifiedFFmpegInventory,
    [Parameter(Mandatory)][string]$LlamaDirectory,
    [Parameter(Mandatory)][string]$LlamaSourceArchive,
    [string]$LlamaVulkanArchive,
    [Parameter(Mandatory)][string]$CorrespondingSourceDirectory,
    [Parameter(Mandatory)][string]$VCRedist,
    [Parameter(Mandatory)][string]$ZxpSignCmd,
    [Parameter(Mandatory)][string]$OutputDirectory,
    [string]$Certificate,
    [Parameter(Mandatory)][string]$Candidate,
    [switch]$QASelfSign,
    [switch]$CoreOnly
)

$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'PackageCore.ps1')
. (Join-Path $PSScriptRoot 'IntegrationDependencies.ps1')
if ($Candidate -cnotmatch '^[a-zA-Z0-9][a-zA-Z0-9.-]{0,60}\z') { throw 'Invalid candidate name.' }
if ($QASelfSign -eq [bool]$Certificate) { throw 'Choose a signing certificate or local QA signing.' }
if (!$QASelfSign -and !$env:AELOC_CEP_CERT_PASSWORD) { throw 'Set AELOC_CEP_CERT_PASSWORD for release signing.' }
if (Test-Path -LiteralPath $OutputDirectory) { throw 'Output directory already exists.' }
$CoreDirectory = (Resolve-Path -LiteralPath $CoreDirectory).Path
if (!$CoreOnly) { Confirm-CepIntegrations -CepRoot $CoreDirectory }
$ZxpSignCmd = (Resolve-Path -LiteralPath $ZxpSignCmd).Path
$output = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($OutputDirectory)
foreach ($source in $CoreDirectory, $CorrespondingSourceDirectory) {
    $base = (Resolve-Path -LiteralPath $source).Path.TrimEnd('\') + '\'
    if ($output.StartsWith($base, [StringComparison]::OrdinalIgnoreCase)) { throw "Output directory inside $base." }
}
$stage = Join-Path $output 'core'
$bundle = Join-Path $output 'bundle'
New-Item -ItemType Directory -Path $output,$stage,$bundle | Out-Null

$archiver = Join-Path $PSScriptRoot 'archive.py'
$runtime = Join-Path $bundle 'runtime.zip'
$runtimeInventory = Join-Path $output 'runtime-inventory.json'
if ($PreparedPayloadDirectory) {
    Copy-Item -LiteralPath (Join-Path $PreparedPayloadDirectory 'runtime.zip') -Destination $runtime
    Copy-Item -LiteralPath (Join-Path $PreparedPayloadDirectory 'runtime-inventory.json') -Destination $runtimeInventory
    & $Python $archiver verify-payload --archive $runtime --inventory $runtimeInventory
} else {
    if (!$PayloadMediaDirectory -or !$PayloadModelsDirectory) { throw 'Supply both detached runtime directories.' }
    $arguments = @($archiver, 'payload', '--archive', $runtime,
        '--inventory', $runtimeInventory, '--media', $PayloadMediaDirectory, '--models', $PayloadModelsDirectory)
    if ($TrackingDirectory) { $arguments += '--tracking', $TrackingDirectory }
    & $Python @arguments
}
if ($LASTEXITCODE) { throw "Runtime archive failed with exit code $LASTEXITCODE." }
$payloadFiles = @(Get-Content -Raw -LiteralPath $runtimeInventory | ConvertFrom-Json)

$pathHashes = @{}
$detached = @{}
foreach ($entry in $payloadFiles) {
    $pathHashes.Add($entry.path, $entry.sha256)
    if ($entry.path -match '^runtime/media/([^/]+)/') { $detached[$Matches[1]] = $true }
}
$sourceMedia = (Resolve-Path -LiteralPath "$CoreDirectory/runtime/media").Path
$split = @(Get-ChildItem -LiteralPath $sourceMedia -Directory -Force -Attributes !ReparsePoint |
    Where-Object { $detached[$_.Name] })
$copy = @($CoreDirectory, $stage, '/E', '/XJ', '/R:1', '/W:1', '/NFL', '/NDL', '/NP')
$copy += '/XD','META-INF','llama','llama-vulkan','__pycache__'
if ($CoreOnly) { $copy += (Join-Path $CoreDirectory 'integrations') }
$copy += @($split | ForEach-Object FullName)
$copy += '/XF','.debug','build-inventory.json','qa-candidate.json','offline-payload.json','*.pyc','third-party-qa.md','FFmpeg-COPYING.GPLv3.txt'
$copy += @(Get-ChildItem -LiteralPath "$CoreDirectory/runtime/models" -File -Force -Filter '*.gguf' | ForEach-Object FullName)
& robocopy.exe @copy
if ($LASTEXITCODE -ge 8) { throw "Core staging failed with exit code $LASTEXITCODE." }

$media = Join-Path $stage 'runtime/media'
$models = Join-Path $stage 'runtime/models'
# A shared directory such as svfi may contain both core-only and detached files.
foreach ($directory in $split) {
    foreach ($file in Get-ChildItem -LiteralPath $directory.FullName -Recurse -File -Force -Attributes !ReparsePoint) {
        $relative = [IO.Path]::GetRelativePath($sourceMedia, $file.FullName).Replace('\', '/')
        if ($pathHashes.ContainsKey("runtime/media/$relative") -or $relative -match '(^|/)__pycache__/|\.pyc$') { continue }
        $target = Join-Path $media $relative
        [void][IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($target))
        [IO.File]::Copy($file.FullName, $target)
    }
}
if ($MediaModelsLock) {
    Copy-Item -LiteralPath $MediaModelsLock -Destination (Join-Path $media 'models.lock.json') -Force
}
if ($PayloadMediaDirectory) {
    Get-ChildItem -LiteralPath $PayloadMediaDirectory -File | Where-Object {
        ($_.Name -like 'models.*.lock.json' -or $_.Name -eq 'upstream-interpolation.inventory.json') -and
        !(Test-Path -LiteralPath (Join-Path $media $_.Name))
    } | Copy-Item -Destination $media
}
Get-ChildItem -LiteralPath $media -File | Where-Object Extension -In '.dll','.exe' | ForEach-Object { Remove-Item -LiteralPath $_.FullName }
Get-ChildItem -LiteralPath $FFmpegDirectory -File | Where-Object Extension -In '.dll','.exe' | Copy-Item -Destination $media
$llama = Join-Path $models 'llama'
New-Item -ItemType Directory -Path $llama | Out-Null
Get-ChildItem -LiteralPath $LlamaDirectory -File | Where-Object {
    $_.Name -ine 'ggml-vulkan.dll' -and ($_.Extension -in '.dll','.exe' -or $_.Name.StartsWith('LICENSE'))
} | Copy-Item -Destination $llama
if ($NodeDirectory) {
    $nodeOut = Join-Path $stage 'runtime/node'
    New-Item -ItemType Directory -Force -Path $nodeOut | Out-Null
    Get-ChildItem -LiteralPath $NodeDirectory -File | Where-Object {
        $_.Name -ieq 'node.exe' -or $_.Name -match '^(LICENSE|NOTICE)'
    } | Copy-Item -Destination $nodeOut -Force
}
foreach ($file in @(
    'CSXS/manifest.xml',
    'runtime/node/node.exe',
    'runtime/media/ffmpeg.exe',
    'runtime/media/ffprobe.exe',
    'runtime/media/models.lock.json',
    'runtime/drag/AeLocalizerDragFile.exe',
    'runtime/quick-effects/AeLocalizerQuickEffects.exe',
    'runtime/models/llama/llama-server.exe',
    'runtime/models/llama/LICENSE'
)) {
    if (!(Test-Path -LiteralPath (Join-Path $stage $file) -PathType Leaf)) { throw "Missing core file $file." }
}
if (!$CoreOnly) { Confirm-CepIntegrations -CepRoot $stage -NodeExecutable (Join-Path $stage 'runtime/node/node.exe') }
if (Get-ChildItem -LiteralPath $llama -File -Filter '*omp*.dll') { throw 'Unexpected OpenMP DLL in llama.cpp.' }

if (!$VerifiedFFmpegInventory) {
    $ffmpeg = Join-Path $media 'ffmpeg.exe'
    $encoders = & $ffmpeg -hide_banner -encoders
    if ($LASTEXITCODE) { throw 'Staged FFmpeg could not list its encoders.' }
    foreach ($encoder in 'png','libx264','libvpx-vp9','libopus') {
        if (!($encoders -cmatch "^\s*[VA][A-Z.]{5}\s+$encoder\s")) {
            throw "Staged FFmpeg is missing the required $encoder encoder."
        }
    }
    $decoders = & $ffmpeg -hide_banner -decoders
    if ($LASTEXITCODE -or !($decoders -cmatch '^\s*V[A-Z.]{5}\s+png\s')) {
        throw 'Staged FFmpeg could not confirm the required PNG decoder.'
    }
}

$lock = Join-Path $models 'llm.lock.json'
$llm = Get-Content -Raw -LiteralPath $lock | ConvertFrom-Json -AsHashtable
$llm.runtime = [ordered]@{
    version = 'b6800 (0398752d), Windows x64 CPU, GGML_OPENMP=OFF, LLAMA_CURL=OFF'
    source = 'https://github.com/ggml-org/llama.cpp/tree/0398752dd450dfabdd1b9e289f6364c2600f6ab5'
    license = 'MIT, with bundled third-party notices'
    archiveSHA256 = (Get-FileHash -LiteralPath $LlamaSourceArchive).Hash
}
foreach ($file in @($llm.files.Keys)) {
    if ($file -match '^llama(?:-vulkan)?[/\\]') { $null = $llm.files.Remove($file) }
}
$null = $llm.Remove('vulkanBackend')
Get-ChildItem -LiteralPath $llama -File | Sort-Object Name | ForEach-Object {
    $llm.files['llama/' + $_.Name] = (Get-FileHash -LiteralPath $_.FullName).Hash
}
$llm | ConvertTo-Json -Depth 8 | Set-Content -Encoding utf8 -LiteralPath $lock
if ($LlamaVulkanArchive) {
    & (Join-Path $PSScriptRoot 'Add-LlamaVulkanBackend.ps1') -ModelsDirectory $models -ReleaseArchive $LlamaVulkanArchive
    $llm = Get-Content -Raw -LiteralPath $lock | ConvertFrom-Json -AsHashtable
}

$VCRedist = (Copy-Item -LiteralPath $VCRedist -Destination (Join-Path $bundle 'VC_redist.x64.exe') -PassThru).FullName
$vcVersion = (Get-Item -LiteralPath $VCRedist).VersionInfo.ProductVersion
if ($vcVersion -notmatch '^\d+\.\d+\.\d+\.\d+$') { throw 'Microsoft VC Redistributable version could not be read.' }
$package = [ordered]@{
    schemaVersion = 1
    candidate = $Candidate
    payloadSHA256 = (Get-FileHash -LiteralPath $runtime).Hash
    vcRedistSHA256 = (Get-FileHash -LiteralPath $VCRedist).Hash
    vcRedistVersion = $vcVersion
}
$package | ConvertTo-Json | Set-Content -Encoding utf8 -LiteralPath (Join-Path $stage 'offline-payload.json')
Copy-Item -LiteralPath (Join-Path $CorrespondingSourceDirectory 'Third-party.md') -Destination $stage
$coreFiles = @(Get-CoreInventory $stage)
foreach ($entry in $coreFiles) { $pathHashes.Add($entry.path, $entry.sha256) }
if ($VerifiedFFmpegInventory) {
    $pattern = '^runtime/media/[^/]+\.(exe|dll)$'
    $known = @{}
    Get-Content -Raw -LiteralPath $VerifiedFFmpegInventory | ConvertFrom-Json | ForEach-Object {
        $path = $_.path.Replace('\', '/')
        if ($path -match $pattern) { $known.Add($path, $_.sha256) }
    }
    if (@($pathHashes.Keys -match $pattern).Count -ne $known.Count) { throw 'Staged FFmpeg file list differs from the verified build.' }
    foreach ($path in $known.Keys) {
        if (!$known[$path] -or $known[$path] -ne $pathHashes[$path]) { throw "FFmpeg SHA-256 mismatch: $path" }
    }
}
function Confirm-LockedFiles($Prefix, $Files) {
    if (!$Files.Count) { throw "No locked files for $Prefix." }
    foreach ($file in $Files.GetEnumerator()) {
        $path = "$Prefix/" + $file.Key.Replace('\', '/')
        $hash = if ($file.Value -is [string]) { $file.Value } else { $file.Value.sha256 }
        if (!$hash -or $pathHashes[$path] -ne $hash) { throw "Packed file SHA-256 mismatch: $path" }
    }
}
if (!($llm.files.Keys -like '*.gguf')) { throw 'No locked Qwen weights.' }
Confirm-LockedFiles 'runtime/models' $llm.files
foreach ($file in Get-ChildItem -LiteralPath $media -File -Filter 'models*.lock.json') {
    $mediaLock = Get-Content -Raw -LiteralPath $file.FullName | ConvertFrom-Json -AsHashtable
    if (!$mediaLock.models -or ($file.Name -eq 'models.lock.json' -and !$mediaLock.models.Count)) { throw "No models in $($file.Name)." }
    if ($file.Name -eq 'models.lock.json' -and !$mediaLock.models.Contains('sam2') -and
        ($pathHashes.Keys -like 'runtime/media/upstream-sam2/*')) {
        throw 'SAM 2 files were packed without their matching media lock entry.'
    }
    foreach ($model in $mediaLock.models.Values) { Confirm-LockedFiles 'runtime/media' $model.files }
}
$interpolation = Join-Path $media 'upstream-interpolation.inventory.json'
if (Test-Path -LiteralPath $interpolation) {
    Confirm-LockedFiles 'runtime/media' (Get-Content -Raw -LiteralPath $interpolation | ConvertFrom-Json -AsHashtable).files
}
($coreFiles + $payloadFiles) | ConvertTo-Json -Depth 4 | Set-Content -Encoding utf8 -LiteralPath (Join-Path $stage 'build-inventory.json')

$core = Join-Path $bundle 'AeLocalizer-CEP.zxp'
Invoke-ZxpSign -Tool $ZxpSignCmd -Stage $stage -Archive $core -Certificate $Certificate -Label 'AeLocalizer CEP Local QA' -Days 3650
$package.coreSHA256 = (Get-FileHash -LiteralPath $core).Hash
$package.qaSelfSigned = [bool]$QASelfSign
$package | ConvertTo-Json | Set-Content -Encoding utf8 -LiteralPath (Join-Path $bundle 'package.json')
foreach ($name in 'Install.cmd','Install.ps1','使用说明.md') {
    Copy-Item -LiteralPath (Join-Path $PSScriptRoot $name) -Destination $bundle
}
Copy-Item -LiteralPath $CorrespondingSourceDirectory -Destination (Join-Path $bundle 'Corresponding-source') -Recurse

$archive = Join-Path $output "AeLocalizer-CEP-$Candidate-offline-x64.zip"
& $Python $archiver package --bundle $bundle --archive $archive
if ($LASTEXITCODE) { throw "Offline archive failed with exit code $LASTEXITCODE." }
[ordered]@{
    candidate = $Candidate
    archive = $archive
    sha256 = (Get-FileHash -LiteralPath $archive).Hash
    bytes = (Get-Item -LiteralPath $archive).Length
    coreZxpSHA256 = $package.coreSHA256
    adobeSignatureVerified = $true
    qaSelfSigned = $package.qaSelfSigned
    signedInventorySHA256 = (Get-FileHash -LiteralPath (Join-Path $stage 'build-inventory.json')).Hash
    payloadSHA256 = $package.payloadSHA256
    checkedMediaAndModelFiles = @($payloadFiles).Count
} | ConvertTo-Json | Tee-Object -LiteralPath (Join-Path $output 'bundle-build.json')
