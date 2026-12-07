@echo off
setlocal
chcp 65001 >nul
title Idea Radar - Start
"%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -ExecutionPolicy Bypass -File "%~dp0_idea-radar-control.ps1" -Action Start
set "EXIT_CODE=%ERRORLEVEL%"
echo.
if not "%EXIT_CODE%"=="0" echo Khoi dong that bai. Vui long xem thong bao phia tren.
pause
exit /b %EXIT_CODE%
