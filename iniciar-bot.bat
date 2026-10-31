@echo off
rem Inicia el bot de WhatsApp y abre la página. Esta ventana debe quedar abierta (puedes minimizarla).
title Bot WhatsApp - NO CERRAR esta ventana
cd /d "%~dp0"

rem Si el bot ya está encendido, solo abre la página
powershell -NoProfile -Command "if (Get-NetTCPConnection -LocalPort 3210 -State Listen -ErrorAction SilentlyContinue) { exit 1 }"
if errorlevel 1 (
  start "" http://localhost:3210
  exit /b
)

rem Abre la página unos segundos después, cuando el bot ya respondió
start "" powershell -NoProfile -WindowStyle Hidden -Command "Start-Sleep 10; Start-Process 'http://localhost:3210'"
call npm run web
pause
