#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
PaddleOCR 常驻识别服务（替代 ocr-helper.exe 的 Windows OCR）。

用法（常驻服务模式，默认）：
    python paddle_ocr.py
    # 从 stdin 读一行：
    #   "<x> <y> <w> <h>"            截屏识别（屏幕坐标，物理像素）
    #   "f <path> [x y z w]"         识别**图片文件**（可选：只识别图内某一块）
    # 普通请求的识别结果向 stdout 输出一行文字（UTF-8），多行用 \n 连接。
    #   "d <x> <y> <w> <h>"         查价用：返回带 text/score/box 的单行 JSON。
    # 新客户端优先走 d；旧版助手不认识 d 时客户端会自动退回普通纯文本协议。
    # 输入 "quit" 或 EOF 退出。

用法（单次模式，调试用）：
    python paddle_ocr.py <x> <y> <w> <h>
    python paddle_ocr.py f <path> [x y w h]

坐标说明：x/y 为屏幕左上角坐标（物理像素），w/h 为宽高（物理像素）。
主进程（main.js）已经把 DIP 坐标乘 scaleFactor 换算成物理像素再传进来。

为什么常驻：PaddleOCR 模型加载要数秒，每次按键都重新起进程会卡到无法用；
常驻进程模型只加载一次，之后每次识别都是毫秒级。
"""

import sys
import io
import os
import json
import shutil

# 离线优先：模型已缓存到本地时不要联网
os.environ.setdefault("PADDLE_PDX_MODEL_SOURCE", "BOS")


def _is_ascii_path(p):
    return bool(p) and all(ord(ch) < 128 for ch in p)


def _is_under_windows_users(p):
    """判断路径是否落在 C:\\Users\\...（含 Public）下。

    Paddle Inference 的 C++ Config 在 Windows 上打不开非 ASCII 路径；而中文用户名
    的默认缓存正好在 C:\\Users\\<中文名>\\.paddlex。这里不仅拒绝非 ASCII，也拒绝
    整个 C:\\Users，避免 ASCII 用户名仍然把缓存留在用户目录里。
    """
    try:
        p = os.path.abspath(p)
        drive, _ = os.path.splitdrive(p)
        users = os.path.join((drive or "C:") + os.sep, "Users")
        return os.path.commonpath([os.path.normcase(p), os.path.normcase(users)]) == os.path.normcase(users)
    except (ValueError, OSError):
        return False


def _safe_paddle_cache_dir():
    """选一个纯 ASCII、可写的模型缓存目录（优先 ProgramData，不碰用户目录）。"""
    program_data = os.environ.get("ProgramData") or os.environ.get("PROGRAMDATA") or r"C:\ProgramData"
    candidates = [
        os.path.join(program_data, "AquaMap", "paddlex"),
        r"C:\AquaMapCache\paddlex",
    ]
    for path in candidates:
        if not _is_ascii_path(path) or _is_under_windows_users(path):
            continue
        try:
            os.makedirs(path, exist_ok=True)
            if os.access(path, os.W_OK):
                return path
        except OSError:
            continue
    return ""


def _valid_model_dir(path):
    """旧缓存是否完整到值得搬。PaddleX 只看目录存在，坏缓存也会被复用。"""
    json_path = os.path.join(path, "inference.json")
    params_path = os.path.join(path, "inference.pdiparams")
    try:
        if os.path.getsize(json_path) < 1024:
            return False
        if os.path.getsize(params_path) < 1024 * 1024:
            return False
        with open(json_path, "r", encoding="utf-8") as f:
            json.load(f)
        return True
    except (OSError, ValueError):
        return False


def _migrate_legacy_models(cache_dir):
    """把旧的 ~/.paddlex 模型搬到新的 ASCII 缓存，避免用户再等一次下载。

    旧目录可能就在中文用户名下；Python 自己读写没问题，搬过去后 Paddle 的 C++
    才能正常打开。只搬完整模型，坏缓存跳过让它重新下载。
    """
    old_root = os.path.join(os.path.expanduser("~"), ".paddlex", "official_models")
    new_root = os.path.join(cache_dir, "official_models")
    if os.path.normcase(os.path.abspath(old_root)) == os.path.normcase(os.path.abspath(new_root)):
        return
    if not os.path.isdir(old_root):
        return
    try:
        os.makedirs(new_root, exist_ok=True)
    except OSError:
        return
    for name in ("PP-OCRv5_mobile_det", "PP-OCRv5_mobile_rec"):
        src = os.path.join(old_root, name)
        dst = os.path.join(new_root, name)
        if not _valid_model_dir(src):
            continue
        if os.path.exists(dst):
            if _valid_model_dir(dst):
                continue
            # 旧版本可能留下“目录在、文件不全”的半截缓存；先挪开，别让 PaddleX 继续复用。
            try:
                os.replace(dst, dst + ".bad-" + str(os.getpid()))
            except OSError:
                continue
        tmp = dst + ".tmp-" + str(os.getpid())
        try:
            if os.path.exists(tmp):
                shutil.rmtree(tmp)
            shutil.copytree(src, tmp)
            os.replace(tmp, dst)
        except OSError as e:
            sys.stderr.write("cache migrate skip %s: %s\n" % (name, e))
            try:
                shutil.rmtree(tmp)
            except OSError:
                pass


def _configure_paddle_cache():
    """在 import paddleocr 之前设置缓存目录，否则 PaddleX 已经按旧路径初始化了。"""
    current = os.environ.get("PADDLE_PDX_CACHE_HOME", "")
    if current and _is_ascii_path(current) and not _is_under_windows_users(current):
        try:
            os.makedirs(current, exist_ok=True)
        except OSError:
            pass
        else:
            _migrate_legacy_models(current)
            return current

    safe = _safe_paddle_cache_dir()
    if safe:
        os.environ["PADDLE_PDX_CACHE_HOME"] = safe
        _migrate_legacy_models(safe)
    return safe


# 必须在 get_ocr() 里 `from paddleocr import PaddleOCR` 之前执行。
_PADDLE_CACHE_DIR = _configure_paddle_cache()

# PyInstaller 冻结环境下的一个硬伤：paddlex.inference.utils.official_models 无条件 `import modelscope`，
# 而 modelscope 强依赖 torch（modelscope.utils.torch_utils -> import torch.multiprocessing）。
# 我们的 OCR 只用 PP-OCRv5 文字识别（模型已本地缓存），用不到 modelscope 的模型下载，且 spec 里已排除 torch
# —— 于是运行时 `import modelscope` 会崩在 torch.multiprocessing。
# 修复：给 modelscope 塞一个假的顶级模块，让 `import modelscope` 直接命中 stub、跳过 torch 依赖。
# （modelscope.hub.errors 在 official_models 里已有 try/except 兜底。）
# 注意：importlib.metadata 的版本探测问题已由 spec 里收集 dist-info 解决，这里无需再 patch。
if getattr(sys, 'frozen', False):
    import types
    _ms_stub = types.ModuleType('modelscope')
    _ms_stub.__path__ = []
    sys.modules.setdefault('modelscope', _ms_stub)

# 放大倍数（小字识别提升明显；区域本来就小，放大 2~3 倍效果好）
SCALE = 3

# 常驻服务协议的结束哨兵 —— 必须和 main.js 的 OCR_END_MARK 一致。
# 识别结果是多行文本，光靠换行分不清"这条响应结束了"还是"文本中间有换行"，
# 客户端只能一直读到这一行才认为本次响应完整（详见 main.js 里 paddleRequest 的注释）。
END_MARK = "__OCR_END__"

# 常驻模式下，模型只初始化一次
_ocr = None


def get_ocr():
    global _ocr
    if _ocr is None:
        # 延迟导入：保证单次模式下没装 paddle 时能给出清晰报错，而不是直接崩
        from paddleocr import PaddleOCR
        # 用 **mobile** 模型（实测数据见下），不是默认的 server 模型：
        #   同一张 1280x1440 左半侧（缩 0.7）：server 20.1s / 90 行 -> mobile 13.1s / 121 行。
        #   又快 35%，识别到的文本行还更多（server 的检测模型对界面小字漏检明显）。
        #   模型体积 22MB vs 166MB，常驻内存也小一大截 —— 塔科夫本身吃内存，这里省一分是一分。
        # enable_mkldnn 必须保持 False：paddle 3.3.1 的 oneDNN 在这个模型上直接抛
        #   NotImplementedError (onednn_instruction.cc)，不是"性能开关没开"的问题。
        # cpu_threads=4：实测 4 线程和 8/16 线程速度几乎一样（12.8s vs 13.2s，瓶颈不在核数），
        #   但线程越少越不跟游戏抢 CPU。
        # 塔科夫物品名以英文+数字为主，用 ch 模型（中英混合）覆盖中文界面与英文物品名。
        _ocr = PaddleOCR(
            lang="ch",
            ocr_version="PP-OCRv5",
            text_detection_model_name="PP-OCRv5_mobile_det",
            text_recognition_model_name="PP-OCRv5_mobile_rec",
            device="cpu",
            cpu_threads=4,
            enable_mkldnn=False,
            use_doc_orientation_classify=False,
            use_doc_unwarping=False,
            use_textline_orientation=False,
        )
    return _ocr


def _scale_for(width):
    """按图宽选放大倍数（<1 表示缩小）。

    截屏查价是"屏幕上那一小块"（几百像素），放大 3 倍对识别率提升明显；
    但「截图添加任务」喂进来的是整张 2560x1440 游戏截图的左半侧（1280x1440），
    实测这个尺寸单张要 ~30 秒（10 张就是 5 分钟，用户等不了）。
    缩到 0.7 倍（≈896x1008）后文字仍有 15px 左右，Paddle 的识别网络会把文本行
    统一缩放到 48px 高再认，精度基本不掉，速度快一倍多。
    """
    if width >= 1200:
        return 0.7
    if width >= 700:
        return 1.5
    return SCALE


def _ocr_lines(img, scale=None, prefer_left=False):
    """识别图片并返回带置信度、位置框的文字行。

    prefer_left=True（**只给查价用**）：按每个文本框的左上角 x 排序，最左边的块
    排在最前面。PaddleOCR 默认按检测顺序输出，游戏里鼠标悬停的 tooltip 常常排在
    右边相邻物品的标签之后（实测截图输出过 "清 / 花瓶 / Clin玻璃清洁剂 / 156%"），
    主进程一拿第一个词去匹配就会认成旁边那个物品。
    任务截图识别不能开这个开关：那是整张大图，必须保持原来的行顺序。
    返回的 box 已换算回**原始图片**坐标；Paddle 的 rec_boxes 是放大后图片上的坐标，
    不除回来，调用方拿它做几何排序会随字体大小/分辨率漂移。
    """
    from PIL import Image

    # 放大 + 转成 numpy 数组（PaddleOCR 接受 ndarray / 路径 / bytes）
    if img.width < 1 or img.height < 1:
        return []
    k = _scale_for(img.width) if scale is None else scale
    if k != 1:
        img = img.resize((int(img.width * k), int(img.height * k)), Image.LANCZOS)

    import numpy as np
    arr = np.array(img.convert("RGB"))

    ocr = get_ocr()
    result = ocr.predict(arr)

    found = []
    for res in result:
        rec = res.get("rec_texts", [])
        boxes = res.get("rec_boxes", None)
        scores = res.get("rec_scores", None)
        for i, t in enumerate(rec):
            t = (t or "").strip()
            if not t:
                continue
            score = None
            if scores is not None and i < len(scores):
                try:
                    score = max(0.0, min(1.0, float(scores[i])))
                except (TypeError, ValueError):
                    score = None
            box = None
            if boxes is not None and i < len(boxes):
                try:
                    b = [float(v) / k for v in boxes[i]]
                    box = [round(v, 2) for v in b]
                except (TypeError, ValueError, IndexError):
                    box = None
            found.append({"text": t, "score": score, "box": box, "_i": i})

    # 查价仍按最左优先；任务截图保持 Paddle 原始顺序。
    # 没有坐标时用识别序号兜底，至少不会在 sort 时把这些行丢掉。
    if prefer_left:
        found.sort(key=lambda r: ((r["box"][0] if r["box"] else float(r["_i"])), r["_i"]))
    for r in found:
        r.pop("_i", None)
    return found


def _ocr_image(img, scale=None, prefer_left=False):
    """对一张 PIL 图做识别，返回按行拼接的文字（行间 \n）。"""
    return "\n".join(r["text"] for r in _ocr_lines(img, scale, prefer_left))


def recognize(x, y, w, h):
    from PIL import ImageGrab

    # 1. 截屏（ImageGrab 用物理像素，与 main.js 传的坐标一致）
    #    all_screens=True 是必需的：不加的话抓的只是**主屏**，副屏（尤其是摆在主屏
    #    左侧、坐标为负的）会截到图外一片黑。主进程现在用 Electron 的
    #    dipToScreenPoint() 算物理坐标，多屏混合 DPI 也能给出正确的虚拟桌面坐标，
    #    这边就必须按整个虚拟桌面来抓。
    img = ImageGrab.grab(bbox=(x, y, x + w, y + h), all_screens=True)

    # 2. 识别：查价截的是屏幕上的一小块，固定放大 SCALE 倍（这条路径的精度是调过的，别动）
    return _ocr_image(img, SCALE, prefer_left=True)


def recognize_detail(x, y, w, h):
    """查价专用结构化识别：保留每一行的文字、置信度和原始截取区域坐标。"""
    from PIL import ImageGrab
    img = ImageGrab.grab(bbox=(x, y, x + w, y + h), all_screens=True)
    return {
        "version": 1,
        "width": int(w),
        "height": int(h),
        "lines": _ocr_lines(img, SCALE, prefer_left=True),
    }


def recognize_file(path, box=None):
    """识别图片文件。box=(x, y, w, h) 时只识别图内这一块（像素，相对图片左上角）。

    为什么需要它：查价是"截屏幕上的那一小块"，而"截图添加任务"要识别的是
    游戏自己存下来的 PNG 文件（用户在游戏里按 Print Screen 生成的）——
    那种图不在屏幕上摆着，只能读文件。整图分辨率高，按 _scale_for 自动决定缩放
    （大图缩小、小图放大），既快又不掉精度。
    """
    from PIL import Image

    img = Image.open(path)
    if box:
        x, y, w, h = box
        x = max(0, int(x)); y = max(0, int(y))
        w = max(1, int(w)); h = max(1, int(h))
        img = img.crop((x, y, min(img.width, x + w), min(img.height, y + h)))
    return _ocr_image(img)


def main_serve():
    # 强制 UTF-8 输入/输出。
    # stdin 也必须转：任务截图路径里带 Windows 用户名（C:\Users\张默涵\...），
    # Node 写进来的是 UTF-8，而 Windows 默认 stdin 是 GBK；不转会读到乱码路径，
    # PIL 打开失败 -> 每条都返回空，表现就是「识物可以，添加任务不行」。
    sys.stdin = io.TextIOWrapper(sys.stdin.buffer, encoding="utf-8", errors="replace")
    sys.stdout = io.TextIOWrapper(sys.stdout.buffer, encoding="utf-8", errors="replace", newline="")

    def emit(text):
        """写一条响应：正文 + 结束哨兵。

        识别结果是**多行**文本，光靠换行客户端没法判断"这条响应到哪结束"。
        旧版没有哨兵，客户端看到第一个换行就收工，于是每张任务截图只拿到
        最上面一行（8 张图 = 8 行，任务一个都匹配不上）。哨兵必须每条都发，
        包括错误响应，否则客户端会一直等到超时。
        """
        sys.stdout.write("%s\n%s\n" % (text, END_MARK))
        sys.stdout.flush()

    # 预加载模型（第一次调用会卡几秒，之后都是毫秒级）
    sys.stderr.write("loading model...\n")
    sys.stderr.flush()
    try:
        get_ocr()
    except Exception as e:
        import traceback
        sys.stderr.write("MODEL_LOAD_FAIL: %s\n" % e)
        traceback.print_exc(file=sys.stderr)
        sys.stderr.flush()
        emit("OCR_ERROR: model load failed")
        return
    sys.stderr.write("ready\n")
    sys.stderr.flush()

    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        if line.lower() in ("quit", "exit", "q"):
            break
        parts = line.split()
        # 结构化查价：d x y w h。旧版助手不认识 d，会回 OCR_ERROR；
        # Node 端 parseOcrDetailResponse 返回 null 后自动补发一条普通坐标请求。
        if parts[0].lower() in ("d", "detail"):
            try:
                if len(parts) < 5:
                    raise ValueError("need x y w h")
                x, y, w, h = (int(v) for v in parts[1:5])
                w = max(8, w)
                h = max(8, h)
                data = recognize_detail(x, y, w, h)
                emit(json.dumps(data, ensure_ascii=False, separators=(",", ":")))
            except Exception as e:
                emit("OCR_ERROR: %s: %s" % (type(e).__name__, e))
            continue
        # 文件模式：f <path> [x y w h]（路径可能带空格，所以从右往左取那 4 个数字）
        if parts[0].lower() in ("f", "file"):
            rest = line[len(parts[0]):].strip()
            box = None
            tail = rest.rsplit(None, 4)
            if len(tail) == 5 and all(t.lstrip("-").isdigit() for t in tail[1:]):
                rest = tail[0]
                box = tuple(int(t) for t in tail[1:])
            path = rest.strip().strip('"')
            try:
                emit(recognize_file(path, box))
            except Exception as e:
                emit("OCR_ERROR: %s: %s" % (type(e).__name__, e))
            continue
        if len(parts) < 4:
            emit("OCR_ERROR: need x y w h")
            continue
        try:
            x, y, w, h = int(parts[0]), int(parts[1]), int(parts[2]), int(parts[3])
        except ValueError:
            emit("OCR_ERROR: bad args")
            continue
        w = max(8, w)
        h = max(8, h)
        try:
            emit(recognize(x, y, w, h))
        except Exception as e:
            emit("OCR_ERROR: %s: %s" % (type(e).__name__, e))


def main_once(x, y, w, h):
    sys.stdout = io.TextIOWrapper(sys.stdout.buffer, encoding="utf-8", errors="replace", newline="")
    w = max(8, w)
    h = max(8, h)
    try:
        text = recognize(x, y, w, h)
        sys.stdout.write(text + "\n")
    except Exception as e:
        sys.stdout.write("OCR_ERROR: %s: %s\n" % (type(e).__name__, e))


def main_once_file(path, box):
    sys.stdout = io.TextIOWrapper(sys.stdout.buffer, encoding="utf-8", errors="replace", newline="")
    try:
        text = recognize_file(path, box)
        sys.stdout.write(text + "\n")
    except Exception as e:
        sys.stdout.write("OCR_ERROR: %s: %s\n" % (type(e).__name__, e))


if __name__ == "__main__":
    if len(sys.argv) >= 3 and sys.argv[1].lower() in ("f", "file"):
        box = None
        if len(sys.argv) >= 7:
            try:
                box = tuple(int(v) for v in sys.argv[3:7])
            except ValueError:
                box = None
        main_once_file(sys.argv[2], box)
    elif len(sys.argv) >= 5:
        try:
            x, y, w, h = int(sys.argv[1]), int(sys.argv[2]), int(sys.argv[3]), int(sys.argv[4])
        except ValueError:
            sys.stderr.write("bad args\n")
            sys.exit(1)
        main_once(x, y, w, h)
    else:
        main_serve()
