@echo off
chcp 65001 >nul
echo 正在启动抖音评论自动回复面板...
cd /d "%~dp0"
node server.mjs
pause
