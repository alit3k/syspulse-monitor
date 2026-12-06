@echo off
setlocal
cd /d "%~dp0"
set PORT=4782
set URL=http://127.0.0.1:%PORT%

echo Starting SysPulse Hardware Monitor on %URL%...
start "SysPulse Server" /min cmd /c "node server.mjs"
timeout /t 2 /nobreak >nul

set "EDGE=%ProgramFiles(x86)%\Microsoft\Edge\Application\msedge.exe"
if not exist "%EDGE%" set "EDGE=%ProgramFiles%\Microsoft\Edge\Application\msedge.exe"

if exist "%EDGE%" (
  start "" "%EDGE%" --app=%URL% --window-size=1240,840
) else (
  start "" "%URL%"
)
endlocal
