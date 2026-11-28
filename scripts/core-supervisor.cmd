@echo off
setlocal EnableDelayedExpansion
cd /d "%~dp0.."

if not exist dist\core\index.js (
  call .\node_modules\.bin\tsc.cmd
)

set "GWW_SUPERVISED=1"

:loop
echo [%DATE% %TIME%] [SUPERVISOR] Starting GWW Core...
node "%~dp0..\dist\core\index.js"
set "RC=!ERRORLEVEL!"
if "!RC!"=="0" (
  echo [%DATE% %TIME%] [SUPERVISOR] GWW Core exited cleanly ^(code 0^). Supervisor stopping.
  exit /b 0
)
if "!RC!"=="75" (
  echo [%DATE% %TIME%] [SUPERVISOR] Requested restart.
  goto :loop
)
echo [%DATE% %TIME%] [SUPERVISOR] GWW Core exited unexpectedly ^(code !RC!^). Restarting in 3 seconds... ^(Press Ctrl+C to stop^)
timeout /t 3 /nobreak >nul
goto :loop
