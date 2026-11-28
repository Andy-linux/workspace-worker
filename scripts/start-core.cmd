@echo off
setlocal
cd /d "%~dp0.."
if not exist dist\core\index.js (
  call .\node_modules\.bin\tsc.cmd
)
node dist\core\index.js
endlocal
