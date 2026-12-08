$ErrorActionPreference = "Stop"
Set-Location -Path $PSScriptRoot
Write-Host "Starting Hydra Multi-Provider Text Studio strictly on http://127.0.0.1:3026 ..." -ForegroundColor Cyan
node --no-warnings src/launcher.js
