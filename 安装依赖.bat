@echo off
chcp 65001 >nul
title 安装依赖
cd /d "%~dp0"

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
