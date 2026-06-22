@echo off
cd /d "%~dp0"
echo Starting Smart Tuition Center...
echo Keep this window open while using the website.
start "" http://localhost:3000
node server.js
pause
