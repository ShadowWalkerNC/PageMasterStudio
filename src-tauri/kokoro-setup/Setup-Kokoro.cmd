@echo off
setlocal
if /I "%~1"=="BibleDesk" goto run
if /I "%~1"=="PageMasterStudio" goto run
echo Usage: Setup-Kokoro.cmd BibleDesk or Setup-Kokoro.cmd PageMasterStudio
exit /b 2
:run
powershell.exe -NoLogo -NoProfile -File "%~dp0Setup-Kokoro.ps1" -App "%~1"
exit /b %errorlevel%
