@echo off
setlocal
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0Install.ps1" %*
set "status=%errorlevel%"
if "%~1"=="" pause
exit /b %status%
