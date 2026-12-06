@echo off
setlocal
net session >nul 2>&1
if %errorlevel% neq 0 (
  echo Requesting Administrator privileges for SSD SMART and Fan EC sensors...
  powershell -NoProfile -Command "Start-Process -FilePath '%~f0' -Verb RunAs"
  exit /b
)

if exist "%~dp0tools\LibreHardwareMonitor\LibreHardwareMonitor.exe" (
  tasklist /FI "IMAGENAME eq LibreHardwareMonitor.exe" 2>nul | find /I "LibreHardwareMonitor.exe" >nul
  if errorlevel 1 (
    start "" /min "%~dp0tools\LibreHardwareMonitor\LibreHardwareMonitor.exe"
  )
)

call "%~dp0start.bat"
endlocal
