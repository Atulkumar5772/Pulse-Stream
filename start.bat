@echo off
cd /d "%~dp0"
echo Starting PulseStream on http://localhost:3456 ...
start "" http://localhost:3456
node server.js
pause
