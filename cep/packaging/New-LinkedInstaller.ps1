#requires -Version 7.2
[CmdletBinding()]
param(
    [Parameter(Mandatory)][string]$BaseZxp,
    [Parameter(Mandatory)][string]$LinkedZxp,
    [Parameter(Mandatory)][ValidatePattern('^[0-9a-fA-F]{64}$')][string]$BaseSha256,
    [Parameter(Mandatory)][ValidatePattern('^[0-9a-fA-F]{64}$')][string]$LinkedSha256,
    [Parameter(Mandatory)][string]$ZxpSignCmd,
    [Parameter(Mandatory)][string]$SetupExecutable,
    [Parameter(Mandatory)][string]$Build,
    [Parameter(Mandatory)][string]$OutputDirectory,
    [Parameter(Mandatory)][ValidatePattern('^[a-zA-Z0-9][a-zA-Z0-9._-]{0,40}$')][string]$Version,
    [string]$Python = 'python.exe'
)
$ErrorActionPreference = 'Stop'
. "$PSScriptRoot/PackageCore.ps1"
. "$PSScriptRoot/IntegrationDependencies.ps1"

$tool = (Resolve-Path -LiteralPath $ZxpSignCmd).Path
if ((Get-FileHash -LiteralPath $tool).Hash -ne 'FFC2223167225CE61D024EB463FC5AD1A1BE16133F99EF334A646F7311916C98') {
    throw 'Adobe ZXPSignCmd 版本不匹配。'
}
if ((Test-Path -LiteralPath $Build) -or (Test-Path -LiteralPath $OutputDirectory)) {
    throw '请分别指定尚未创建的构建和输出目录。'
}
$baseFile = (Resolve-Path -LiteralPath $BaseZxp).Path
$manager = (Resolve-Path -LiteralPath $SetupExecutable).Path
$pythonPath = (Get-Command $Python -CommandType Application -ErrorAction Stop | Select-Object -First 1).Source
$linkedFile = (Resolve-Path -LiteralPath $LinkedZxp).Path
$out = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($OutputDirectory)
$work = (New-Item -ItemType Directory -Path $Build).FullName
$stage = Join-Path $work 'core'
$archive = Join-Path $work 'local.zxp'
$previousTemp, $previousTmp = $env:TEMP, $env:TMP
Push-Location -LiteralPath $work
try {
    $env:TEMP = $env:TMP = $work
    foreach ($source in @(@($baseFile, $BaseSha256), @($linkedFile, $LinkedSha256))) {
        if ((Get-FileHash -LiteralPath $source[0]).Hash -ne $source[1]) { throw "安装包摘要不匹配 $($source[0])" }
        # ZXPSignCmd 验签时会解包到工作目录或临时目录。逐包回收，避免与待签核心同时占盘。
        $check = New-Item -ItemType Directory -Path (Join-Path $work ('verify-' + [guid]::NewGuid().ToString('N')))
        Push-Location -LiteralPath $check.FullName
        try {
            $env:TEMP = $env:TMP = $check.FullName
            & $tool -verify $source[0] -certInfo
            if ($LASTEXITCODE) { throw "无法验证安装包签名 $($source[0])" }
        } finally {
            $env:TEMP = $env:TMP = $work
            Pop-Location
            $check.Refresh()
            if ($check.Parent.FullName -ne $work -or ($check.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
                throw "无法确认验签目录 $($check.FullName)"
            }
            Remove-Item -LiteralPath $check.FullName -Recurse -Force
        }
    }
    & $pythonPath -B "$PSScriptRoot/linked_installer.py" stage $baseFile $linkedFile $stage $manager
    if ($LASTEXITCODE) { throw '无法组装独立核心。' }
    Confirm-CepIntegrations -CepRoot $stage -NodeExecutable "$stage/runtime/node/node.exe"
    Invoke-ZxpSign -Tool $tool -Stage $stage -Archive $archive -Label 'AeLocalizer Linked Core Local QA' -Days 365
    & $pythonPath -B "$PSScriptRoot/linked_installer.py" catalog $archive $out $Version
    if ($LASTEXITCODE) { throw '无法生成离线清单。' }
    Copy-Item -LiteralPath "$work/signature-verification.txt" -Destination $out
    Copy-Item -LiteralPath "$stage/runtime/installer/AeLocalizerSetup.exe" -Destination $out
    Get-FileHash -LiteralPath "$out/AeLocalizerSetup.exe", "$out/installer-catalog.json"
} finally {
    Pop-Location
    $env:TEMP, $env:TMP = $previousTemp, $previousTmp
}
