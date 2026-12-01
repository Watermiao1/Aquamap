#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""
剧情攻略截图的批量压缩（给 tools/fetch-storylines.js 调用）。

为什么单独一个 python 脚本：Node 这边没有能离线用的图片缩放库（sharp 要编译、
jimp 太慢），而 Pillow 这台机器上现成有。构建期跑一次，产物直接进 data/，
应用里完全离线、不需要 python。

用法:
    python tools/story-images.py <manifest.json>

manifest 是一个数组，每项:
    { "src": "下载到本地的原图路径", "dst": "输出路径", "maxw": 900, "quality": 72 }

原图不删（由调用方决定），已存在且非空的 dst 会被跳过。
"""
import json
import os
import sys

try:
    from PIL import Image
except ImportError:  # pragma: no cover - 环境问题，不是代码问题
    sys.stderr.write('[story-images] 缺少 Pillow，跳过压缩（图片会保持原样）\n')
    sys.exit(2)


def convert(item):
    src = item['src']
    dst = item['dst']
    maxw = int(item.get('maxw') or 900)
    quality = int(item.get('quality') or 72)
    if os.path.exists(dst) and os.path.getsize(dst) > 0:
        return 'skip'
    if not os.path.exists(src) or os.path.getsize(src) == 0:
        return 'missing'
    os.makedirs(os.path.dirname(dst) or '.', exist_ok=True)
    try:
        im = Image.open(src)
        im.load()
    except Exception as e:  # 坏图不该让整批失败
        sys.stderr.write('[story-images] 打不开 %s: %s\n' % (src, e))
        return 'fail'
    if im.mode in ('RGBA', 'LA', 'P'):
        im = im.convert('RGBA')
    else:
        im = im.convert('RGB')
    w, h = im.size
    if w > maxw:
        im = im.resize((maxw, max(1, int(round(h * maxw / float(w))))), Image.LANCZOS)
    try:
        im.save(dst, 'WEBP', quality=quality, method=6)
    except Exception as e:
        sys.stderr.write('[story-images] 写不了 %s: %s\n' % (dst, e))
        return 'fail'
    return 'ok'


def main():
    if len(sys.argv) < 2:
        sys.stderr.write('用法: python tools/story-images.py <manifest.json>\n')
        return 2
    with open(sys.argv[1], 'r', encoding='utf-8') as f:
        items = json.load(f)
    stats = {'ok': 0, 'skip': 0, 'missing': 0, 'fail': 0}
    total_in = 0
    total_out = 0
    for it in items:
        r = convert(it)
        stats[r] = stats.get(r, 0) + 1
        if r == 'ok':
            total_in += os.path.getsize(it['src'])
            total_out += os.path.getsize(it['dst'])
    print(json.dumps({'stats': stats, 'in': total_in, 'out': total_out}, ensure_ascii=False))
    return 0


if __name__ == '__main__':
    sys.exit(main())
