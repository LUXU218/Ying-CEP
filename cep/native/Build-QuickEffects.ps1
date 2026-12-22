#Requires -Version 7.0
param(
    [Parameter(Mandatory)][string]$OutputDirectory,
    [Parameter(Mandatory)][string]$WebView2Sdk,
    [Parameter(Mandatory)][string]$VsToolsDirectory
)

$ErrorActionPreference = 'Stop'
$output = [IO.Path]::GetFullPath($OutputDirectory)
$sdk = (Resolve-Path -LiteralPath $WebView2Sdk).ProviderPath
$setup = Join-Path (Resolve-Path -LiteralPath $VsToolsDirectory).ProviderPath 'VC/Auxiliary/Build/vcvars64.bat'
$include = Join-Path $sdk 'build/native/include'
$loader = Join-Path $sdk 'build/native/x64/WebView2LoaderStatic.lib'
New-Item -ItemType Directory -Path $output -Force | Out-Null
$environment = & cmd.exe /d /c "call `"$setup`" >nul && set"
if ($LASTEXITCODE) { throw 'Unable to load the Visual Studio x64 build environment.' }
$compiler = [Diagnostics.ProcessStartInfo]::new()
$compiler.UseShellExecute = $false
$compiler.WorkingDirectory = $output
foreach ($entry in $environment) {
    if ($entry -match '^(PATH|INCLUDE|LIB|LIBPATH)=(.*)$') { $compiler.Environment[$Matches[1]] = $Matches[2] }
}
foreach ($directory in $compiler.Environment['PATH'].Split(';', [StringSplitOptions]::RemoveEmptyEntries)) {
    $candidate = Join-Path $directory 'cl.exe'
    if (Test-Path -LiteralPath $candidate -PathType Leaf) { $compiler.FileName = $candidate; break }
}
if (!$compiler.FileName) { throw 'The Visual Studio build environment did not provide cl.exe.' }
foreach ($argument in @('/nologo', '/std:c++20', '/O2', '/MT', '/EHsc', '/utf-8', '/W4', '/DUNICODE', '/D_UNICODE',
    '/I', $include, (Join-Path $PSScriptRoot 'QuickEffects.cpp'), '/Fe:AeLocalizerQuickEffects.exe',
    '/link', '/SUBSYSTEM:CONSOLE', $loader, 'ole32.lib', 'user32.lib', 'version.lib', 'shlwapi.lib', 'advapi32.lib')) {
    $compiler.ArgumentList.Add($argument)
}
$process = [Diagnostics.Process]::Start($compiler)
$process.WaitForExit()
if ($process.ExitCode) { throw "Quick Effects compilation returned $($process.ExitCode)." }
foreach ($name in 'LICENSE.txt', 'NOTICE.txt') {
    Copy-Item -LiteralPath (Join-Path $sdk $name) -Destination (Join-Path $output $name)
}
Join-Path $output 'AeLocalizerQuickEffects.exe'
