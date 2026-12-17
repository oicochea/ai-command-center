@echo off
rem Starts the AI Command Center companion in this window and opens the dashboard.
rem If it is already running (for example from autostart), this just opens the dashboard.
cd /d "%~dp0"
where node >nul 2>nul || (echo Node.js 18 or newer is required: https://nodejs.org & pause & exit /b 1)
start "" http://127.0.0.1:4777
node companion\server.js
pause
