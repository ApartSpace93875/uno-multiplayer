@echo off
cd /d "%~dp0"
echo Starting UNO multiplayer server...
node server.js
if errorlevel 1 (
  echo.
  echo Failed to start. Please install Node.js 18+ and make sure "node" is in PATH.
  pause
)
