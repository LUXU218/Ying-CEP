@echo off
setlocal
chcp 65001 >nul
set "node=%~dp0..\..\runtime\node\node.exe"
if not exist "%node%" (
    echo Bundled Node.js is missing. Please restore the complete package.
    pause
    exit /b 1
)
"%node%" "%~dp0export.cjs" --picker
if errorlevel 1 (
    pause
    exit /b 1
)
