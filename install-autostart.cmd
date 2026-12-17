@echo off
rem Starts the companion automatically and invisibly every time you log in to Windows,
rem and starts it now. Undo with uninstall-autostart.cmd.
cd /d "%~dp0"
where node >nul 2>nul || (echo Node.js 18 or newer is required: https://nodejs.org & pause & exit /b 1)
powershell -NoProfile -ExecutionPolicy Bypass -Command ^
  "$s = (New-Object -ComObject WScript.Shell).CreateShortcut([Environment]::GetFolderPath('Startup') + '\AI Command Center.lnk');" ^
  "$s.TargetPath = \"$env:WINDIR\System32\wscript.exe\";" ^
  "$s.Arguments = '\"' + (Resolve-Path 'scripts\run-hidden.vbs').Path + '\"';" ^
  "$s.WorkingDirectory = (Get-Location).Path; $s.Description = 'AI Command Center companion'; $s.Save();" ^
  "Write-Host 'Autostart installed:' $s.FullName"
wscript.exe "scripts\run-hidden.vbs"
timeout /t 3 >nul
start "" http://127.0.0.1:4777
echo The companion is now running in the background and will start at every login.
echo Its log is in data\companion.log. To stop it, run stop-companion.cmd.
pause
