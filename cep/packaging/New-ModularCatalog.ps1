#Requires -Version 7.0
[CmdletBinding()]
param(
    [Parameter(Mandatory)][string]$Version,
    [Parameter(Mandatory)][string]$OutputDirectory,
    [string]$CoreDirectory,
    [string]$CoreZxp,
    [Parameter(Mandatory)][string]$MediaDirectory,
    [Parameter(Mandatory)][string]$ModelsDirectory,
    [string]$VCRedist,
    [string]$VCVersion = '14.44.35211.00',
    [string[]]$Mirror = @(),
    [string]$Python = 'python.exe',
    [int]$CompressLevel = 1,
    [switch]$DryRun
)

$ErrorActionPreference = 'Stop'
if (!$DryRun -and (Test-Path -LiteralPath $OutputDirectory)) {
    throw "输出目录已存在，请指定本轮专用新目录: $OutputDirectory"
}
$arguments = @(
    (Join-Path $PSScriptRoot 'modular_catalog.py'),
    '--version', $Version, '--output', $OutputDirectory,
    '--media-dir', $MediaDirectory, '--models-dir', $ModelsDirectory,
    '--vc-version', $VCVersion, '--compress-level', [string]$CompressLevel
)
if ($CoreDirectory) { $arguments += '--core-dir', $CoreDirectory }
if ($CoreZxp) { $arguments += '--core-zxp', $CoreZxp }
if ($VCRedist) { $arguments += '--vc-redist', $VCRedist }
foreach ($m in $Mirror) { $arguments += '--mirror', $m }
if ($DryRun) { $arguments += '--dry-run' }

& $Python @arguments
if ($LASTEXITCODE -ne 0) {
    throw "模块化分包构建失败，退出码: $LASTEXITCODE"
}
