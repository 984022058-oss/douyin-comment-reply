@echo off
chcp 936 >nul
title douyin comment auto-reply - launcher
cd /d "%~dp0"
if errorlevel 1 (
    echo [ERROR] cannot enter script directory
    pause
    exit /b 1
)

set "PORT=8799"
set "NODE_EXE=C:\Users\Administrator\.workbuddy\binaries\node\versions\22.22.2-6\node.exe"
if not exist "%NODE_EXE%" (
    where node >nul 2>nul
    if errorlevel 1 (
        echo [ERROR] Node.js not found: %NODE_EXE%
        echo Install Node.js 18+ or edit NODE_EXE in this script.
        pause
        exit /b 1
    )
    set "NODE_EXE=node"
)

netstat -ano | findstr ":8799" | findstr "LISTENING" >nul 2>nul
if not errorlevel 1 (
    echo Panel already running, opening browser...
    start "" "http://localhost:8799"
    timeout /t 2 >nul
    exit /b 0
)

echo Starting panel...
start "douyin-panel" /min "%NODE_EXE%" "server.mjs"
timeout /t 6 >nul

netstat -ano | findstr ":8799" | findstr "LISTENING" >nul 2>nul
if errorlevel 1 (
    echo.
    echo [FAILED] port 8799 not listening.
    echo Run this manually to see the error:
    echo   "%NODE_EXE%" "server.mjs"
    echo.
    pause
    exit /b 1
)

start "" "http://localhost:8799"
echo Started: http://localhost:8799
echo To stop: close the minimized douyin-panel window from taskbar.
timeout /t 4 >nul
exit /b 0
