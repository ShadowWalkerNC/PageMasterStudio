@echo off
setlocal EnableExtensions

set "SCRIPT_DIR=%~dp0"
if "%SCRIPT_DIR:~-1%"=="\" set "SCRIPT_DIR=%SCRIPT_DIR:~0,-1%"
set "PS_SCRIPT=%SCRIPT_DIR%\setup-kokoro-local.ps1"

if not exist "%PS_SCRIPT%" (
  echo [PageMaster Studio] Missing setup-kokoro-local.ps1 in %SCRIPT_DIR%
  exit /b 1
)

echo [PageMaster Studio] Local Kokoro-82M setup and 3-voice verification
echo This runs strictly locally once model assets are downloaded or copied from --from-dir.
echo.

powershell.exe -NoProfile -File "%PS_SCRIPT%" %*
set "RC=%ERRORLEVEL%"
if not "%RC%"=="0" (
  echo.
  echo [PageMaster Studio] Kokoro setup/verification exited with code %RC%.
  echo If PowerShell blocked the script due to execution policy, run:
  echo   powershell -NoProfile -File "%PS_SCRIPT%" -VerifyOnly
  echo after consulting your system administrator, or run inside an authorized session.
)
exit /b %RC%
