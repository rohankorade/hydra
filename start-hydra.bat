@echo off
title Hydra AI Studio (127.0.0.1:3026)
cd /d "%~dp0"

where node >nul 2>nul
if %errorlevel% neq 0 (
  echo.
  echo [ERROR] Node.js is not installed or not in PATH.
  echo Please install Node.js v22 LTS or v24+ from https://nodejs.org/ and restart this launcher.
  echo.
  pause
  exit /b 1
)

if not exist "node_modules\" (
  echo [Hydra] First-time setup: installing dependencies...
  call npm install
  if %errorlevel% neq 0 (
    echo.
    echo [ERROR] npm install failed. Please check your internet connection and try again.
    pause
    exit /b 1
  )
)

echo.
echo [Hydra] Starting Hydra on http://127.0.0.1:3026 ...
echo [Hydra] Keep this window open while using Hydra. Press Ctrl+C to stop.
echo.

start "" cmd /c "timeout /t 2 /nobreak >nul & start http://127.0.0.1:3026"
node --no-warnings src/launcher.js
pause
