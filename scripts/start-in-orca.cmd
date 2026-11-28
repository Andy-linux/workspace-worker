@echo off
setlocal
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0autostart-orca-gww.ps1" -KtWaitSeconds 5 -OrcaWaitSeconds 30
endlocal
