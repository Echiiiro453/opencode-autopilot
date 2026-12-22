@echo off
setlocal
cd /d "%~dp0"
title Diagnostico do Autopilot
call npm.cmd run doctor
pause
