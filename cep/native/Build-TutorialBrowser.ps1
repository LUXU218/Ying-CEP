param(
    [Parameter(Mandatory)][string]$OutputDirectory,
    [Parameter(Mandatory)][string]$WebView2Sdk,
    [Parameter(Mandatory)][string]$VsToolsDirectory
)

$ErrorActionPreference = 'Stop'
$OutputDirectory = [IO.Path]::GetFullPath($OutputDirectory)
$WebView2Sdk = (Resolve-Path -LiteralPath $WebView2Sdk).ProviderPath
$VsToolsDirectory = (Resolve-Path -LiteralPath $VsToolsDirectory).ProviderPath
$compilerSetup = Join-Path $VsToolsDirectory 'VC/Auxiliary/Build/vcvars64.bat'
$include = Join-Path $WebView2Sdk 'build/native/include'
$library = Join-Path $WebView2Sdk 'build/native/x64'
$required = @($compilerSetup, (Join-Path $include 'WebView2.h'), (Join-Path $library 'WebView2LoaderStatic.lib'),
    (Join-Path $WebView2Sdk 'LICENSE.txt'), (Join-Path $WebView2Sdk 'NOTICE.txt'))
foreach ($file in $required) {
    if (!(Test-Path -LiteralPath $file -PathType Leaf)) { throw "Missing build dependency $file" }
}

New-Item -ItemType Directory -Path $OutputDirectory -Force | Out-Null
$setupEnvironment = & cmd.exe /d /c "call `"$compilerSetup`" >nul && set"
if ($LASTEXITCODE) { throw "Visual Studio build environment returned $LASTEXITCODE" }
$captured = @{}
foreach ($entry in $setupEnvironment) {
    if ($entry -match '^(PATH|INCLUDE|LIB|LIBPATH)=(.*)$') { $captured[$Matches[1]] = $Matches[2] }
}
$compiler = [Diagnostics.ProcessStartInfo]::new()
$compilerPath = foreach ($directory in $captured['PATH'].Split(';')) {
    if (!$directory) { continue }
    $candidate = Join-Path $directory 'cl.exe'
    if (Test-Path -LiteralPath $candidate -PathType Leaf) { $candidate; break }
}
if (!$compilerPath) { throw 'The Visual Studio build environment did not provide cl.exe' }
$compiler.FileName = $compilerPath
$compiler.UseShellExecute = $false
$compiler.WorkingDirectory = $OutputDirectory
foreach ($name in $captured.Keys) { $compiler.Environment[$name] = $captured[$name] }
$arguments = @('/nologo', '/std:c++20', '/O2', '/MT', '/EHsc', '/utf-8', '/W4', '/DUNICODE', '/D_UNICODE', '/I', $include,
    (Join-Path $PSScriptRoot 'TutorialBrowser.cpp'), '/Fe:AeLocalizerTutorialBrowser.exe', '/link', '/SUBSYSTEM:CONSOLE',
    (Join-Path $library 'WebView2LoaderStatic.lib'), 'ole32.lib', 'oleaut32.lib', 'gdi32.lib', 'user32.lib', 'urlmon.lib',
    'version.lib', 'shlwapi.lib', 'advapi32.lib')
foreach ($argument in $arguments) { $compiler.ArgumentList.Add($argument) }
$program = [Diagnostics.Process]::Start($compiler)
$program.WaitForExit()
if ($program.ExitCode) { throw "Tutorial browser compilation returned $($program.ExitCode)" }

foreach ($name in @('LICENSE.txt', 'NOTICE.txt')) {
    Copy-Item -LiteralPath (Join-Path $WebView2Sdk $name) -Destination (Join-Path $OutputDirectory $name)
}
