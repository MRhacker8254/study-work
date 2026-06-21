@echo off
cd /d "%~dp0"
set PORT=3002
start "" http://localhost:3002
node server.js
pause
