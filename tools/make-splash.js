'use strict';

/**
 * 生成启动图 —— **两张，文案不同**：
 *
 *   1. `build/splash.bmp`   576×432   → electron-builder portable 的 `splashImage`
 *      （NSIS 自解压时显示。portable 每次启动真的要把 ~1.3GB 解到 %TEMP%，
 *        所以这里才该写"首次启动要解压内置数据"。）
 *   2. `renderer/splash.png` 1520×950 → **应用内**启动画面（`renderer/splash.html` 里
 *      `<img src="splash.png">`，窗口 760×475 @2x）。dir 版和源码模式看到的是这张，
 *      它们**不解压**任何东西，所以文案不能写"要解压 800MB"。
 *
 * 2026-11-16 踩的坑：只改了 `build/splash.bmp`，结果用户跑 dir 版看到的还是 10 月那张
 * 旧图 —— 因为 dir 版根本不经过 NSIS，走的是应用内 splash.html。
 *
 * 为什么要用 Electron 自己渲染：项目里没有图片库，而这些字要"烧"进像素里
 * （没有运行时文案可改）。起隐藏窗口 → CSS 画 → capturePage → 写文件。
 * 布局全部用 **vh / 百分比**，所以 576×432 和 1520×950 两个尺寸共用一套样式。
 *
 * 用法：`node_modules/.bin/electron tools/make-splash.js`
 *   （打包前跑一次即可；`npm run make:splash` 现在指向这个脚本）
 */
const path = require('path');
const fs = require('fs');
const os = require('os');
const { app, BrowserWindow } = require('electron');

// 必须强制 1:1：Windows 150% 缩放下 capturePage 会给放大后的尺寸，布局坐标全错位
app.commandLine.appendSwitch('force-device-scale-factor', '1');

const ROOT = path.join(__dirname, '..');

/** 两个变体：同一个模板，不同尺寸和提示语 */
const VARIANTS = [
  {
    out: path.join(ROOT, 'build', 'splash.bmp'),
    w: 576,
    h: 432,
    kind: 'bmp',
    hint: '首次启动要解压内置数据（约 1.3 GB），请稍候…',
  },
  {
    out: path.join(ROOT, 'renderer', 'splash.png'),
    // 窗口按**实际尺寸** 760x475 建（和 main.js 里 splashWin 一致），再靠 zoomFactor=2
    // 让页面按 2 倍渲染、capturePage 拿到 1520x950。
    // 直接建 1520x950 的窗口会 ERR_FAILED(-2)：这个尺寸已经贴着/超过屏幕可用高度了。
    w: 760,
    h: 475,
    zoom: 2,
    kind: 'png',
    hint: '正在加载地图与物资数据…',
  },
];

/** 把 nativeImage.toBitmap() 的 BGRA 写成 24 位 BMP（自下而上、每行 4 字节对齐） */
function writeBmp24(bgra, w, h, file) {
  const rowSize = Math.ceil((w * 3) / 4) * 4;
  const pixelSize = rowSize * h;
  const fileSize = 54 + pixelSize;
  const out = Buffer.alloc(fileSize);
  out.write('BM', 0);
  out.writeUInt32LE(fileSize, 2);
  out.writeUInt32LE(54, 10);
  out.writeUInt32LE(40, 14);
  out.writeInt32LE(w, 18);
  out.writeInt32LE(h, 22);
  out.writeUInt16LE(1, 26);
  out.writeUInt16LE(24, 28);
  out.writeUInt32LE(pixelSize, 34);
  out.writeInt32LE(2835, 38);
  out.writeInt32LE(2835, 42);
  for (let y = 0; y < h; y += 1) {
    const srcY = h - 1 - y; // toBitmap 是自上而下，BMP 是自下而上
    for (let x = 0; x < w; x += 1) {
      const si = (srcY * w + x) * 4;
      const di = 54 + y * rowSize + x * 3;
      out[di] = bgra[si];
      out[di + 1] = bgra[si + 1];
      out[di + 2] = bgra[si + 2];
    }
  }
  fs.writeFileSync(file, out);
}

/**
 * 页面模板。尺寸全部用 vh / 百分比 —— 576×432（1.33）和 1520×950（1.6）共用，
 * 换成固定 px 的话两个尺寸得维护两套。
 */
function html(w, h, hint) {
  return `<!DOCTYPE html><html><head><meta charset="utf-8"><style>
  *{margin:0;padding:0;box-sizing:border-box}
  /* 用视口单位而不是 ${w}px：zoomFactor=2 时 CSS 视口只有窗口的一半，
     写死 760px 会被裁成左上角一块（踩过：文字全没了，只剩半个水印） */
  body{width:100vw;height:100vh;overflow:hidden;
       background:radial-gradient(120% 90% at 78% 8%, #123044 0%, #0b141c 42%, #070a0e 100%);
       font-family:"Microsoft YaHei","Segoe UI",sans-serif;position:relative}
  /* 底部渐变遮罩：让文字区压得住背景 */
  .mask{position:absolute;left:0;right:0;bottom:0;height:40vh;
        background:linear-gradient(to bottom,rgba(0,0,0,0) 0%,rgba(0,0,0,.88) 34%,rgba(0,0,0,.96) 100%)}
  .t{position:absolute;left:4.2vw;right:4.2vw}
  .title{top:62%;font-size:7.9vh;font-weight:700;color:#fff;letter-spacing:.1vh}
  .sub{top:73%;font-size:3.4vh;color:#7dd3fc;letter-spacing:.05vh}
  .hint{top:78.7%;font-size:3.2vh;color:#fbbf24}
  .foot{top:87%;font-size:2.8vh;color:#8b95a5}
  /* 上半部分：淡网格 + 大字水印，别显得空 */
  .grid{position:absolute;inset:0;
        background-image:linear-gradient(rgba(125,211,252,.055) 1px,transparent 1px),
                         linear-gradient(90deg,rgba(125,211,252,.055) 1px,transparent 1px);
        background-size:5.9vh 5.9vh;
        -webkit-mask-image:radial-gradient(65% 55% at 50% 34%,#000 0%,transparent 100%)}
  .wm{position:absolute;left:0;right:0;top:24%;text-align:center;
      font-size:12.5vh;font-weight:800;letter-spacing:2.3vh;color:rgba(125,211,252,.10)}
  </style></head><body>
  <div class="grid"></div>
  <div class="wm">AQUA MAP</div>
  <div class="mask"></div>
  <div class="t title">淼图-Aqua Map</div>
  <div class="t sub">离线地图 · 自动识图 · 截图定位 · 物价与物资资料库</div>
  <div class="t hint">${hint}</div>
  <div class="t foot">与 Battlestate Games 无关 · 游戏素材版权归原公司所有</div>
  </body></html>`;
}

/** 渲染一张：建隐藏窗口 → 截图 → 按 kind 写文件 */
async function render({ out, w, h, kind, hint, zoom }) {
  const win = new BrowserWindow({
    width: w, height: h, show: false, frame: false, resizable: false,
    // 不用 offscreen：1520x950 那种尺寸下 offscreen 会 ERR_FAILED(-2) 加载失败，
    // show:false 的普通窗口 capturePage 一样能拿到内容，且不会闪。
    webPreferences: { offscreen: false },
  });
  // 写临时文件再 loadFile：1520x950 那种大窗口用 data: URL 会 ERR_FAILED(-2)
  // （Chromium 对超长 data URL + offscreen 的组合不稳），本地文件最省事。
  const tmp = path.join(os.tmpdir(), `aquamap-splash-${w}x${h}.html`);
  fs.writeFileSync(tmp, html(w, h, hint), 'utf-8');
  const z = zoom || 1;
  await win.loadFile(tmp);
  // setZoomFactor 必须在页面加载**之后**调，加载前调会被忽略（踩过）
  if (z !== 1) {
    win.webContents.setZoomFactor(z);              // 页面按 z 倍渲染，截图尺寸也跟着 z 倍
    await new Promise((r) => setTimeout(r, 400));  // 等重排
  }
  await new Promise((r) => setTimeout(r, 700)); // 等字体就位
  let img = await win.webContents.capturePage();
  const wantW = Math.round(w * z);
  const wantH = Math.round(h * z);
  if (img.getSize().width !== wantW || img.getSize().height !== wantH) {
    img = img.resize({ width: wantW, height: wantH, quality: 'best' }); // 兜底
  }
  const size = img.getSize();
  if (kind === 'bmp') writeBmp24(img.toBitmap(), size.width, size.height, out);
  else fs.writeFileSync(out, img.toPNG());
  win.destroy();
  try { fs.unlinkSync(tmp); } catch { /* 临时文件删不掉也无所谓 */ }
  console.log(`已生成 ${path.relative(ROOT, out)}  ${size.width}x${size.height}`);
}

// **必须挡住默认行为**：Electron 在「所有窗口都关了」时会自动 quit。
// 第一张图渲染完 win.destroy() 之后窗口数归零，应用直接退出 —— 第二张
// new BrowserWindow 就报 ERR_FAILED(-2)，看着像"大尺寸加载不了"，其实是进程要没了。
app.on('window-all-closed', () => { /* 还要渲染下一张，别退出 */ });

// 一次进程只渲染一张：同一进程里 destroy 掉第一个窗口后再建第二个会卡死
// （loadFile 的 promise 永远不 resolve，进程挂到超时）。
// `--app` = 只出 renderer/splash.png，不带 = 只出 build/splash.bmp。
// package.json 的 make:splash 就是连着跑两次。
const wantApp = process.argv.includes('--app');
app.whenReady().then(async () => {
  const v = VARIANTS.find((x) => (wantApp ? x.kind === 'png' : x.kind === 'bmp'));
  try {
    if (v) await render(v);
    else console.error('没有匹配的变体');
  } catch (e) {
    console.error('生成失败:', e && e.message);
  }
  app.quit();
});
