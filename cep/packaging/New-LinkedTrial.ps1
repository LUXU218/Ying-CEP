#requires -Version 7.2
[CmdletBinding()]
param(
    [Parameter(Mandatory)][string]$Components,
    [Parameter(Mandatory)][string]$Frontend,
    [Parameter(Mandatory)][string]$BaseExtension,
    [Parameter(Mandatory)][string]$ZxpSignCmd,
    [Parameter(Mandatory)][string]$Build,
    [Parameter(Mandatory)][string]$OutputDirectory
)
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'PackageCore.ps1')
$cep = Split-Path $PSScriptRoot
if (Test-Path -LiteralPath $Build) { throw "Choose an empty build path: $Build" }
if (Test-Path -LiteralPath $OutputDirectory) { throw "Choose a new output path: $OutputDirectory" }
$ZxpSignCmd = (Resolve-Path -LiteralPath $ZxpSignCmd).Path
if ((Get-FileHash -LiteralPath $ZxpSignCmd).Hash -ne 'FFC2223167225CE61D024EB463FC5AD1A1BE16133F99EF334A646F7311916C98') {
    throw 'Unexpected Adobe ZXPSignCmd build.'
}
$stage = (New-Item -ItemType Directory -Path (Join-Path $Build 'core')).FullName
$out = (New-Item -ItemType Directory -Path $OutputDirectory).FullName
$Build = Split-Path -Parent $stage
function Copy-TrialEntry([string]$Source, [string]$Relative) {
    $target = Join-Path $stage $Relative
    [void][IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($target))
    [IO.File]::Copy($ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($Source), $target, $true)
}
function Copy-TrialTree([string]$Source, [string]$Prefix, [string]$Exclude) {
    $base = (Resolve-Path -LiteralPath $Source).Path
    if ($stage.StartsWith($base + '\', [StringComparison]::OrdinalIgnoreCase)) { throw "Build directory inside $base." }
    foreach ($item in Get-ChildItem -LiteralPath $base -Recurse -File -Force) {
        $rel = [IO.Path]::GetRelativePath($base, $item.FullName).Replace('\','/')
        if (!$Exclude -or $rel -notmatch $Exclude) { Copy-TrialEntry $item.FullName "$Prefix/$rel" }
    }
}
Copy-TrialEntry "$Frontend/index.html" 'index.html'
Copy-TrialTree "$Frontend/assets" 'assets' ''
Copy-TrialEntry "$BaseExtension/vendor/CSInterface.js" 'vendor/CSInterface.js'
Copy-TrialEntry "$BaseExtension/LICENSE" 'LICENSE'
Copy-TrialEntry "$BaseExtension/Third-party.md" 'Third-party.md'
Copy-TrialEntry "$cep/CSXS/manifest.xml" 'CSXS/manifest.xml'
foreach ($folder in 'host','media','local') {
    foreach ($file in Get-ChildItem -LiteralPath "$cep/$folder" -File) {
        if ($file.Extension -in '.jsx','.py','.cjs' -and $file.Name -notlike '*.test.*') {
            Copy-TrialEntry $file.FullName "$folder/$($file.Name)"
        }
    }
}
Copy-TrialTree "$cep/integrations" 'integrations' '(^|/)(tests|__pycache__|node_modules)/|\.(pyc|cs)$|/build\.ps1$'
Copy-TrialTree "$Components/node_modules" 'integrations/layers/node_modules' '(^|/)(\.v8-cache|\.bin|dist-es|src|test|examples)/|\.map$|\.ts$|^\.package-lock'
foreach ($name in 'core-js','abortcontroller-polyfill') {
    Copy-TrialEntry "$cep/frontend/node_modules/$name/LICENSE" "qa-notices/$name-LICENSE.txt"
}
Copy-TrialEntry "$BaseExtension/qa-notices/FlatBuffers-Apache-2.0.txt" 'qa-notices/LaMa-Apache-2.0.txt'
Copy-TrialEntry "$Components/node-LICENSE" 'runtime/node/LICENSE'
Copy-TrialEntry "$Components/node.exe" 'runtime/node/node.exe'
Copy-TrialEntry "$Components/lama_fp32.onnx" 'runtime/layers/lama_fp32.onnx'
Copy-TrialEntry "$Components/YingPhotoshop.exe" 'integrations/photoshop/YingPhotoshop.exe'
Copy-TrialEntry "$Components/AeLocalizerTutorialBrowser.exe" 'runtime/tutorial-browser/AeLocalizerTutorialBrowser.exe'
Copy-TrialEntry "$Components/AeLocalizerSetup.exe" 'runtime/installer/AeLocalizerSetup.exe'
Copy-TrialEntry "$Components/AeLocalizerService.exe" 'runtime/localization/AeLocalizerService.exe'
Copy-TrialEntry "$Components/AeLocalizerQuickEffects.exe" 'runtime/quick-effects/AeLocalizerQuickEffects.exe'
$guardDir = 'runtime/localization/resources/rust-guard'
$guard = 'aelocalizer-guard-host.exe'
Copy-TrialEntry "$Components/$guard" "$guardDir/$guard"
$version = Get-Content -Raw -LiteralPath "$BaseExtension/$guardDir/version.json" | ConvertFrom-Json
$version.sha256 = (Get-FileHash -LiteralPath "$stage/$guardDir/$guard").Hash.ToLowerInvariant()
$version.version = '1.0.44-linked-trial'
$version | ConvertTo-Json -Depth 8 | Set-Content -Encoding utf8 -LiteralPath "$stage/$guardDir/version.json"
$entries = @(Get-CoreInventory $stage)
$lama = $entries | Where-Object { $_.path -eq 'runtime/layers/lama_fp32.onnx' }
if ($lama.sha256 -ne '1faef5301d78db7dda502fe59966957ec4b79dd64e16f03ed96913c7a4eb68d6') { throw 'LaMa model mismatch' }
$entries | ConvertTo-Json | Set-Content -Encoding utf8 -LiteralPath "$stage/linked-inventory.json"
$archive = Join-Path $out 'Ying-Local.zxp'
Invoke-ZxpSign -Tool $ZxpSignCmd -Stage $stage -Archive $archive -Label 'AeLocalizer Linked Local QA' -Days 365
$hash = (Get-FileHash -LiteralPath $archive).Hash
(Get-Content -LiteralPath "$PSScriptRoot/Switch-LinkedTrial.cs" -Raw).Replace('__ZXP_SHA256__', $hash) |
    Set-Content -LiteralPath "$Build/Trial.cs" -Encoding utf8BOM
$csc = Join-Path $env:WINDIR 'Microsoft.NET/Framework64/v4.0.30319/csc.exe'
& $csc /nologo /optimize+ /reference:System.IO.Compression.dll /reference:System.IO.Compression.FileSystem.dll "/out:$out\YingTrial.exe" "$Build\Trial.cs"
if ($LASTEXITCODE) { throw 'Trial installer compilation failed' }
foreach ($name in '启用试用','还原原版') {
    $action = if ($name -eq '启用试用') { 'Install' } else { 'Restore' }
    @('@echo off', 'setlocal', ('"%~dp0YingTrial.exe" ' + $action), 'set "rc=%errorlevel%"', 'pause', 'exit /b %rc%') |
        Set-Content -Encoding ascii -LiteralPath "$out/$name.cmd"
}
Copy-Item -LiteralPath "$cep/integrations/README.md" -Destination "$out/使用说明.md"
Copy-Item -LiteralPath "$cep/integrations/photoshop/YingLayers.jsx" -Destination "$out/PS 拆图.jsx"
Copy-Item -LiteralPath "$cep/integrations/editors/YingPremiere.jsx" -Destination "$out/PR 导入.jsx"
@('@echo off','setlocal','set "entry=%APPDATA%\Adobe\CEP\extensions\AeLocalizer-CEP\integrations\editors\YingEditors.cmd"',
  'if not exist "%entry%" (echo Install Ying Local first. & pause & exit /b 1)','"%entry%"') |
    Set-Content -Encoding ascii -LiteralPath "$out/生成剪辑包.cmd"
$hash
