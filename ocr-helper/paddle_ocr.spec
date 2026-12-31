# -*- mode: python ; coding: utf-8 -*-
# PyInstaller 打包配置：把 paddle_ocr.py 打成独立 exe（自带 Python + paddleocr + paddle 全部依赖）
# 用法：pyinstaller ocr-helper/paddle_ocr.spec --noconfirm

import os
import glob
from PyInstaller.utils.hooks import collect_all, collect_dynamic_libs, collect_data_files

# spec 所在目录 = ocr-helper/，脚本就在同一目录
_script = os.path.join(SPECPATH, 'paddle_ocr.py')

datas = []
binaries = []
hiddenimports = []

# 0) 关键：收集各依赖包的 dist-info 元数据，让 importlib.metadata 在冻结环境下能正常读版本。
#    paddlex 的 is_dep_available / require_extra 依赖 importlib.metadata.version()/metadata() 探测依赖，
#    没有 dist-info 时它们会误判（要么报 DependencyError，要么误 import 未打包的可选依赖）。
#
#    这里**不能写死路径**：原来写的是本机的 r"D:\PYTHON\Lib\site-packages"，
#    在 GitHub Actions 里那个目录不存在，glob 返回空列表 —— 打包不会报错，
#    但产物一跑就因为读不到版本而误判依赖（2026-12-01 改成 CI 构建时发现）。
#    用 sysconfig 取当前解释器的真实 site-packages，本地和 CI 都正确。
import sysconfig

_SITE = sysconfig.get_paths()["purelib"]
for _dist in glob.glob(os.path.join(_SITE, "*.dist-info")):
    _name = os.path.basename(_dist)
    datas.append((_dist, _name))

# 1) paddle：整个包的数据文件 + 动态库 + 隐藏导入（paddle 有大量运行时加载的子模块）
for pkg in ['paddle']:
    d, b, h = collect_all(pkg)
    datas += d
    binaries += b
    hiddenimports += h

# 2) paddleocr / paddlex：模型配置、字体、静态资源
for pkg in ['paddleocr', 'paddlex']:
    d, b, h = collect_all(pkg)
    datas += d
    binaries += b
    hiddenimports += h

# 3) opencv (cv2) / numpy 的动态库
binaries += collect_dynamic_libs('cv2')
binaries += collect_dynamic_libs('numpy')

# 4) scikit-image / scipy：paddlex.inference.models 无条件 import anomaly_detection，
#    它依赖 skimage（进而 scipy）。这两个库 OCR 本身用不到，但不打进去 models/__init__ 会 import 崩。
for pkg in ['skimage', 'scipy']:
    d, b, h = collect_all(pkg)
    datas += d
    binaries += b
    hiddenimports += h

# 5) Cython：paddle.utils.cpp_extension 顶层 `from setuptools.command.build_ext import build_ext`，
#    而 setuptools 的 build_ext import 时会尝试加载 Cython.Compiler，其 Code.py 初始化会去读
#    Cython/Utility/CppSupport.cpp 等源码文件。onefile 模式默认只收 .py/.pyc，这些 .cpp/.h 没进去，
#    导致 predictor 初始化时报 FileNotFoundError。collect_all 会把 Utility/*.cpp 等数据文件一并打包。
for pkg in ['Cython', 'jinja2']:
    d, b, h = collect_all(pkg)
    datas += d
    binaries += b
    hiddenimports += h

a = Analysis(
    [_script],
    pathex=[],
    binaries=binaries,
    datas=datas,
    hiddenimports=hiddenimports,
    hookspath=[],
    hooksconfig={},
    runtime_hooks=[],
    excludes=[
        'torch', 'torchvision', 'torchaudio', 'matplotlib', 'tkinter',
        # 以下都是 paddlex 的可选依赖，OCR 文字识别用不到；排除它们能大幅瘦身。
        # modelscope 强依赖 torch，运行时已被 paddle_ocr.py 里的 stub 跳过（必须排除，否则打包时连带拉入 torch）。
        # 注意：huggingface_hub / aistudio_sdk / requests 是 official_models.py 的无条件 import，不能排除。
        # scipy/skimage 已在上方显式 collect（anomaly_detection 需要），所以这里不再排除 scipy。
        'modelscope', 'transformers', 'timm', 'tensorboardX', 'uvicorn',
        'yt_dlp', 'websockets', 'curl_cffi', 'mutagen', 'brotli',
        # 本机开发环境可能同时装有多个 Qt 绑定，Paddle OCR 不需要它们。
        'PyQt5', 'PyQt6', 'PySide2', 'PySide6',
    ],
    noarchive=False,
)
pyz = PYZ(a.pure)

# ── onedir 而不是 onefile（用户 2026-11-15 定）──
# onefile 每次启动都要把 ~880MB 解到 %TEMP%\_MEIxxxxx，磁盘 IO 打满、主进程能卡 117 秒。
# onedir 把依赖直接摆在目录里，启动时零解包。代价是产物从「一个 exe」变成一个目录（体积也变大）。
exe = EXE(
    pyz,
    a.scripts,
    [],
    exclude_binaries=True,   # ← 关键：二进制交给下面的 COLLECT，不再塞进 exe
    name='paddle_ocr',
    debug=False,
    bootloader_ignore_signals=False,
    strip=False,
    upx=False,
    upx_exclude=[],
    runtime_tmpdir=None,
    console=True,          # 保留 stdin/stdout，维持常驻服务协议
    disable_windowed_traceback=False,
    argv_emulation=False,
    target_arch=None,
    codesign_identity=None,
    entitlements_file=None,
)

coll = COLLECT(
    exe,
    a.binaries,
    a.datas,
    strip=False,
    upx=False,
    name='paddle_ocr',
)
