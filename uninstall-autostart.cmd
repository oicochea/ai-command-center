@echo off
rem Stops starting the companion at login (it keeps running until you stop it or log out).
powershell -NoProfile -ExecutionPolicy Bypass -Command ^
  "$p = [Environment]::GetFolderPath('Startup') + '\AI Command Center.lnk'; if (Test-Path $p) { Remove-Item $p; Write-Host 'Autostart removed.' } else { Write-Host 'Autostart was not installed.' }"
echo To stop the running companion now, run stop-companion.cmd.
pause
