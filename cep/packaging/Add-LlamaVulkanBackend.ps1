#Requires -Version 7.0
[CmdletBinding()]
param(
    [Parameter(Mandatory)][string]$ModelsDirectory,
    [Parameter(Mandatory)][string]$ReleaseArchive
)

$ErrorActionPreference = 'Stop'
$archiveSHA256 = 'A53BDFA993163D21FF50A2A29FDC4E50A87FCB365CA52E7A53AAB88AA9FA23EF'
$archiveFile = (Resolve-Path -LiteralPath $ReleaseArchive).Path
if ((Get-FileHash -LiteralPath $archiveFile).Hash -cne $archiveSHA256) {
    throw 'Use the signed-core-compatible llama.cpp b6800 Windows x64 Vulkan release archive.'
}

$ModelsDirectory = (Resolve-Path -LiteralPath $ModelsDirectory).Path
$lock = Join-Path $ModelsDirectory 'llm.lock.json'
$llm = Get-Content -Raw -LiteralPath $lock | ConvertFrom-Json -AsHashtable
if ($llm.runtime.version -cnotlike 'b6800 (0398752d), Windows x64 CPU,*') {
    throw 'The Vulkan backend requires the matching llama.cpp b6800 CPU runtime.'
}

$relative = 'llama-vulkan/ggml-vulkan.dll'
$target = Join-Path $ModelsDirectory $relative
$archive = [IO.Compression.ZipFile]::OpenRead($archiveFile)
try {
    # The Vulkan DLL uses the bundled ggml ABI. The CPU runtime supplies the server and the other DLLs.
    $entry = $archive.GetEntry('ggml-vulkan.dll')
    if (!$entry) { throw 'The Vulkan release archive does not contain ggml-vulkan.dll.' }
    $null = [IO.Directory]::CreateDirectory((Split-Path -Parent $target))
    [IO.Compression.ZipFileExtensions]::ExtractToFile($entry, $target, $false)
} finally { $archive.Dispose() }

$llm.vulkanBackend = [ordered]@{
    version = 'b6800 (0398752d), Windows x64 Vulkan'
    source = 'https://github.com/ggml-org/llama.cpp/releases/download/b6800/llama-b6800-bin-win-vulkan-x64.zip'
    license = 'MIT'
    archiveSHA256 = $archiveSHA256
}
$llm.files[$relative] = (Get-FileHash -LiteralPath $target).Hash
$llm | ConvertTo-Json -Depth 8 | Set-Content -Encoding utf8 -LiteralPath $lock
