param([Parameter(Mandatory)][string]$OutputDirectory)
$ErrorActionPreference = 'Stop'
$csc = Join-Path $env:WINDIR 'Microsoft.NET/Framework64/v4.0.30319/csc.exe'
New-Item -ItemType Directory -Force -Path $OutputDirectory | Out-Null
$exe = Join-Path $OutputDirectory 'YingDouyin.exe'
& $csc /nologo /target:exe /platform:x64 /optimize+ /codepage:65001 /reference:System.Web.Extensions.dll "/out:$exe" (Join-Path $PSScriptRoot 'Companion.cs') (Join-Path $PSScriptRoot 'YingDouyin.cs')
if ($LASTEXITCODE) { throw "编译抖音伴随窗口失败，退出码 $LASTEXITCODE" }
