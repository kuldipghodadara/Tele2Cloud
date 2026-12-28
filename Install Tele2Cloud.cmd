@echo off
rem First-time setup: downloads the app parts, adds a desktop shortcut and starts Tele2Cloud.
title Tele2Cloud setup
cd /d "%~dp0"
where npm >nul 2>nul
if errorlevel 1 (
  echo Node.js is needed first. Install the LTS version from https://nodejs.org and run this again.
  pause
  exit /b 1
)
powershell -NoProfile -ExecutionPolicy Bypass -File "scripts\close-running.ps1"
echo Installing Tele2Cloud. This takes a few minutes the first time...
call npm install --no-fund --no-audit
if errorlevel 1 (
  echo.
  echo The installation did not finish. Check your internet connection and run this again.
  pause
  exit /b 1
)
if not exist "vendor\rclone.exe" call npm run vendor
powershell -NoProfile -ExecutionPolicy Bypass -File "scripts\setup-shortcut.ps1"
start "" wscript.exe //B //NoLogo "Start Tele2Cloud.vbs"
