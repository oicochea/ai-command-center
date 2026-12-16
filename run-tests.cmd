@echo off
rem Runs the AI Command Center regression tests and saves the result to data\test-results.txt.
cd /d "%~dp0"
where node >nul 2>nul || (echo Node.js 18 or newer is required: https://nodejs.org & pause & exit /b 1)
if not exist data mkdir data
powershell -NoProfile -ExecutionPolicy Bypass -Command "node tests\run-tests.js 2>&1 | Tee-Object -FilePath data\test-results.txt"
pause
