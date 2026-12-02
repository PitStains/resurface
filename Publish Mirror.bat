@echo off
rem Builds the read-only static mirror and (with the prompt below) publishes it
rem to Cloudflare Pages behind Cloudflare Access. See publish-mirror.ps1.
cd /d "%~dp0"
where node >nul 2>nul
if errorlevel 1 (
  echo Node.js is required. Install it from https://nodejs.org and run this again.
  pause & exit /b 1
)
echo.
echo   This builds a read-only copy of your library under
echo     %LOCALAPPDATA%\Resurface\mirror
echo   and, if you choose, uploads it to Cloudflare Pages behind your Access login.
echo.
set /p DEPLOY="Upload to Cloudflare after building? (y/N): "
echo.
if /i "%DEPLOY%"=="y" (
  powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0publish-mirror.ps1" -Deploy
) else (
  powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0publish-mirror.ps1"
)
echo.
pause
