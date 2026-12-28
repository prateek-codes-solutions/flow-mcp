@echo off
rem Saves your Google Gemini key on this PC. It writes the ad scripts for the phone app.
title Save Gemini Key
cd /d "%~dp0"
echo Get a key at https://aistudio.google.com/apikey
echo.
node dist\cloud\gemini-script.js
echo.
pause
