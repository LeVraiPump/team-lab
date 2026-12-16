@echo off
rem Overnight AI training (default 8 hours). Usage: train.cmd [hours]
cd /d "%~dp0"
set H=%1
if "%H%"=="" set H=8
node --use-system-ca engine\train.js --hours %H%
pause
