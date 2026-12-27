@echo off
rem Starts the phone version of UGC Ad Maker on this PC: the ngrok web address, then the app.
rem Keep this window open while friends use it. Closing it stops the app.
title UGC Phone App
cd /d "%~dp0"
set "UGC_CLOUD_MAX_JOBS=1"
rem Scripts are written with the owner's own Antigravity on this PC. Friends only sign in to Google Flow.
set "UGC_CLOUD_SHARED_AGY=1"
if not exist dist\cloud\server.js call npm.cmd run build || (pause & exit /b 1)
if not exist "%USERPROFILE%\.ugc-cloud\public-url.txt" (echo The web address is missing: %USERPROFILE%\.ugc-cloud\public-url.txt & pause & exit /b 1)
set /p UGC_CLOUD_PUBLIC_URL=<"%USERPROFILE%\.ugc-cloud\public-url.txt"
tasklist /fi "imagename eq ngrok.exe" | find /i "ngrok.exe" >nul || start "UGC web address" /min ngrok http 127.0.0.1:8900 --region in --inspect=false
echo Phone app: %UGC_CLOUD_PUBLIC_URL%
echo Keep this window and the "UGC web address" window open.
:run
node dist\cloud\server.js
echo %date% %time% The app stopped. Starting it again in 5 seconds. Close this window to stop it for good.
timeout /t 5 /nobreak >nul
goto run
