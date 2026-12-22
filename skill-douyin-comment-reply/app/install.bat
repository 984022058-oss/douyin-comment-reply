@echo off
chcp 65001 >nul
echo ============================================
echo   抖音评论自动回复 - 一键安装部署脚本
echo ============================================
echo.

cd /d "%~dp0"

echo [1/3] 检查 Node.js 环境...
where node >nul 2>nul
if errorlevel 1 (
    echo ❌ 未检测到 Node.js，请先安装 Node.js 18+（https://nodejs.org）
    echo    安装后重新运行本脚本
    pause
    exit /b 1
)
for /f "delims=" %%v in ('node -v') do echo    当前 Node 版本: %%v

echo.
echo [2/3] 安装项目依赖（npm install）...
call npm install
if errorlevel 1 (
    echo ❌ 依赖安装失败，请检查网络后重试
    pause
    exit /b 1
)
echo    ✅ 依赖安装完成

echo.
echo [3/3] 安装 Playwright 浏览器（Chromium）...
call npx playwright install chromium
if errorlevel 1 (
    echo ⚠️ Chromium 下载失败，可稍后手动执行: npx playwright install chromium
) else (
    echo    ✅ Chromium 安装完成
)

echo.
echo ============================================
echo   部署完成！
echo ============================================
echo.
echo   下一步操作：
echo   1. 启动面板:   node server.mjs  （或双击 启动面板.bat）
echo   2. 浏览器打开:  http://localhost:8799
echo   3. 首次使用请先扫码登录:  node server/login.mjs
echo      （登录后 profile 保存在 .playwright/douyin-profile）
echo.
echo   更多说明见 部署说明.md
echo.
pause
