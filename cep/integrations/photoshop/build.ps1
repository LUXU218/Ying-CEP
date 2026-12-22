param([Parameter(Mandatory)][string]$OutputDirectory)
$ErrorActionPreference = 'Stop'
$csc = Join-Path $env:WINDIR 'Microsoft.NET/Framework64/v4.0.30319/csc.exe'
New-Item -ItemType Directory -Force -Path $OutputDirectory | Out-Null
$exe = Join-Path $OutputDirectory 'YingPhotoshop.exe'
& $csc /nologo /target:winexe /optimize+ /reference:System.Web.Extensions.dll "/out:$exe" (Join-Path $PSScriptRoot 'YingPhotoshop.cs')
if ($LASTEXITCODE) { throw "编译 Photoshop 拆图入口失败，退出码 $LASTEXITCODE" }
Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'YingLayers.jsx') -Destination $OutputDirectory -Force
