@echo off
title QA Agent
cd /d "%~dp0"

rem Already running? Just open the app window.
powershell -NoProfile -Command "try { Invoke-WebRequest -UseBasicParsing http://127.0.0.1:4800/api/health -TimeoutSec 2 | Out-Null; exit 0 } catch { exit 1 }"
if %errorlevel%==0 (
  powershell -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File "%~dp0scripts\open-app.ps1"
  exit /b
)

rem Open the app window as soon as the server answers.
start "" powershell -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File "%~dp0scripts\open-app.ps1" -WaitForServer

echo Starting QA Agent at http://localhost:4800
echo Keep this window open while you test. Close it to stop the agent.
echo.
call npm run ui
echo.
echo QA Agent stopped.
pause
