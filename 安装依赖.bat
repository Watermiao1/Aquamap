@echo off
chcp 65001 >nul
title 安装依赖
cd /d "%~dp0"

where npm >nul 2>nul
if errorlevel 1 (
  echo 没有找到 Node.js / npm。
  echo 请先安装 Node.js Windows x64 版本，再重新双击本文件：
  echo https://nodejs.org/en/download
  pause
  exit /b 1
)

echo 正在安装依赖 (electron 用国内镜像加速)...
set ELECTRON_MIRROR=https://npmmirror.com/mirrors/electron/
set ELECTRON_BUILDER_BINARIES_MIRROR=https://npmmirror.com/mirrors/electron-builder-binaries/
call npm install

if errorlevel 1 (
    echo.
    echo 安装失败，请检查网络后重试。
) else (
    echo.
    echo 依赖安装完成，以后双击「启动塔科夫地图.bat」即可运行。
)
pause
