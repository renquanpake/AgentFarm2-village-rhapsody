@echo off
rem AgentFarm2 增量更新：只更新新提交变化的文件，走加速器代理
pwsh -NoProfile -ExecutionPolicy Bypass -File "%~dp0af-update.ps1" %*
pause
