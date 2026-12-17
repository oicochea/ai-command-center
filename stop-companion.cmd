@echo off
rem Stops the running AI Command Center companion (visible or hidden).
powershell -NoProfile -ExecutionPolicy Bypass -Command ^
  "$p = Get-CimInstance Win32_Process -Filter \"Name='node.exe'\" | Where-Object { $_.CommandLine -like '*companion\server.js*' };" ^
  "if ($p) { $p | ForEach-Object { Stop-Process -Id $_.ProcessId -Force }; Write-Host 'Companion stopped.' } else { Write-Host 'The companion is not running.' }"
pause
