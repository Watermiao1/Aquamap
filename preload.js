'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('api', {
  getState: () => ipcRenderer.invoke('state:get'),
  onState: (cb) => {
    const h = (_e, state) => cb(state);
    ipcRenderer.on('state', h);
    return () => ipcRenderer.removeListener('state', h);
  },
  getConfig: () => ipcRenderer.invoke('config:get'),
  setConfig: (patch) => ipcRenderer.invoke('config:set', patch),
  // 诊断日志（写进 userData/app.log）。用于"缩放记不住"这类只在真实操作中复现的问题。
  logToApp: (msg) => ipcRenderer.send('app:log', msg),
  listMaps: () => ipcRenderer.invoke('map:list'),
  selectMap: (sel) => ipcRenderer.invoke('map:select', sel),
  setFloor: (floor) => ipcRenderer.invoke('floor:set', floor),
  // 右键标点（主窗口发起）：广播给主进程，雷达窗口跟着画同一个点 + 人-点连线
  setRightPin: (pin) => ipcRenderer.invoke('right-pin:set', pin),
  toggleMini: () => ipcRenderer.invoke('mini:toggle'),
  // Alt + 滚轮：缩放雷达本身（不是缩放里面的地图）
  miniResizeBy: (deltaY) => ipcRenderer.invoke('mini:resize-by', deltaY),
  // 大地图（用户 2026-11-23）：F7 打开几乎全屏的地图，Esc/Tab/F7 关闭
  miniSetSizeHotkeys: (patch) => ipcRenderer.invoke('mini:set-size-hotkeys', patch),
  bigmapToggle: () => ipcRenderer.invoke('bigmap:toggle'),
  bigmapClose: () => ipcRenderer.invoke('bigmap:close'),
  bigmapSetHotkey: (input) => ipcRenderer.invoke('bigmap:set-hotkey', input),
  // 三狗追踪：主界面「三狗报告」按钮手动拉一次
  goonReports: () => ipcRenderer.invoke('goon:reports'),
  ensureMini: () => ipcRenderer.invoke('mini:ensure'),
  setMiniOpacity: (o) => ipcRenderer.invoke('mini:opacity', o),
  // Ctrl + 拖动：平移圆盘里的地图。位置由主进程轮询真实光标后推送（透明窗口上
  // pointermove/指针捕获不可靠，光标一离开圆盘就断）
  miniDragStart: () => ipcRenderer.invoke('mini:drag-start'),
  miniDragEnd: () => ipcRenderer.invoke('mini:drag-end'),
  miniPanStart: () => ipcRenderer.invoke('mini:pan-start'),
  miniPanEnd: () => ipcRenderer.invoke('mini:pan-end'),
  onMiniPanBegin: (cb) => {
    const h = (_e, p) => cb(p);
    ipcRenderer.on('mini:pan-begin', h);
    return () => ipcRenderer.removeListener('mini:pan-begin', h);
  },
  onMiniPanEnd: (cb) => {
    const h = (_e, p) => cb(p);
    ipcRenderer.on('mini:pan-end', h);
    return () => ipcRenderer.removeListener('mini:pan-end', h);
  },
  onMiniPan: (cb) => {
    const h = (_e, p) => cb(p);
    ipcRenderer.on('mini:pan', h);
    return () => ipcRenderer.removeListener('mini:pan', h);
  },
  miniProbe: (msg) => ipcRenderer.invoke('mini:probe', msg),
  miniCtrlState: () => ipcRenderer.invoke('mini:ctrl-state'),
  miniStatus: () => ipcRenderer.invoke('mini:status'),
  miniClickThrough: (on) => ipcRenderer.invoke('mini:click-through', on),
  miniCenterRect: (r) => ipcRenderer.send('mini:center-rect', r),
  miniUnlockRect: (rect) => ipcRenderer.send('mini:unlock-rect', rect),
  onLockHot: (cb) => {
    const h = (_e, hot) => cb(hot);
    ipcRenderer.on('mini:lock-hot', h);
    return () => ipcRenderer.removeListener('mini:lock-hot', h);
  },
  // 锁定态下主进程用全局滚轮钩子转发来的滚轮缩放事件
  onMiniWheel: (cb) => {
    const h = (_e, ev) => cb(ev);
    ipcRenderer.on('mini:wheel', h);
    return () => ipcRenderer.removeListener('mini:wheel', h);
  },
  // OCR 查价浮窗：主进程识别+查价后把结果推来渲染
  onOcrResult: (cb) => {
    const h = (_e, p) => cb(p);
    ipcRenderer.on('ocr:result', h);
    return () => ipcRenderer.removeListener('ocr:result', h);
  },
  miniPing: () => ipcRenderer.invoke('mini:ping'),
  resizeMini: (scale) => ipcRenderer.send('mini:resize', scale),
  pickScreenshot: () => ipcRenderer.invoke('util:pick-screenshot'),
  // 设置页的目录：选择文件夹（返回 {path} 或 null）/ 在资源管理器里打开
  pickFolder: (opts) => ipcRenderer.invoke('util:pick-folder', opts),
  openPath: (p) => ipcRenderer.invoke('util:open-path', p),
  openExternal: (url) => ipcRenderer.invoke('util:open-external', url),
  // 手动标注（世界坐标，按地图分开存）
  getAnnotations: () => ipcRenderer.invoke('annotations:get'),
  setAnnotations: (data) => ipcRenderer.invoke('annotations:set', data),
  syncViewport: (viewport) => ipcRenderer.invoke('view:sync', viewport),
  onViewportSync: (cb) => {
    const h = (_e, v) => cb(v);
    ipcRenderer.on('viewport:sync', h);
    return () => ipcRenderer.removeListener('viewport:sync', h);
  },
  getStateForMini: () => ipcRenderer.invoke('state:sync-mini'),
  // 沙箱故障横幅的「打开诊断」（用户 2026-12-01）：打开最新一份证据归档目录
  openDiagnostics: () => ipcRenderer.invoke('diag:open'),
  // ---- 自动更新（用户 2026-12-01）----
  // 查：force=true 忽略"6 小时内查过"的限制（用户手动点按钮时用）
  checkUpdate: (opts) => ipcRenderer.invoke('update:check', opts),
  downloadUpdate: () => ipcRenderer.invoke('update:download'),
  applyUpdate: () => ipcRenderer.invoke('update:apply'),
  getUpdateState: () => ipcRenderer.invoke('update:status'),
  openUpdatePage: () => ipcRenderer.invoke('update:open-page'),
  onUpdateState: (cb) => {
    const h = (_e, s) => cb(s);
    ipcRenderer.on('update:state', h);
    return () => ipcRenderer.removeListener('update:state', h);
  },
  // 资料库窗口（物品/价格/弹药/藏身处/制作/交换/BOSS…）：tab/id 用来直接跳转
  openLibrary: (opts) => ipcRenderer.invoke('library:open', opts),
  // 资料库 →「在地图上查看」：切到主窗口、换图、把视野对准某个坐标
  gotoMap: (sel) => ipcRenderer.invoke('map:goto', sel),
  onMapFocus: (cb) => {
    const h = (_e, o) => cb(o);
    ipcRenderer.on('map:focus', h);
    return () => ipcRenderer.removeListener('map:focus', h);
  },
  // 钥匙页：用在哪里 / 怎么获得（主进程从 maps-dump 的锁 + economy + market 现算）
  keyInfo: (id, mode) => ipcRenderer.invoke('keys:info', id, mode),
  keyMapIndex: () => ipcRenderer.invoke('keys:map-index'),
  // 藏身处设施清单（设置页「藏身处设施等级」）：[{key, name, maxLevel}]
  hideoutFacilities: () => ipcRenderer.invoke('hideout:facilities'),
  onLibraryGoto: (cb) => {
    const h = (_e, o) => cb(o);
    ipcRenderer.on('library:goto', h);
    return () => ipcRenderer.removeListener('library:goto', h);
  },
  // 查价浮窗按真实内容高度自适应（渲染层量完回报，主进程 setSize 并重新夹位置）
  ocrResize: (h) => ipcRenderer.send('ocr:resize', h),
  // 模糊匹配列出的候选：玩家点哪件，主进程就按哪件重发完整查价卡。
  ocrPick: (id) => ipcRenderer.send('ocr:pick', String(id || '')),
  // 跳蚤价格后台刷新完成（每 10 分钟一轮）：资料库原地重读 economy/market，
  // 不整页 reload —— 用户正在看的页签、搜索词、分页都保留。
  onPricesUpdated: (cb) => {
    const h = (_e, o) => cb(o);
    ipcRenderer.on('prices:updated', h);
    return () => ipcRenderer.removeListener('prices:updated', h);
  },
  // 资料库顶栏的「刷新」：手动抓一次最新价格（不等后台那一轮）
  refreshData: () => ipcRenderer.invoke('data:refresh'),
  // 截图添加任务：开一轮收集 → 玩家在游戏里按 Print Screen → 图片自动出现在弹窗里
  // → 点「确定」由主进程 OCR 每张图的左半侧并匹配任务名
  questShotStart: (mode) => ipcRenderer.invoke('quest-shot:start', mode),
  questShotStop: () => ipcRenderer.invoke('quest-shot:stop'),
  questShotState: () => ipcRenderer.invoke('quest-shot:state'),
  questShotRemove: (name) => ipcRenderer.invoke('quest-shot:remove', name),
  questShotOcr: () => ipcRenderer.invoke('quest-shot:ocr'),
  // 日志识别任务：按钮点击时立刻重扫；自动监听结果走 state.questLogProgress
  questLogSync: () => ipcRenderer.invoke('quest:log-sync'),
  // 转生切点：{mode, at}（at=null 撤销）。只让软件不再读那段时间的通知，不动游戏日志文件。
  questLogCutoff: (msg) => ipcRenderer.invoke('quest:log-cutoff', msg),
  // 清空全部任务状态（勾选 + 完成 + 失败 + 日志事件源），用户 2026-11-28
  clearAllQuests: () => ipcRenderer.invoke('quest:clear-all'),
  onQuestShotFile: (cb) => {
    const h = (_e, f) => cb(f);
    ipcRenderer.on('quest-shot:file', h);
    return () => ipcRenderer.removeListener('quest-shot:file', h);
  },
  onQuestShotProgress: (cb) => {
    const h = (_e, p) => cb(p);
    ipcRenderer.on('quest-shot:progress', h);
    return () => ipcRenderer.removeListener('quest-shot:progress', h);
  },
  // 房间联机（v2.0，默认关）
  roomTest: (cfg) => ipcRenderer.invoke('room:test', cfg),
  roomGenerate: () => ipcRenderer.invoke('room:generate'),
  roomBuildInvite: (data) => ipcRenderer.invoke('room:build-invite', data || {}),
  roomParseInvite: (text) => ipcRenderer.invoke('room:parse-invite', String(text || '')),
  roomParseEndpoint: (input, defaultPort) => ipcRenderer.invoke('room:parse-endpoint', String(input || ''), Number(defaultPort) || undefined),
  roomStatus: () => ipcRenderer.invoke('room:status'),
  roomReconnect: () => ipcRenderer.invoke('room:reconnect'),
  roomLeave: () => ipcRenderer.invoke('room:leave'),
  roomAnno: (msg) => ipcRenderer.invoke('room:anno', msg),
  // 本机房间服务端（设置页「启动服务端」）：打包后没有 node/npm，由主进程内嵌跑
  serverStatus: () => ipcRenderer.invoke('server:status'),
  serverStart: (opts) => ipcRenderer.invoke('server:start', opts),
  serverStop: () => ipcRenderer.invoke('server:stop'),
  copyText: (text) => ipcRenderer.invoke('clipboard:write', String(text == null ? '' : text)),
  readText: () => ipcRenderer.invoke('clipboard:read-text'),
});
