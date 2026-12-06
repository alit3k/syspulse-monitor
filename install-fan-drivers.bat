@echo off
setlocal
net session >nul 2>&1
if %errorlevel% neq 0 (
  echo Requesting Administrator privileges to install NoteBook FanControl and start LibreHardwareMonitor...
  powershell -NoProfile -Command "Start-Process -FilePath '%~f0' -Verb RunAs"
  exit /b
)

echo Setting up NoteBook FanControl and LibreHardwareMonitor for your system...
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\setup-fan-drivers.ps1"

echo.
echo Setup summary:
if exist "%~dp0tools\setup-status.json" (
  type "%~dp0tools\setup-status.json"
)
echo.
echo Done! SysPulse at http://127.0.0.1:4782 will detect NBFC and LibreHardwareMonitor automatically.
pause
endlocal
