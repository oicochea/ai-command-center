@echo off
rem Starts the AI Command Center companion, opens the dashboard and logs to data\companion.log.
cd /d "%~dp0"
where node >nul 2>nul || (echo Node.js 18 or newer is required: https://nodejs.org & pause & exit /b 1)
if not exist data mkdir data
start "" http://127.0.0.1:4777
powershell -NoProfile -ExecutionPolicy Bypass -Command "node companion\server.js 2>&1 | Tee-Object -FilePath data\companion.log"
pause
