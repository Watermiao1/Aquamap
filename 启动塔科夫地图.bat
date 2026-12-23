@echo off
chcp 65001 >nul
title 淼图-Aqua Map
cd /d "%~dp0"

where npm >nul 2>nul
if errorlevel 1 (
  echo 没有找到 Node.js / npm，请先安装 Node.js 后再运行。
  echo https://nodejs.org/en/download
  pause
  exit /b 1
)

if not exist "node_modules\electron\dist\electron.exe" (
  echo 还没有安装运行依赖，请先双击「安装依赖.bat」。
  pause
  exit /b 1
)

echo 正在启动淼图-Aqua Map...
call npm start
if errorlevel 1 (
  echo.
  echo 启动失败，请把上面的报错信息保留下来。
  pause
)
