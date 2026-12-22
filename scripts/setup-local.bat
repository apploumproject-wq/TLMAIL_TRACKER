@echo off
setlocal
cd /d "%~dp0.."
where powershell.exe >nul 2>nul
if errorlevel 1 (
  echo Windows PowerShell est introuvable.
  pause
  exit /b 1
)
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0setup-local.ps1"
if errorlevel 1 (
  echo.
  echo La preparation a echoue. Lisez le message ci-dessus.
  pause
  exit /b 1
)
echo.
pause
endlocal
