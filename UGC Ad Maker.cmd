@echo off
rem Double-click to start UGC Ad Maker. It opens in your web browser. Close this window to stop it.
title UGC Ad Maker
cd /d "%~dp0"
if not exist node_modules (
  echo First start: installing what the app needs. This takes a few minutes...
  call npm install
  if errorlevel 1 goto failed
)
if not exist dist\ugc.js (
  echo First start: preparing the app. This takes a minute...
  call npm run build
  if errorlevel 1 goto failed
)
echo.
echo Keep this window open while you make ads. Close it to stop.
echo.
node dist\ugc.js
if errorlevel 1 goto failed
exit /b 0
:failed
echo.
echo UGC Ad Maker stopped because of a problem. Read the message above, or send a photo of this window for help.
pause
exit /b 1
