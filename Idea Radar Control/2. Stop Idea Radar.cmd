@echo off
setlocal
chcp 65001 >nul
title Idea Radar - Stop
"%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -ExecutionPolicy Bypass -File "%~dp0_idea-radar-control.ps1" -Action Stop
set "EXIT_CODE=%ERRORLEVEL%"
echo.
pause
exit /b %EXIT_CODE%
