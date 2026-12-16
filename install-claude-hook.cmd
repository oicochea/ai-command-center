@echo off
rem Adds the AI Command Center status line to Claude Code (backs up settings first).
cd /d "%~dp0"
where node >nul 2>nul || (echo Node.js 18 or newer is required: https://nodejs.org & pause & exit /b 1)
if not exist data mkdir data
powershell -NoProfile -ExecutionPolicy Bypass -Command "node scripts\install-claude-hook.js 2>&1 | Tee-Object -FilePath data\install-claude-hook.log"
pause
