'use strict';

/**
 * 定时自动截图（**模拟游戏截图键**）。
 *
 * 为什么是"模拟按键"而不是"应用自己截屏"：
 * 定位只能来自"游戏写出的带坐标截图"（文件名里有 x,y,z + 四元数，见 src/parsers.js）。
 * 应用自己截屏拿不到坐标，所以想让定位定时刷新，唯一办法是**替玩家按游戏截图键**。
 *
 * 安全边界（很重要）：
 *   - 只用 OS 级合成按键（user32 的 keybd_event），**不注入游戏进程、不读写游戏内存**；
 *   - 只有"游戏窗口在最前面"时才按（PowerShell 里用 GetForegroundWindow 判定进程名），
 *     免得把按键打到浏览器/聊天窗口上；
 *   - 默认关；间隔 ≤10 秒时「连续 30 秒没拿到新定位」才冷却 60 秒再试，更长间隔按 3 次算
 *     （键位不对 / 不在局内），不会永久停摆。
 *
 * 这个模块是纯 Node 的（只用 child_process），不 require electron —— 单测可以直接跑，
 * 也可以注入假的 press / 定时器 / spawn，CI 上永远不会真的往外发按键。
 */

const fs = require('fs');
const path = require('path');

const DEFAULT_KEY = 'PrintScreen';
const DEFAULT_INTERVAL_SEC = 30;
const MIN_INTERVAL_SEC = 1;   // 用户 2026-11-16："把自动截图秒数限制调到最快1秒"
const MAX_INTERVAL_SEC = 600;
const PRESS_TIMEOUT_MS = 3000;   // 助手 3 秒不回就当这次失败（不会卡住后续）
/**
 * 判定「自动截图没生效」的门槛（用户 2026-12-09）。
 *
 * 原来只看次数：连按 3 次没拿到就冷却 60 秒。间隔调成 1~2 秒时，加载画面里 3~6 秒就凑够
 * 3 次，功能刚开就躺 60 秒。用户的原话：
 *   「判定自动截图停止的条件，不再是 3 次都没拿到，而是若自动截图的时间间隔在 10 秒内，
 *     持续 30 秒没拿到才会停止」。
 *
 * 所以：**间隔 ≤ 10 秒 → 按时间算，连续 30 秒没拿到才停**；间隔更长时 3×间隔本来就 ≥ 30 秒，
 * 仍按 3 次算（行为不变，不用为长间隔多等一整个窗口）。
 * 时间窗里另留一个「至少按过 3 次」的兜底：玩家切出去几分钟再回来，第一次没拿到不该立刻判死 ——
 * 那不是"持续按了 30 秒都没用"，只是中间没在按。
 */
const NO_EFFECT_LIMIT = 3;
const NO_EFFECT_FAST_INTERVAL_SEC = 10;   // 间隔在这以内（含）改用时间窗判定
const NO_EFFECT_WINDOW_MS = 30 * 1000;    // 时间窗：连续这么久没拿到才停
/**
 * 「连续没效果」不是永久暂停，只是**冷却**（2026-11-17 用户："3 次没拿到新坐标就自己停了，
 * 你觉得搞笑不"）。
 *
 * 原来一到 3 次就 `paused = true` 再也不动，只有改设置或拿到新定位才恢复 —— 于是
 * 「进图加载画面里按了 3 次」（那时当然没有新坐标）就能把整个功能废掉一整局，
 * 玩家进图后以为功能开着、其实它早躺平了。现在冷却 60 秒后自己再试：
 * 键位真错的话每 60 秒只按 1 次（日志也不刷屏），键位没错的话进图后自然就恢复了。
 */
const NO_EFFECT_COOLDOWN_MS = 60 * 1000;

/** 游戏进程名（不区分大小写）：只有它在前台才发按键 */
const GAME_PROCESS = 'EscapeFromTarkov';

/**
 * 键名 -> 虚拟键码。键名沿用浏览器 DOM 的 `e.code` 写法
 * （PrintScreen / F12 / KeyP / Digit1 / Numpad0 …），设置页里"按下按键"直接拿 `e.code` 填。
 * scan 只在个别键上有意义（PrintScreen 必须给 0x37 才是系统级截图键），
 * ext = 是否带 KEYEVENTF_EXTENDEDKEY（小键盘/方向键/Insert 那一批）。
 */
const KEY_TO_VK = {};
// F1..F12 的 scan code 必须给对：keybd_event 传 scan=0 时普通窗口能收到，
// 但游戏走 Raw Input/DirectInput，F2 这类键会当成没按（用户报的"按了 6 次但游戏没截图"）。
const FKEY_SCAN = [0x3b, 0x3c, 0x3d, 0x3e, 0x3f, 0x40, 0x41, 0x42, 0x43, 0x44, 0x57, 0x58];
for (let i = 1; i <= 12; i++) KEY_TO_VK[`F${i}`] = { vk: 0x6f + i, scan: FKEY_SCAN[i - 1], ext: 0 };

// **字母/数字的 scan code 也必须给对**（用户 2026-12-07：「健身宏 F 键按下有问题」）。
// 助手发键用的是 `keybd_event(0, scan, KEYEVENTF_SCANCODE)` —— **vk 恒为 0，只认 scan**。
// 这张表原来给字母/数字填的全是 `scan: 0`，等于每次都发"扫描码 0"这个不存在的键：
// 助手老老实实回 `ok`，游戏里一点反应都没有，日志上看不出任何异常。
// 和 F2 那次（2026-11-29「按了 99 次全无效」）是同一个病根，只是当时只修了 F 键。
const LETTER_SCAN = {
  Q: 0x10, W: 0x11, E: 0x12, R: 0x13, T: 0x14, Y: 0x15, U: 0x16, I: 0x17, O: 0x18, P: 0x19,
  A: 0x1e, S: 0x1f, D: 0x20, F: 0x21, G: 0x22, H: 0x23, J: 0x24, K: 0x25, L: 0x26,
  Z: 0x2c, X: 0x2d, C: 0x2e, V: 0x2f, B: 0x30, N: 0x31, M: 0x32,
};
const DIGIT_SCAN = { 0: 0x0b, 1: 0x02, 2: 0x03, 3: 0x04, 4: 0x05, 5: 0x06, 6: 0x07, 7: 0x08, 8: 0x09, 9: 0x0a };
const NUMPAD_SCAN = [0x52, 0x4f, 0x50, 0x51, 0x4b, 0x4c, 0x4d, 0x47, 0x48, 0x49];
for (let i = 0; i < 26; i++) {
  const ch = String.fromCharCode(65 + i);
  KEY_TO_VK[`Key${ch}`] = { vk: 0x41 + i, scan: LETTER_SCAN[ch], ext: 0 };                   // KeyA..KeyZ
}
for (let i = 0; i <= 9; i++) {
  KEY_TO_VK[`Digit${i}`] = { vk: 0x30 + i, scan: DIGIT_SCAN[i], ext: 0 };                     // Digit0..9
  KEY_TO_VK[`Numpad${i}`] = { vk: 0x60 + i, scan: NUMPAD_SCAN[i], ext: 0 };                   // Numpad0..9
}
Object.assign(KEY_TO_VK, {
  PrintScreen: { vk: 0x2c, scan: 0x37, ext: 1 },
  Insert: { vk: 0x2d, scan: 0x52, ext: 1 },
  Delete: { vk: 0x2e, scan: 0x53, ext: 1 },
  Home: { vk: 0x24, scan: 0x47, ext: 1 },
  End: { vk: 0x23, scan: 0x4f, ext: 1 },
  PageUp: { vk: 0x21, scan: 0x49, ext: 1 },
  PageDown: { vk: 0x22, scan: 0x51, ext: 1 },
  Space: { vk: 0x20, scan: 0x39, ext: 0 },
  Enter: { vk: 0x0d, scan: 0x1c, ext: 1 },
  Escape: { vk: 0x1b, scan: 0x01, ext: 0 },
  Tab: { vk: 0x09, scan: 0x0f, ext: 0 },
  Backquote: { vk: 0xc0, scan: 0x29, ext: 0 },
  Minus: { vk: 0xbd, scan: 0x0c, ext: 0 },
  Equal: { vk: 0xbb, scan: 0x0d, ext: 0 },
  BracketLeft: { vk: 0xdb, scan: 0x1a, ext: 0 },
  BracketRight: { vk: 0xdd, scan: 0x1b, ext: 0 },
  Semicolon: { vk: 0xba, scan: 0x27, ext: 0 },
  Quote: { vk: 0xde, scan: 0x28, ext: 0 },
  Comma: { vk: 0xbc, scan: 0x33, ext: 0 },
  Period: { vk: 0xbe, scan: 0x34, ext: 0 },
  Slash: { vk: 0xbf, scan: 0x35, ext: 0 },
  Backslash: { vk: 0xdc, scan: 0x2b, ext: 0 },
  NumpadAdd: { vk: 0x6b, scan: 0x4e, ext: 0 },
  NumpadSubtract: { vk: 0x6d, scan: 0x4a, ext: 0 },
  NumpadMultiply: { vk: 0x6a, scan: 0x37, ext: 0 },
  NumpadDivide: { vk: 0x6f, scan: 0x35, ext: 1 },
  NumpadDecimal: { vk: 0x6e, scan: 0x53, ext: 0 },
  CapsLock: { vk: 0x14, scan: 0x3a, ext: 0 },
});

/**
 * 鼠标侧键：DOM 的 `e.button` 是 3/4（后退 / 前进），Windows 侧对应 XBUTTON1 / XBUTTON2。
 * 游戏里把截图键绑到鼠标侧键很常见（键盘上腾不出手），所以自动截图必须支持。
 */
const MOUSE_BUTTONS = {
  Mouse4: { xbutton: 1 }, // 侧键「后退」
  Mouse5: { xbutton: 2 }, // 侧键「前进」
};

/**
 * 修饰键（组合键用）。游戏里把截图绑成 Ctrl+Shift+P 这种很常见（PrintScreen 被系统抢走时），
 * 所以截图键不能只支持单个键。
 *
 * 顺序固定 Control -> Alt -> Shift -> Super：同一个人按 Ctrl+Shift+P 和 Shift+Ctrl+P
 * 存下来必须是同一个字符串，否则"改了键但配置里看着像没改"。
 */
const MODIFIER_KEYS = {
  Control: { vk: 0x11, scan: 0x1d, ext: 0 },
  Alt: { vk: 0x12, scan: 0x38, ext: 0 },
  Shift: { vk: 0x10, scan: 0x2a, ext: 0 },
  Super: { vk: 0x5b, scan: 0x5b, ext: 1 }, // 左 Win 键
};
const MODIFIER_ORDER = ['Control', 'Alt', 'Shift', 'Super'];

/**
 * 修饰键 VK → Raw Input 扫描码（用户 2026-12-20：大地图反复开关后 Shift 卡死）。
 *
 * 游戏走 Raw Input，只认扫描码（见上面 KEY_TO_VK 的注释）。补发"修饰键抬起"也必须
 * 用 `keybd_event(0, scan, KEYEVENTF_SCANCODE|KEYEVENTF_KEYUP [| EXTENDEDKEY])`：
 * 之前三处补发发的都是 `keybd_event(vk, 0, KEYEVENTF_KEYUP)`（vk-only、scan=0），
 * 跟 Windows 普通窗口发出的 up 同形，但塔科夫直接忽略 —— 补了等于没补，
 * 所以"开图前释放 / 按名单强制补 / 回前台补发"全都不起作用。
 *
 * 左/右分开写：VK 不同（A0/A1…），扫描码也不同（左 Ctrl 与右 Ctrl 同码但右 Ctrl 带 E0）。
 */
const MODIFIER_VK_SCAN = [
  { vk: 0xa0, scan: 0x2a, ext: 0 }, // LShift
  { vk: 0xa1, scan: 0x36, ext: 0 }, // RShift
  { vk: 0xa2, scan: 0x1d, ext: 0 }, // LCtrl
  { vk: 0xa3, scan: 0x1d, ext: 1 }, // RCtrl
  { vk: 0xa4, scan: 0x38, ext: 0 }, // LAlt
  { vk: 0xa5, scan: 0x38, ext: 1 }, // RAlt
  { vk: 0x5b, scan: 0x5b, ext: 1 }, // LWin
  { vk: 0x5c, scan: 0x5c, ext: 1 }, // RWin
];
/** 给 PowerShell 用的 "VK:扫描码:是否扩展" 列表，如 "A0:2A:0","A1:36:0",… */
const MODIFIER_VK_SCAN_PS = MODIFIER_VK_SCAN
  .map((m) => `"${m.vk.toString(16).toUpperCase()}:${m.scan.toString(16).toUpperCase()}:${m.ext}"`)
  .join(',');

/** 修饰键的各种手写别名（手输、老配置、别的工具导出的写法都可能不一样） */
const MODIFIER_ALIASES = {
  ctrl: 'Control', control: 'Control', ctl: 'Control',
  alt: 'Alt', option: 'Alt', opt: 'Alt',
  shift: 'Shift',
  super: 'Super', win: 'Super', windows: 'Super', meta: 'Super', cmd: 'Super', lwin: 'Super',
};

/** 老版本/手写常见的别名（用户直接手打时更友好） */
const KEY_ALIASES = {
  prtsc: 'PrintScreen',
  prtscr: 'PrintScreen',
  print: 'PrintScreen',
  printscreen: 'PrintScreen',
  snapshot: 'PrintScreen',
  esc: 'Escape',
  return: 'Enter',
  spacebar: 'Space',
  pageup: 'PageUp',
  pagedown: 'PageDown',
  capslock: 'CapsLock',
  // 鼠标侧键：手打、配置文件、别的工具都可能有各自的写法
  mb4: 'Mouse4',
  mb5: 'Mouse5',
  mouseback: 'Mouse4',
  mouseforward: 'Mouse5',
  xbutton1: 'Mouse4',
  xbutton2: 'Mouse5',
  side1: 'Mouse4',
  side2: 'Mouse5',
  '鼠标4': 'Mouse4',
  '鼠标5': 'Mouse5',
  '鼠标侧键后退': 'Mouse4',
  '鼠标侧键前进': 'Mouse5',
};

/**
 * 归一化键名：去空格/连字符/下划线 + 忽略大小写，认不出来返回 null。
 * 兼容 `Print Screen` / `printscreen` / `p` / `F12` / `num1`。
 */
function normalizeKeyName(raw) {
  const s = String(raw == null ? '' : raw).trim().replace(/[\s_-]+/g, '');
  if (!s) return null;
  const lower = s.toLowerCase();
  for (const name of Object.keys(KEY_TO_VK)) {
    if (name.toLowerCase() === lower) return name;
  }
  for (const name of Object.keys(MOUSE_BUTTONS)) {
    if (name.toLowerCase() === lower) return name;
  }
  if (KEY_ALIASES[lower]) return KEY_ALIASES[lower];
  if (/^[a-z]$/.test(lower)) return KEY_TO_VK[`Key${lower.toUpperCase()}`] ? `Key${lower.toUpperCase()}` : null;
  if (/^\d$/.test(s)) return KEY_TO_VK[`Digit${s}`] ? `Digit${s}` : null;
  const num = lower.match(/^numpad?(\d)$/) || lower.match(/^num(\d)$/);
  if (num) return KEY_TO_VK[`Numpad${num[1]}`] ? `Numpad${num[1]}` : null;
  return null;
}

/**
 * 归一化**组合键**：`Ctrl+Shift+P` / `control + keyp` / `PrintScreen` 都认。
 *
 * 返回规范写法 `Control+Shift+KeyP`（修饰键按固定顺序在前，主键在后）；
 * 认不出来（含"两个主键"、"只有修饰键"、"修饰键 + 鼠标侧键"）一律返回 null，
 * 由调用方回默认键 —— 绝不猜一个"差不多"的键出来乱按。
 */
function normalizeKeyCombo(raw) {
  const s = String(raw == null ? '' : raw).trim();
  if (!s) return null;
  const parts = s.split('+').map((p) => p.trim()).filter(Boolean);
  if (!parts.length) return null;
  const mods = new Set();
  let main = null;
  for (const p of parts) {
    const lower = p.toLowerCase().replace(/[\s_-]+/g, '');
    const mod = MODIFIER_ALIASES[lower];
    if (mod) { mods.add(mod); continue; }
    const key = normalizeKeyName(p);
    if (!key) return null;
    if (main != null) return null; // 两个主键不是组合键，是手滑
    main = key;
  }
  if (main == null) return null; // 只按了修饰键
  // 鼠标侧键不做组合：Windows 的 XBUTTON 与 Ctrl/Alt 一起发到游戏里行为不可预期
  if (MOUSE_BUTTONS[main] && mods.size) return null;
  return [...MODIFIER_ORDER.filter((m) => mods.has(m)), main].join('+');
}

/** 组合键 -> 单个键名数组（单键返回长度 1；认不出来返回空数组） */
function comboKeys(combo) {
  const norm = normalizeKeyCombo(combo);
  return norm ? norm.split('+') : [];
}

/** 单个键名 -> 发给 PowerShell 助手的一行（`vk,scan,ext` / `mouse,<xbutton>`） */
function singleKeyCommand(key) {
  const mouse = MOUSE_BUTTONS[key];
  if (mouse) return `mouse,${mouse.xbutton}`;
  const k = KEY_TO_VK[key] || MODIFIER_KEYS[key];
  if (!k) return null;
  return `${k.vk},${k.scan},${k.ext}`;
}

/**
 * 键名 -> 发给 PowerShell 助手的一行命令。
 *   单键：`<vk>,<scan>,<ext>` 或 `mouse,<xbutton>`
 *   组合键：`combo,<vk>,<scan>,<ext>;<vk>,<scan>,<ext>`（按顺序按下、反序松开）
 * 认不出来的键名返回 null（调用方当失败处理，不会瞎按）。
 */
function keyToCommand(key) {
  const parts = comboKeys(key);
  if (!parts.length) return null;
  const cmds = parts.map(singleKeyCommand);
  if (cmds.some((c) => !c)) return null;
  if (cmds.length === 1) return cmds[0];
  return `combo,${cmds.join(';')}`;
}

/** 单个键名的显示名：KeyP -> "P"、PrintScreen -> "Print Screen"、Mouse4 -> "鼠标侧键(后退)" */
function singleKeyDisplayName(name) {
  if (name === 'PrintScreen') return 'Print Screen';
  if (name === 'Mouse4') return '鼠标侧键(后退)';
  if (name === 'Mouse5') return '鼠标侧键(前进)';
  if (name === 'Control') return 'Ctrl';
  if (name === 'Super') return 'Win';
  let m = name.match(/^Key([A-Z])$/);
  if (m) return m[1];
  m = name.match(/^Digit([0-9])$/);
  if (m) return m[1];
  m = name.match(/^Numpad([0-9])$/);
  if (m) return `小键盘${m[1]}`;
  return name;
}

/** 界面显示用：PrintScreen -> "Print Screen"，Mouse4 -> "鼠标侧键(后退)"，Control+KeyP -> "Ctrl+P" */
function keyDisplayName(key) {
  const parts = comboKeys(key);
  if (!parts.length) return String(key == null ? '' : key);
  return parts.map(singleKeyDisplayName).join('+');
}

/** 间隔夹到 **1**~600 秒（默认 30）。下限 2026-11-16 按用户要求从 5 放到 1 */function clampIntervalSec(v) {
  const n = Number(v);
  if (!Number.isFinite(n)) return DEFAULT_INTERVAL_SEC;
  return Math.max(MIN_INTERVAL_SEC, Math.min(MAX_INTERVAL_SEC, Math.round(n)));
}

/** 干跑：只记状态、不真的发按键（自动化验收用，避免往用户机器上打按键） */
function dryRunRequested(argv = process.argv, env = process.env) {
  return !!(env && String(env.TAKOV_AUTOSHOT_DRY) === '1') || (Array.isArray(argv) && argv.includes('--autoshot-dry'));
}

/**
 * 定时器 + 决策。所有外部依赖都可注入，单测里 tick() 手动调、定时器是假的。
 *
 * 跳过原因（stats().lastSkip）：disabled / paused / busy / not-in-raid / no-dir / interval
 * 按下结果（stats().lastResult）：ok | dry | skip:not-foreground | skip:hold | err
 */
const SKIP_CN = { disabled: '功能没开', paused: '冷却中', busy: '上一次还没按完', 'not-in-raid': '不在局内', 'no-dir': '截图目录不可用', 'hold-blocking': '正按着交互键', interval: '还没到间隔' };
const RESULT_CN = { ok: '已按下', dry: '演练模式未真按', 'skip:not-foreground': '游戏不在前台', 'skip:hold': '正按着交互键', err: '按键失败' };
const INRAID_WHY_CN = { 'no-log-session': '没读到游戏日志会话', 'no-map': '还没认出地图', 'no-countdown': '还没开始倒计时', 'no-raid-seen': '日志里还没出现进局', 'too-early': '刚进局，稍等', 'not-entered': '还没真正进场' };

class AutoShotRunner {
  /**
   * @param {object} opts
   * @param {(o:{key:string}) => Promise<string>} [opts.press] 真正去按（返回上面那几种结果）
   * @param {Function} [opts.log]
   * @param {Function} [opts.now]
   * @param {Function} [opts.setInterval] 注入假的（单测不建真定时器）
   * @param {Function} [opts.clearInterval]
   * @param {boolean} [opts.dryRun]
   */
  constructor(opts = {}) {
    this.press = opts.press || (() => Promise.resolve('err'));
    this.log = opts.log || (() => {});
    this.now = opts.now || (() => Date.now());
    this.setInterval = opts.setInterval || setInterval;
    this.clearInterval = opts.clearInterval || clearInterval;
    this.dryRun = !!opts.dryRun;
    this.cfg = { enabled: false, intervalSec: DEFAULT_INTERVAL_SEC, key: DEFAULT_KEY };
    // inRaidWhy 是给日志看的原因字符串（no-log-session / no-raid-seen / not-entered…）：
    // 只说 "not-in-raid" 排查不动 —— 用户 2026-12-02 那份日志就是这样，
    // 真实原因是"日志目录选错一层，一个会话都没读到"。
    this.ctx = { inRaid: false, dirOk: true, holdBlocking: false, inRaidWhy: '' };
    this.timer = null;
    this.busy = false;
    this.paused = false;
    this.pauseReason = null;
    this.resumeAt = 0;      // 「连续没效果」冷却到期的时间点（0 = 没在冷却）
    this.lastAt = 0;
    this.lastResult = null;
    this.lastSkip = 'disabled';
    this.presses = 0;
    this.noEffect = 0;
    this.noEffectSince = 0;  // 这一串"没效果"是从什么时候开始的（时间窗判定用）
    this.keyLogged = null;   // 键码只记一次：每行都打 vk,scan,ext 会让人误以为是坐标
    // 状态回调：状态有变化时把 stats() 推给主进程（主进程再节流广播给窗口）。
    // 忘了接这根线的话，界面上的"上次按下/为什么没按/是否暂停"会一直停在旧值 —— 踩过。
    this.onStatus = opts.onStatus || null;
  }

  /** 配置来了：校验键名与间隔，开关跟着起停定时器 */
  applyConfig(autoShot) {
    const c = autoShot && typeof autoShot === 'object' ? autoShot : {};
    const enabled = !!c.enabled;
    // 单键和组合键（Ctrl+Shift+P）走同一个入口：认不出来一律回默认键
    const key = normalizeKeyCombo(c.key) || DEFAULT_KEY;
    const intervalSec = clampIntervalSec(c.intervalSec);
    const changed = key !== this.cfg.key || intervalSec !== this.cfg.intervalSec || enabled !== this.cfg.enabled;
    this.cfg = { enabled, key, intervalSec };
    if (enabled && changed) {
      // 重新开启 / 改键 / 改间隔 = 给一次重试机会（上次可能因为"连续没效果"暂停了）
      this.paused = false;
      this.pauseReason = null;
      this.resumeAt = 0;
      this.noEffect = 0;
      this.noEffectSince = 0;
      this.keyLogged = null;   // 换了键/重开，重新打一次键码
      this.lastAt = 0; // 改了设置就立刻试一次，不用再等一个完整间隔
      this.lastSkip = enabled ? 'interval' : 'disabled';
    }
    if (enabled) this.start();
    else this.stop();
    this.pushStatus();
    return this.cfg;
  }

  /** 局内 / 截图目录是否可用 / 是否按住阻断键（主进程每次状态变化时喂进来） */
  setContext(patch = {}) {
    let changed = false;
    for (const k of ['inRaid', 'dirOk', 'holdBlocking']) {
      if (!Object.prototype.hasOwnProperty.call(patch, k)) continue;
      const v = !!patch[k];
      if (this.ctx[k] !== v) {
        this.ctx[k] = v;
        changed = true;
      }
    }
    // 原因字符串只用来写日志，不影响按键逻辑，所以不算"状态变化"
    if (typeof patch.inRaidWhy === 'string') this.ctx.inRaidWhy = patch.inRaidWhy;
    if (changed) this.pushStatus();
    return this.ctx;
  }

  start() {
    if (this.timer) return;
    this.timer = this.setInterval(() => this.tick(), 1000);
    if (this.timer && typeof this.timer === 'object' && this.timer.unref) this.timer.unref();
  }

  stop() {
    if (this.timer) {
      this.clearInterval(this.timer);
      this.timer = null;
    }
    this.busy = false;
  }

  /**
   * 立即按一次截图键：不等间隔、不受"连续无效果"冷却影响。
   * 用于「打开大地图前刷新当前位置」（用户 2026-12-06，仅限局内由调用方判定）。
   * 仍然遵守 busy（别和定时那一下撞车）和游戏前台检查（在 press 助手里）。
   */
  pressOnce(reason = 'manual') {
    if (this.busy) return Promise.resolve('busy');
    this.busy = true;
    this.presses += 1;
    this.log(`立即截图（${reason}）：按 ${keyDisplayName(this.cfg.key)}`);
    const run = this.dryRun
      ? Promise.resolve('dry')
      : Promise.resolve().then(() => this.press({ key: this.cfg.key }));
    return run
      .then((r) => this.#after(typeof r === 'string' && r ? r : 'ok'))
      .catch((e) => this.#after(`err:${(e && e.message) || e}`));
  }

  /** 每秒跑一次：到了间隔就按一下（不阻塞，press 是 Promise） */
  tick() {
    const now = this.now();
    const { enabled, intervalSec, key } = this.cfg;
    if (!enabled) return this.#skip('disabled', now);
    if (this.paused) {
      // 「连续没效果」只是冷却：到点了自己解除，再给一次机会（见 NO_EFFECT_COOLDOWN_MS）
      if (this.pauseReason === 'no-effect' && this.resumeAt && now >= this.resumeAt) {
        this.paused = false;
        this.pauseReason = null;
        this.resumeAt = 0;
        this.noEffect = 0;
        this.noEffectSince = 0;
        this.lastAt = 0;   // 立刻试一次，别又等一个完整间隔
        this.log('冷却结束，再试一次');
        this.pushStatus();
      } else {
        return this.#skip(this.pauseReason || 'paused', now);
      }
    }
    if (this.busy) return this.#skip('busy', now);
    if (!this.ctx.inRaid) return this.#skip('not-in-raid', now);
    if (!this.ctx.dirOk) return this.#skip('no-dir', now);
    // 按住阻断键（默认 F，游戏里是"交互/搜索"键）时不自动截图，避免打断捡物、搜包等操作
    if (this.ctx.holdBlocking) return this.#skip('hold-blocking', now);
    // lastAt = 0 表示"还没按过"（刚开启/刚改设置）-> 立刻按一次，不用等一个完整间隔
    if (this.lastAt && now - this.lastAt < intervalSec * 1000) return this.#skip('interval', now);

    this.lastAt = now;
    this.busy = true;
    this.presses += 1;
    const run = this.dryRun
      ? Promise.resolve('dry')
      : Promise.resolve().then(() => this.press({ key }));
    return run
      .then((r) => this.#after(typeof r === 'string' && r ? r : 'ok'))
      .catch((e) => this.#after(`err:${(e && e.message) || e}`));
  }

  /** 拿到一次新定位：说明按键真的生效了，清掉"连续没效果"的计数（必要时解除暂停） */
  notePosition() {
    const wasPaused = this.paused && this.pauseReason === 'no-effect';
    if (wasPaused) {
      this.paused = false;
      this.pauseReason = null;
      this.resumeAt = 0;
      this.log('又拿到定位了，已恢复自动按键');
    }
    if (this.noEffect) this.noEffect = 0;
    this.noEffectSince = 0;
    if (wasPaused) this.pushStatus();
  }

  /**
   * 截到图了（截图目录里出现了新文件）。
   *
   * **和 notePosition 的区别很重要**：按键生效 ≠ 定位解析成功。
   * 以前只有"解析出坐标"才清计数，于是定位/OCR 一失败就被当成"按键无效"，
   * 连按 3 次进 60 秒冷却 —— 用户看到的是"自动截图又失效了"，其实是另一码事，
   * 按多少次都不会好。现在：只要截到图就算按键有效，解析失败单独暴露。
   *
   * @param {string} [fileName] 只用于日志，方便对上是哪张图
   */
  noteScreenshot(fileName) {
    const wasPaused = this.paused && this.pauseReason === 'no-effect';
    if (wasPaused) {
      this.paused = false;
      this.pauseReason = null;
      this.resumeAt = 0;
    }
    const hadCount = this.noEffect > 0;
    if (hadCount) this.noEffect = 0;
    this.noEffectSince = 0;
    if (hadCount || wasPaused) {
      this.log(`截到图了（${fileName || '新文件'}），按键有效${wasPaused ? '，已恢复自动按键' : '，计数清零'}`);
      this.pushStatus();
    }
  }

  /**
   * 新一局开始 / 回到局内时重置"没效果"计数并解除冷却。
   *
   * 主进程在 GameSpawned（真正进场倒计时）时调一次：上一局在菜单/加载画面里
   * 攒下的 noEffect 不该带进新局，否则玩家刚落地它就正好触发冷却。
   */
  resetStreak(reason) {
    const wasPaused = this.paused && this.pauseReason === 'no-effect';
    if (this.noEffect || wasPaused) {
      this.noEffect = 0;
      this.noEffectSince = 0;
      if (wasPaused) {
        this.paused = false;
        this.pauseReason = null;
        this.resumeAt = 0;
      }
      this.log(`${reason || '新一局'}，重新开始计数${wasPaused ? '（已解除冷却）' : ''}`);
      this.pushStatus();
    }
  }

  /**
   * 立刻补一张（用户 2026-11-26：GameSpawned 后 5 秒截一次，记下落地位置）。
   *
   * 为什么是 5 秒：GameSpawned 那一刻还在加载画面/黑屏，截出来是废图；
   * 倒计时约 10 秒，5 秒时画面已经正常、人还没动，位置最干净。
   * 设 lastAt = 0 = "还没按过"，下一秒 tick 就会按，不用等一个完整间隔。
   */
  forceShoot(reason) {
    this.lastAt = 0;
    this.log(`${reason || '进图'}，5 秒后补一张`);
  }

  stats() {
    const { enabled, key, intervalSec } = this.cfg;
    return {
      enabled,
      key,
      intervalSec,
      presses: this.presses,
      lastAt: this.lastAt || null,
      lastResult: this.lastResult,
      lastSkip: this.lastSkip,
      paused: this.paused,
      pauseReason: this.pauseReason,
      running: !!this.timer,
      busy: this.busy,
      noEffect: this.noEffect,
      // 这一串「没效果」已经持续多久 + 当前门槛（间隔 ≤10 秒时是 30 秒，否则 0 = 按次数）
      noEffectForMs: this.noEffect && this.noEffectSince ? Math.max(0, this.now() - this.noEffectSince) : 0,
      noEffectWindowMs: this.#noEffectWindowMs(),
      // 冷却还剩多久（毫秒）：设置页拿它显示「N 秒后重试」，比一个干巴巴的"暂停"有用
      resumeInMs: this.paused && this.pauseReason === 'no-effect' && this.resumeAt
        ? Math.max(0, this.resumeAt - this.now()) : 0,
      inRaid: this.ctx.inRaid,
      dirOk: this.ctx.dirOk,
      nextInMs: enabled && this.lastAt ? Math.max(0, this.lastAt + intervalSec * 1000 - this.now()) : 0,
      dryRun: this.dryRun,
    };
  }

  pushStatus() {
    if (!this.onStatus) return;
    try {
      this.onStatus(this.stats());
    } catch (e) {
      this.log(`状态回调出错：${(e && e.message) || e}`);
    }
  }

  #skip(reason, now) {
    if (this.lastSkip !== reason) {
      this.lastSkip = reason;
      // 跳过原因要留痕（用户 2026-11-27：有人自动截图完全不按键，日志里什么都没有，
      // 只能猜是 not-in-raid 还是 no-dir）。只在原因**变化**时写，不会刷屏。
      // inRaidWhy 把"为什么不算局内"也带上（2026-12-02）：不然 no-log-session
      // 和 no-raid-seen 在日志里长得一模一样，都得靠猜。
      const why = this.ctx.inRaidWhy ? `（${INRAID_WHY_CN[this.ctx.inRaidWhy] || this.ctx.inRaidWhy}）` : '';
      this.log(`跳过本次自动截图：${SKIP_CN[reason] || reason}${why}`);
      this.pushStatus();
    }
    return reason;
  }

  /**
   * 判定门槛（毫秒）：间隔 ≤10 秒时看「连续这么久没拿到」，否则返回 0 = 仍按次数。
   * 见 NO_EFFECT_FAST_INTERVAL_SEC 上面那段说明。
   */
  #noEffectWindowMs() {
    return this.cfg.intervalSec <= NO_EFFECT_FAST_INTERVAL_SEC ? NO_EFFECT_WINDOW_MS : 0;
  }

  #after(result) {
    this.busy = false;
    this.lastResult = result;
    if (result === 'ok' || result === 'dry') {
      const now = this.now();
      if (!this.noEffect) this.noEffectSince = now;   // 这一串从第一次没效果开始算
      this.noEffect += 1;
      const windowMs = this.#noEffectWindowMs();
      const streakMs = this.noEffectSince ? Math.max(0, now - this.noEffectSince) : 0;
      // 时间窗还要一个「至少按过 3 次」的兜底：切出去几分钟再回来，第一次没拿到不该立刻判死 ——
      // 那不是"持续按了 30 秒都没用"，只是中间压根没在按。
      const reached = windowMs
        ? (this.noEffect >= NO_EFFECT_LIMIT && streakMs >= windowMs)
        : this.noEffect >= NO_EFFECT_LIMIT;
      // 每次按下都记一行：排查"功能开了但没反应"时，看 app.log 就知道到底按没按。
      // **键码只在这一轮第一次打出来**：每行都带 `113,60,0` 会被当成"坐标全是同一个数"
      // （用户 2026-12-09：「日志里面所有的自动截图怎么都显示的同一个坐标？」——
      //  那串是 vk,scan,ext，不是位置；真正的坐标见主进程的 `[pos]` 行）。
      const showCode = this.keyLogged !== this.cfg.key;
      if (showCode) this.keyLogged = this.cfg.key;
      const code = showCode ? `（键码 ${keyToCommand(this.cfg.key) || '无法识别'}）` : '';
      const streak = windowMs
        ? `已连续 ${Math.round(streakMs / 1000)} 秒没拿到（${this.noEffect} 次）`
        : `连续无效果 ${this.noEffect}/${NO_EFFECT_LIMIT}`;
      this.log(`按下 ${keyDisplayName(this.cfg.key)}：${RESULT_CN[result] || result}（第 ${this.presses} 次，${streak}）`);
      if (reached) {
        this.paused = true;
        this.pauseReason = 'no-effect';
        this.resumeAt = now + NO_EFFECT_COOLDOWN_MS;
        const why = windowMs
          ? `连续 ${Math.round(windowMs / 1000)} 秒（${this.noEffect} 次）都没拿到新定位`
          : `连续 ${NO_EFFECT_LIMIT} 次按下都没拿到新定位`;
        this.log(`${why}，先暂停 ${NO_EFFECT_COOLDOWN_MS / 1000} 秒再试`
          + '（加载画面里按是没用的，进图后会自动恢复）。'
          + '若游戏以管理员身份运行，本程序也必须用管理员身份启动 —— 否则按键会被系统静默丢弃（日志里照样是 ok）');
      }
    } else if (!String(result).startsWith('skip:')) {
      // skip:* 是"正常跳过"（游戏不在前台 / 正按住交互键），不是失败，别当异常刷日志
      this.log(`这次没按成：${RESULT_CN[result] || result}`);
    }
    this.pushStatus();
    return result;
  }
}

/**
 * 常驻 PowerShell 助手（Windows）：读一行命令 -> 发一次按键。
 *   `?`                -> 回 "1"/"0"：游戏窗口是不是在最前面
 *   `<vk>,<scan>,<ext>` -> 游戏在前台就 keybd_event 按下+抬起并回 "ok"，否则回 "skip"
 *
 * 惰性启动：只有真的要按时才起进程；关掉功能/退出应用要 stop() 收干净。
 */
const AUTO_SHOT_PS = [
  // 只读查询鼠标是否被游戏锁住：System.Windows.Forms.Cursor.Clip 返回当前鼠标可被
  // 限制的矩形。没锁 = 整个虚拟桌面；被游戏锁住 = 缩成游戏窗口那一小块。
  // 不调 ClipCursor（不改系统状态）、不上键盘钩子 —— 纯读，没有封号/全局卡顿风险。
  'Add-Type -AssemblyName System.Windows.Forms',
  'Add-Type -Namespace TkKey -Name Native -MemberDefinition @"',
  '[DllImport("user32.dll")] public static extern void keybd_event(byte bVk, byte bScan, uint dwFlags, System.UIntPtr dwExtraInfo);',
  '[DllImport("user32.dll")] public static extern void mouse_event(uint dwFlags, uint dx, uint dy, uint dwData, System.UIntPtr dwExtraInfo);',
  '[DllImport("user32.dll")] public static extern short GetAsyncKeyState(int vKey);',
  '[DllImport("user32.dll")] public static extern System.IntPtr GetForegroundWindow();',
  '[DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(System.IntPtr hWnd, out uint pid);',
  '"@',
  // 光标可见性（游戏锁鼠标时会隐藏光标）。**独立一个 Add-Type 并 try 包住**：
  // 万一这段定义有问题，也不影响上面那套 P/Invoke（自动截图/健身宏/前台检测全靠它）。
  //
  // **必须用 -TypeDefinition 而不是 -MemberDefinition**（用户 2026-11-29 复报"鼠标锁定检测
  // 一直有问题"）：-MemberDefinition 只能生成"只有方法"的类，里面塞 struct 会被 PowerShell
  // 当成非法成员直接报错；原来的 catch{} 把它吞了 → GetCursorInfo 永远调不到 →
  // 每次都退回 Clip 判断 → 窗口化/无边框模式下游戏一直把光标 clip 在窗口里 →
  // 永远返回"锁着"（这就是 2026-11-25「锁住后检测不到解锁」的真凶）。
  // 现在写成完整 C# 类，并暴露一个 Flags() 静态方法，PowerShell 侧不再 New-Object struct。
  'try { Add-Type -TypeDefinition @"',
  'using System;',
  'using System.Runtime.InteropServices;',
  'public static class TkCursor {',
  '  [StructLayout(LayoutKind.Sequential)]',
  '  public struct CURSORINFO { public int cbSize; public int flags; public IntPtr hCursor; public int x; public int y; }',
  '  [DllImport("user32.dll")] public static extern bool GetCursorInfo(ref CURSORINFO pci);',
  '  public static int Flags() {',
  '    var ci = new CURSORINFO();',
  '    ci.cbSize = Marshal.SizeOf(typeof(CURSORINFO));',
  '    if (!GetCursorInfo(ref ci)) return -1;',
  '    return ci.flags;',
  '  }',
  '}',
  '"@',
  '} catch {}',
  // 把游戏窗口抢回前台（用户 2026-12-07：快捷键打开的大地图，关掉后焦点要自己回游戏，
  // 否则玩家还得拿鼠标点一下游戏窗口才能继续操作角色）。
  //
  // 单独一个类 + try 包住：万一定义失败，上面的按键/前台检测不受影响。
  'try { Add-Type -TypeDefinition @"',
  'using System;',
  'using System.Runtime.InteropServices;',
  'public static class TkFocus {',
  '  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);',
  '  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);',
  '  [DllImport("user32.dll")] public static extern bool AttachThreadInput(uint idAttach, uint idAttachTo, bool fAttach);',
  '  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, IntPtr pid);',
  '  [DllImport("kernel32.dll")] public static extern uint GetCurrentThreadId();',
  '  [DllImport("user32.dll")] public static extern void SwitchToThisWindow(IntPtr hWnd, bool fAltTab);',
  '  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left, Top, Right, Bottom; }',
  '  [StructLayout(LayoutKind.Sequential)] public struct CURSORINFO { public int cbSize; public int flags; public IntPtr hCursor; public int x; public int y; }',
  '  [DllImport("user32.dll")] public static extern bool GetClipCursor(out RECT rect);',
  '  [DllImport("user32.dll")] public static extern bool ClipCursor(IntPtr rect);',
  '  [DllImport("user32.dll")] public static extern bool ClipCursor(ref RECT rect);',
  '  [DllImport("user32.dll")] public static extern int ShowCursor(bool show);',
  '  [DllImport("user32.dll")] public static extern bool GetCursorInfo(ref CURSORINFO pci);',
  '  static RECT savedClip; static bool mouseReleased = false; static int shownSteps = 0;',
  '  static System.Threading.Thread clipKeeper = null;',
  '  static bool CursorShowing() {',
  '    var ci = new CURSORINFO(); ci.cbSize = Marshal.SizeOf(typeof(CURSORINFO));',
  '    if (!GetCursorInfo(ref ci)) return true;',
  '    return (ci.flags & 1) != 0;',
  '  }',
  '  public static string ReleaseMouse() {',
  '    if (!mouseReleased) {',
  '      try { GetClipCursor(out savedClip); } catch {}',
  '      for (int i = 0; i < 8 && !CursorShowing(); i++) { ShowCursor(true); shownSteps++; }',
  '      mouseReleased = true;',
  '      try { ClipCursor(IntPtr.Zero); } catch {}',
  '      // 塔科夫（Unity）在锁定鼠标时每帧都会重新 ClipCursor，只调一次马上会被夹回去，',
  '      // 表现就是光标不动、地图拖不动。开图期间用后台线程持续解除裁剪（用户 2026-12-23）。',
  '      if (clipKeeper == null || !clipKeeper.IsAlive) {',
  '        clipKeeper = new System.Threading.Thread(KeepMouseFree);',
  '        clipKeeper.IsBackground = true;',
  '        clipKeeper.Start();',
  '      }',
  '    }',
  '    return "ok";',
  '  }',
  '  static void KeepMouseFree() {',
  '    while (mouseReleased) {',
  '      try { ClipCursor(IntPtr.Zero); } catch {}',
  '      try { System.Threading.Thread.Sleep(8); } catch { break; }',
  '    }',
  '  }',
  '  public static string RestoreMouse() {',
  '    if (!mouseReleased) return "noop";',
  '    mouseReleased = false;',
  '    try { if (clipKeeper != null) clipKeeper.Join(200); } catch {}',
  '    try { ClipCursor(ref savedClip); } catch {}',
  '    for (int i = 0; i < shownSteps; i++) { ShowCursor(false); }',
  '    shownSteps = 0;',
  '    return "ok";',
  '  }',
  '}',
  '"@',
  '} catch {}',
  `$game = ${JSON.stringify(GAME_PROCESS)}`,
  '$i = [Console]::In',
  '$o = [Console]::Out',
  'function Game-Foreground {',
  '  $fg = [TkKey.Native]::GetForegroundWindow()',
  '  $fpid = 0',
  '  [void][TkKey.Native]::GetWindowThreadProcessId($fg, [ref]$fpid)',
  '  $name = ""',
  '  try { $name = (Get-Process -Id $fpid -ErrorAction Stop).ProcessName } catch {}',
  '  return ($name -ieq $game)',
  '}',
  'function Game-Running {',
  '  # 塔科夫进程在不在（用户 2026-12-20：全局输入钩子只在游戏运行期间装，退出就卸；',
  '  # 软件先开、游戏后开时，启动就挂着的低级键鼠钩子会让游戏进图闪退）。',
  '  # 刚启动时 MainWindowHandle 可能还是 0，所以只看进程是否存在，不看窗口。',
  '  try { return [bool](Get-Process -Name $game -ErrorAction SilentlyContinue) } catch { return $false }',
  '}',
  'function Focus-Game {',
  '  # 找不到进程/没有主窗口 = 游戏没开，直接说 no（调用方不用重试）',
  '  $p = $null',
  '  try { $p = Get-Process -Name $game -ErrorAction Stop | Where-Object { $_.MainWindowHandle -ne 0 } | Select-Object -First 1 } catch {}',
  '  if (-not $p) { return "no" }',
  '  $h = [System.IntPtr]$p.MainWindowHandle',
  '  # 最小化过就先还原：全屏游戏最小化后直接 SetForegroundWindow 是不生效的',
  '  try { [void][TkFocus]::ShowWindow($h, 9) } catch {}   # SW_RESTORE',
  '  # 前台锁：Windows 只允许"当前前台进程"改前台窗口。这个 PowerShell 不是前台进程，',
  '  # 所以先 AttachThreadInput 到当前前台线程，借它的输入队列把前台权抢过来。',
  '  $fg = [TkKey.Native]::GetForegroundWindow()',
  '  $fgTid = 0',
  '  try { $fgTid = [TkFocus]::GetWindowThreadProcessId($fg, [IntPtr]::Zero) } catch {}',
  '  $myTid = [TkFocus]::GetCurrentThreadId()',
  '  $attached = $false',
  '  if ($fgTid -ne 0 -and $fgTid -ne $myTid) {',
  '    try { $attached = [TkFocus]::AttachThreadInput($myTid, $fgTid, $true) } catch {}',
  '  }',
  '  try { [void][TkFocus]::SetForegroundWindow($h) } catch {}',
  '  if ($attached) { try { [void][TkFocus]::AttachThreadInput($myTid, $fgTid, $false) } catch {} }',
  '  if (Game-Foreground) { return "ok" }',
  '  # 兜底 1：未文档化但一直可用的 SwitchToThisWindow',
  '  try { [TkFocus]::SwitchToThisWindow($h, $true) } catch {}',
  '  if (Game-Foreground) { return "ok" }',
  '  # 兜底 2：WScript.Shell.AppActivate（走 COM，对前台锁更宽容）',
  '  try { $ws = New-Object -ComObject WScript.Shell; [void]$ws.AppActivate($p.Id) } catch {}',
  '  if (Game-Foreground) { return "ok" } else { return "fail" }',
  '}',
  'function Mouse-Locked {',
  '  # 优先看"光标是否可见"：游戏锁鼠标时会把光标藏起来，解锁后重新显示。',
  '  # 这比 Clip 矩形准 —— 窗口/无边框模式下游戏一直把光标 clip 在窗口里，',
  '  # Clip 判断会永远返回"锁定"（用户 2026-11-25 报的「锁住后检测不到解锁」）。',
  '  try {',
  '    $flags = [TkCursor]::Flags()',
  '    if ($flags -ge 0) {',
  '      if (($flags -band 1) -ne 0) { return $false }   # 光标可见 = 没锁',
  '      return $true                                    # 光标被藏 = 锁着',
  '    }',
  '  } catch {}',
  '  # 拿不到就退回 Clip 判断（老办法，窗口模式下不准，但聊胜于无）',
  '  try {',
  '    $clip = [System.Windows.Forms.Cursor]::Clip',
  '    # 虚拟桌面整体矩形（含负坐标的副屏）：没锁时 Clip 就等于它。',
  '    $vs = [System.Windows.Forms.SystemInformation]::VirtualScreen',
  '    $whole = ($clip.Left -le $vs.Left -and $clip.Top -le $vs.Top -and',
  '              $clip.Right -ge $vs.Right -and $clip.Bottom -ge $vs.Bottom)',
  '    if ($whole) { return $false }',
  '    return $true',
  '  } catch { return $false }',
  '}',
  'while ($true) {',
  '  $line = $i.ReadLine()',
  '  if ($line -eq $null) { break }',
  '  try {',
  '    if ($line -eq "?") {',
  '      if (Game-Foreground) { $o.WriteLine("1") } else { $o.WriteLine("0") }',
  '    } elseif ($line -eq "mouse,locked") {',
  '      # 只读：鼠标是否被锁进某个窗口（游戏锁鼠标）。锁=1，没锁=0，问不到=0（保守）。',
  '      if (Mouse-Locked) { $o.WriteLine("1") } else { $o.WriteLine("0") }',
  '    } elseif ($line -eq "focus") {',
  '      # 把游戏抢回前台（关掉大地图后焦点归还）。ok / no（游戏没开）/ fail（抢不动）',
  '      $o.WriteLine((Focus-Game))',
  '    } elseif ($line -eq "unlockmouse") {',
  '      # 大地图打开时：不抢前台（键盘焦点留在游戏），只把游戏锁住的鼠标释放出来。',
  '      # ClipCursor(NULL) 解除游戏的鼠标裁剪，必要时 ShowCursor(TRUE) 让光标重新可见。',
  '      $o.WriteLine(([TkFocus]::ReleaseMouse()))',
  '    } elseif ($line -eq "restoremouse") {',
  '      # 大地图收起时：把 ClipCursor 矩形和光标显示计数原样还回去。ok / noop',
  '      $o.WriteLine(([TkFocus]::RestoreMouse()))',
  '    } elseif ($line -eq "mods") {',
  '      # 只读：当前物理按着哪些修饰键（Shift/Ctrl/Alt/Win）。绝不注入任何按键。',
  '      # 开大地图时先问这个：只要还有修饰键按着就先不抢焦点，等玩家松开再抢，',
  '      # 这样 Shift 的 keyup 永远落在游戏里，从根上不会丢。',
  '      $hit = @()',
  '      foreach ($vk in 0xA0,0xA1,0xA2,0xA3,0xA4,0xA5,0x5B,0x5C) {',
  '        $st = [TkKey.Native]::GetAsyncKeyState($vk)',
  '        if (($st -band 0x8000) -ne 0) { $hit += ("{0:X2}" -f $vk) }',
  '      }',
  '      if ($hit.Count -eq 0) { $o.WriteLine("none") } else { $o.WriteLine("ok:" + ($hit -join ",")) }',
  '    } elseif ($line -eq "release" -or $line.StartsWith("release,")) {',
  '      # 同步释放**当前真的按着**的修饰键（2026-12-10：开大地图抢前台之前调用）。',
  '      # 必须趁游戏还在前台发：keybd_event 只送前台窗口，抢完焦点再发就打在地图上了。',
  '      # 必须发 SCANCODE 模式的 up（scan + KEYEVENTF_SCANCODE|KEYEVENTF_KEYUP）——',
  '      # 塔科夫 Raw Input 只认扫描码；以前 vk-only（keybd_event(vk, 0, 2)）游戏直接忽略。',
  '      #',
  '      # **只发真按着的**（2026-12-11）：以前无条件给 8 个 VK 各发一次 up ——',
  '      # 用户只按着 Shift 时 Ctrl/Alt/Win 也各挨一发，是纯多余的注入；',
  '      # 而且日志只写"成功"，事后分不清到底动了哪个键、是不是我们把它弄丢的。',
  '      # 现在没按任何修饰键就一个都不发，直接回 none（开图变成零注入）。',
  '      # 两种用法：`release` 只放**当前真按着**的（开图前用，没按就零注入）；',
  '      # `release,A0,A4` 按名单**强制补 up**（关图后用）——开图抢焦点那一下，',
  '      # 玩家松开 Shift 的 up 落在地图窗口上，游戏没收到：此刻物理已松开、游戏内部还按着。',
  '      # 这时 GetAsyncKeyState 是 0，"只放按着的"一个都不发，卡住的状态永远清不掉。',
  '      $hit = @()',
  '      if ($line.StartsWith("release,")) {',
  '        $hit = @($line.Substring(8).Split(",") | Where-Object { $_ -ne "" })',
  '      } else {',
  '        foreach ($vk in 0xA0,0xA1,0xA2,0xA3,0xA4,0xA5,0x5B,0x5C) {',
  '          $st = [TkKey.Native]::GetAsyncKeyState($vk)',
  '          if (($st -band 0x8000) -ne 0) { $hit += ("{0:X2}" -f $vk) }',
  '        }',
  '      }',
  '      if ($hit.Count -eq 0) { $o.WriteLine("none") }',
  '      else {',
  '        # 修饰键 up 必须走扫描码（用户 2026-12-20）：塔科夫 Raw Input 不认 vk-only 的 keyup，',
  '        # 以前 keybd_event([byte]$vk, 0, 2) 发出去游戏直接忽略 —— 补了等于没补。',
  '        $modScan = @{ ' + MODIFIER_VK_SCAN.map((m) => `"${m.vk.toString(16).toUpperCase()}"=0x${m.scan.toString(16).toUpperCase()}`).join('; ') + ' }',
  '        $modExt = @{ ' + MODIFIER_VK_SCAN.filter((m) => m.ext).map((m) => `"${m.vk.toString(16).toUpperCase()}"=1`).join('; ') + ' }',
  '        foreach ($h in $hit) {',
  '          $key = ([string]$h).ToUpper()',
  '          if ($modScan.ContainsKey($key)) {',
  '            $flags = 10   # KEYEVENTF_SCANCODE(8) | KEYEVENTF_KEYUP(2)',
  '            if ($modExt.ContainsKey($key)) { $flags = 11 }   # 再 | KEYEVENTF_EXTENDEDKEY(1)',
  '            [TkKey.Native]::keybd_event(0, [byte]$modScan[$key], [uint32]$flags, [System.UIntPtr]::Zero)',
  '          }',
  '        }',
  '        $o.WriteLine("ok:" + ($hit -join ","))',
  '      }',
  '    } elseif ($line.StartsWith("down,")) {',
  '      # 某个键现在是不是按着：GetAsyncKeyState 的最高位就是"按下"。',
  '      # 游戏走 raw input 也照样反映物理键状态 —— 这是替代"全局键盘钩子"的关键一步，',
  '      # 钩子常驻会把整台机器的输入一起拖慢（见 main.js 的 bindInputHook）。',
  '      $vk = [int]($line.Substring(5))',
  '      $st = [TkKey.Native]::GetAsyncKeyState($vk)',
  '      if (($st -band 0x8000) -ne 0) { $o.WriteLine("1") } else { $o.WriteLine("0") }',
  '    } elseif ($line -eq "game,running") {',
  '      # 只读：塔科夫进程是否在运行（不看前台）。必须放在 -not (Game-Foreground) 分支之前，',
  '      # 否则游戏在后台/刚启动时会被回 skip。',
  '      if (Game-Running) { $o.WriteLine("1") } else { $o.WriteLine("0") }',
  '    } elseif (-not (Game-Foreground)) {',
  '      $o.WriteLine("skip")',
  '    } elseif ($line -eq "leftclick") {',
  '      # 左键单击（健身宏用）：先按下再抬起，中间停 40ms，游戏才收得到完整 click。',
  '      [TkKey.Native]::mouse_event(0x0002, 0, 0, 0, [System.UIntPtr]::Zero)',
  '      Start-Sleep -Milliseconds 40',
  '      [TkKey.Native]::mouse_event(0x0004, 0, 0, 0, [System.UIntPtr]::Zero)',
  '      $o.WriteLine("ok")',
  '    } elseif ($line.StartsWith("combo,")) {',
  '      # 组合键（Ctrl+Shift+P 这类）：先按顺序按下所有键（修饰键必须先"按住"），',
  '      # 停一下再按反序松开 —— 游戏是轮询键盘状态判断组合键的，一口气按完是收不到的。',
  '      # 循环变量别用 $i：上面那个 $i 是 [Console]::In 的读句柄，被覆盖就再也读不到下一行了。',
  '      $parts = $line.Substring(6).Split(";")',
  '      $held = @()',
  '      try {',
  '        foreach ($p in $parts) {',
  '          if ($p.StartsWith("mouse,")) {',
  '            $xb = [uint32][int]($p.Split(",")[1])',
  '            [TkKey.Native]::mouse_event(0x0080, 0, 0, $xb, [System.UIntPtr]::Zero)',
  '            $held += ,@("m", $xb, 0, 0)',
  '          } else {',
  '            $q = $p.Split(",")',
  '            $vk = [byte][int]$q[0]',
  '            $scan = [byte][int]$q[1]',
  '            # 和单键一样：必须带 KEYEVENTF_SCANCODE(0x8)，否则 scan 被忽略、游戏收不到',
  '            $flags = 8',
  '            if ([int]$q[2] -ne 0) { $flags = 9 }',
  '            [TkKey.Native]::keybd_event(0, $scan, [uint32]$flags, [System.UIntPtr]::Zero)',
  '            $held += ,@("k", $vk, $scan, $flags)',
  '          }',
  '          Start-Sleep -Milliseconds 15',
  '        }',
  '        Start-Sleep -Milliseconds 30',
  '      } finally {',
  '        # finally 里松开：中途解析出错也必须把已经按下的键放开，',
  '        # 否则 Ctrl/Alt 会卡在按下状态（整台机器都跟着抽风）。',
  '        for ($j = $held.Count - 1; $j -ge 0; $j--) {',
  '          $h = $held[$j]',
  '          if ($h[0] -eq "m") {',
  '            [TkKey.Native]::mouse_event(0x0100, 0, 0, [uint32]$h[1], [System.UIntPtr]::Zero)',
  '          } else {',
  '            [TkKey.Native]::keybd_event(0, [byte]$h[2], [uint32]($h[3] -bor 2), [System.UIntPtr]::Zero)',
  '          }',
  '        }',
  '      }',
  '      $o.WriteLine("ok")',
  '    } elseif ($line.StartsWith("mouse,")) {',
  '      # 鼠标侧键：MOUSEEVENTF_XDOWN(0x80) / XUP(0x100)，dwData 是 XBUTTON1/2',
  '      $xb = [uint32][int]($line.Split(",")[1])',
  '      [TkKey.Native]::mouse_event(0x0080, 0, 0, $xb, [System.UIntPtr]::Zero)',
  '      Start-Sleep -Milliseconds 40',
  '      [TkKey.Native]::mouse_event(0x0100, 0, 0, $xb, [System.UIntPtr]::Zero)',
  '      $o.WriteLine("ok")',
  '    } else {',
  '      $p = $line.Split(",")',
  '      $vk = [byte][int]$p[0]',
  '      $scan = [byte][int]$p[1]',
  '      # **必须带 KEYEVENTF_SCANCODE(0x8)**（用户 2026-11-29：自动截图按了 99 次全无效）。',
  '      # keybd_event 的 bScan 参数只有在 dwFlags 含 SCANCODE 时才被使用；',
  '      # 原来的 flags=0 让 scan 被整个忽略，只发了个裸 vk ——',
  '      # 塔科夫走 Raw Input 认的是扫描码，收到这种按键直接当没按。',
  '      # 现在改成 SCANCODE 模式：vk 传 0，靠 scan 发键。',
  '      $flags = 8',
  '      if ([int]$p[2] -ne 0) { $flags = 9 }   # 8 | KEYEVENTF_EXTENDEDKEY(1)',
  '      [TkKey.Native]::keybd_event(0, $scan, [uint32]$flags, [System.UIntPtr]::Zero)',
  '      Start-Sleep -Milliseconds 40',
  '      [TkKey.Native]::keybd_event(0, $scan, [uint32]($flags -bor 2), [System.UIntPtr]::Zero)',
  '      $o.WriteLine("ok")',
  '    }',
  '  } catch { $o.WriteLine("err") }',
  '  $o.Flush()',
  '}',
].join('\n');

/**
 * @param {object} opts
 * @param {Function} [opts.spawn] 注入 child_process.spawn（单测用假的）
 * @param {Function} [opts.log]
 * @param {string} [opts.command] powershell 可执行名（默认 powershell）
 * @returns {{press:(key:string)=>Promise<string>, gameForeground:()=>Promise<boolean|null>, gameRunning:()=>Promise<boolean|null>, mouseLocked:()=>Promise<boolean|null>, alive:()=>boolean, stop:()=>void}}
 */
function createKeyPressHelper(opts = {}) {
  const spawnFn = opts.spawn || require('child_process').spawn;
  const log = opts.log || (() => {});
  // 用绝对路径，别让 PATH 里的同名 shim 抢走（有人的机器上 powershell 被别的工具代理，
  // 一启动就 exit -1，日志里只会看到 4294967295）。
  const psExe = path.join(process.env.SystemRoot || 'C:\\Windows',
    'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const command = opts.command || (fs.existsSync(psExe) ? psExe : 'powershell');
  const timeoutMs = Number(opts.timeoutMs) > 0 ? Number(opts.timeoutMs) : PRESS_TIMEOUT_MS;
  let proc = null;
  let buf = '';
  let errBuf = '';
  let dead = false;
  let stopping = false;   // 我们主动 stop() 了：进程退出不再当成故障记日志
  const queue = []; // 每项：{ resolve, timer }

  const fail = (why) => {
    if (!proc && dead) return;
    dead = true;
    // 主动 stop() 引发的退出不算故障，别往日志里写「不可用」
    if (!stopping) log(`按键助手不可用（${why}）`);
    while (queue.length) {
      const item = queue.shift();
      clearTimeout(item.timer);
      item.resolve('err');
    }
    proc = null;
  };

  const onLine = (line) => {
    const item = queue.shift();
    if (!item) return;
    // 超时的那一条**不能**从队列里抠掉：助手慢半拍时，它那一行迟早会到，
    // 抠掉就等于让这一行去顶下一个请求 —— 从此每条回复都错位一格。
    // 表现就是 gameForeground() 永远返回上一次的答案（用户 2026-12-02：第二次打开
    // 软件后 F3/F4/F7 全按不出来，日志里却一切"已注册"）。占位留着，迟到的回复吃掉。
    if (item.expired) return;
    clearTimeout(item.timer);
    item.resolve(line || 'err');
  };

  const start = () => {
    if (proc || dead) return proc;
    stopping = false;   // 重新拉起：之后真死掉还是要报
    try {
      // **不要加 `-WindowStyle Hidden`**（2026-12-06：部分用户的自动截图彻底不可用）。
      //
      // 2026-11-29 为了压掉一闪而过的黑窗加过这个参数，但实测在部分机器/运行环境里
      // （无控制台窗口的宿主进程启动 PowerShell），它会让 powershell.exe **启动即退**，
      // 退出码 -1（日志里是 4294967295）：
      //   `自动截图助手不可用（exit 4294967295）`，按键一个都没发出去，
      // 前台检测助手同参数、同症状。用 WMI 抓过：子进程确实以 -1 退出，去掉参数立刻恢复正常。
      //
      // 防黑窗交给 spawn 的 `windowsHide: true`（Node 会带 CREATE_NO_WINDOW 建进程），
      // 这条在无窗口宿主里也有效，不需要再让 PowerShell 自己去隐藏窗口。
      proc = spawnFn(command, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', AUTO_SHOT_PS], {
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      });
    } catch (e) {
      dead = true;
      proc = null;
      log(`按键助手启动失败：${(e && e.message) || e}`);
      return null;
    }
    proc.stdout.setEncoding('utf8');
    proc.stdout.on('data', (chunk) => {
      buf += chunk;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).trim();
        buf = buf.slice(i + 1);
        onLine(line);
      }
    });
    if (proc.stderr) {
      proc.stderr.setEncoding('utf8');
      proc.stderr.on('data', (chunk) => {
        errBuf += chunk;
        if (errBuf.length > 4000) errBuf = errBuf.slice(-4000);
      });
    }
    proc.on('error', (e) => fail((e && e.message) || 'error'));
    proc.on('exit', (code) => {
      const tail = errBuf.replace(/\s+/g, ' ').trim().slice(-1200);
      fail(`exit ${code}${tail ? `：${tail}` : ''}`);
    });
    return proc;
  };

  /** 发一行命令，等一行回复；超时算失败（绝不卡住定时器） */
  const ask = (line, okMap) => new Promise((resolve) => {
    start();
    if (dead || !proc || !proc.stdin || !proc.stdin.writable) return resolve('err');
    const item = {
      resolve: (raw) => resolve(okMap ? (okMap[raw] !== undefined ? okMap[raw] : 'err') : raw),
      timer: null,
    };
    item.timer = setTimeout(() => {
      // **留在队列里当占位**（见 onLine 的注释）：这一行回复迟到时得有人吃掉它。
      item.expired = true;
      item.resolve('err');
      // 占位堆积说明助手已经彻底不吭声了（进程还在但卡死）：
      // 与其让后续每个请求都错位，不如判死重建（调用方 alive() 为假会自动重起）。
      if (queue.length > 16) fail('回复队列积压（助手卡住）');
    }, timeoutMs);
    // 故意不 unref：最多 3 秒，而且只在"一次按键还在飞"的时候存在。
    // unref 掉的话，进程里一旦没有别的活动，这个"等回复"会被直接掐断（调用方永远等不到结果）。
    queue.push(item);
    try {
      proc.stdin.write(`${line}\n`);
    } catch (e) {
      const i = queue.indexOf(item);
      if (i >= 0) queue.splice(i, 1);
      clearTimeout(item.timer);
      resolve('err');
    }
  });

  return {
    /** 按一次键：返回 'ok' | 'skip:not-foreground' | 'err' */
    press(key) {
      const line = keyToCommand(key);
      if (!line) return Promise.resolve('err');
      return ask(line, { ok: 'ok', skip: 'skip:not-foreground' });
    },
    /** 左键单击（健身宏用）；游戏不在前台时返回 skip:not-foreground */
    leftClick() {
      return ask('leftclick', { ok: 'ok', skip: 'skip:not-foreground' });
    },
    /**
     * 某个虚拟键现在按着吗：true / false / null（问不到）。
     * 用来判断游戏里"按住交互键"—— 替代原来那个常驻的全局键盘钩子。
     */
    keyDown(vk) {
      const n = Number(vk);
      if (!Number.isInteger(n) || n <= 0) return Promise.resolve(null);
      return ask(`down,${n}`, { 1: true, 0: false }).then((v) => (v === true || v === false ? v : null));
    },
    /** 游戏窗口在前台吗（拿不到返回 null） */
    gameForeground() {
      return ask('?', { 1: true, 0: false }).then((v) => (v === true || v === false ? v : null));
    },
    /** 塔科夫进程在运行吗（拿不到返回 null）—— 延迟装全局输入钩子用 */
    gameRunning() {
      return ask('game,running', { 1: true, 0: false }).then((v) => (v === true || v === false ? v : null));
    },
    /**
     * 鼠标是否被锁进某个窗口（游戏锁鼠标）——只读查询 Clip 矩形，不改系统状态。
     * 锁=true / 没锁=false / 问不到=null（此时调用方按保守策略处理）。
     */
    mouseLocked() {
      return ask('mouse,locked', { 1: true, 0: false }).then((v) => (v === true || v === false ? v : null));
    },
    /**
     * 把游戏窗口抢回前台（用户 2026-12-07：快捷键开的大地图，关掉后焦点要回游戏）。
     * @returns {Promise<'ok'|'no'|'fail'|'err'>} no = 游戏没开；fail = 抢不动；err = 助手出错
     */
    focusGame() {
      return ask('focus', { ok: 'ok', no: 'no', fail: 'fail' });
    },
    /**
     * 不抢前台、不动键盘焦点，直接释放被游戏裁剪/隐藏的鼠标（ClipCursor(NULL)+ShowCursor）。
     * 大地图打开时用：键盘继续留给游戏（Shift 的按下/抬起都留在游戏），鼠标能出来点地图。
     * @returns {Promise<'ok'|'err'>}
     */
    unlockMouse() {
      return ask('unlockmouse', { ok: 'ok' });
    },
    /**
     * 把鼠标裁剪矩形和光标显示计数恢复成 unlockMouse() 之前的样子。
     * @returns {Promise<'ok'|'noop'|'err'>}
     */
    restoreMouse() {
      return ask('restoremouse', { ok: 'ok', noop: 'noop' });
    },
    /**
     * 立刻释放**当前按着**的修饰键（Shift/Ctrl/Alt/Win）—— 只在"游戏还是前台"时调用才有意义。
     * 用于开大地图抢焦点之前：等这条回执后再 show()/focus()，keyup 才送得进游戏。
     * 代价是玩家正按着 Shift 跑动时开图，这一次冲刺会被松开；地图都开了，感知不到。
     *
     * **只发真按着的键**（2026-12-11）：以前无条件 8 个 VK 各发一次 up，用户只按 Shift 时
     * Ctrl/Alt/Win 也挨发。现在没按修饰键就一个都不发 —— 开图是零注入。
     * @returns {Promise<'none'|'err'|string>} 'none' = 没按任何修饰键（未注入）；
     *   其余是**被释放的 VK 列表**（如 `'A0,A4'`）；'err' = 助手出错
     */
    releaseModifiersSync(vks) {
      // 不传参数 = 只放真按着的（开图前用，没按就零注入）；
      // 传 VK 数组 = 按名单强制补 up（关图后用：物理已松开、游戏还以为按着）。
      const list = Array.isArray(vks) ? vks.map((v) => String(v)).filter((v) => /^[0-9A-Fa-f]{2}$/.test(v)) : [];
      const line = list.length ? `release,${list.join(',')}` : 'release';
      // 不能用 okMap：回复带动态的键列表（ok:A0,A4），精确匹配会把它们全判成 err
      return ask(line).then(parseReleaseReply);
    },
    /**
     * 只读：当前物理按着哪些修饰键（不注入任何按键）。
     * @returns {Promise<'none'|'err'|string>} 'none' = 都没按；'err' = 问不到；
     *   其余是「按着的 VK 列表」（如 `'A0'` 表示左 Shift）。
     */
    modifiersDown() {
      return ask('mods').then((raw) => {
        const s = String(raw || '').trim();
        if (s === 'none') return 'none';
        if (/^ok:[0-9A-Fa-f]{2}(,[0-9A-Fa-f]{2})*$/.test(s)) return s.slice(3).toUpperCase();
        return 'err';
      });
    },
    alive: () => !!proc && !dead,
    stop() {
      // 主动停止不算故障（用户 2026-12-07）：原来 kill 之后 exit 事件拿不到退出码（null），
      // fail() 会记一条「自动截图助手不可用（exit null）」，看着像出事了，其实是我们自己关的。
      stopping = true;
      // 还没等到回复的调用方要立刻拿到结果（否则定时器/退出流程会挂着一个 pending promise）
      while (queue.length) {
        const item = queue.shift();
        clearTimeout(item.timer);
        item.resolve('err');
      }
      if (proc) {
        const p = proc;
        try {
          if (p.stdin && p.stdin.writable) {
            // 兜底：排一条"按名单强制松开全部修饰键"（助手按顺序处理：先跑完当前命令，
            // 再执行这条，最后 EOF 退出）。即使组合键中途出错，Shift/Ctrl 也不会留在按下。
            // 先恢复我们动过的鼠标裁剪；助手没解锁过时它是 noop。
            try { p.stdin.write('restoremouse\n'); } catch {}
            p.stdin.write(`release,${MODIFIER_VK_SCAN.map((m) => m.vk.toString(16).toUpperCase()).join(',')}\n`);
            p.stdin.end();
          }
        } catch {}
        // **不要立刻 kill**（用户 2026-12-20）：助手可能正执行组合键（修饰键按下后要等
        // 40~60ms 才松开），此时 kill 会跳过脚本的 finally，Shift/Ctrl 就留在按下状态。
        // 关掉 stdin 后助手会跑完当前命令（finally 里松开按键）再读到 EOF 自己退出；
        // 给它 1.5 秒宽限，还赖着再强杀。
        const timer = setTimeout(() => { try { p.kill(); } catch {} }, 1500);
        if (timer && typeof timer.unref === 'function') timer.unref();
      }
      proc = null;
      dead = false;
      buf = '';
    },
  };
}

/**
 * 立刻补发一次修饰键释放（不等松开）。
 */
const MODIFIER_RELEASE_NOW_PS = [
  'Add-Type -Namespace TkMod2 -Name Native -MemberDefinition @"',
  '[DllImport("user32.dll")] public static extern void keybd_event(byte bVk, byte bScan, uint dwFlags, System.UIntPtr dwExtraInfo);',
  '"@',
  // 同上：up 走 SCANCODE 模式，否则塔科夫 Raw Input 不认。
  '$mods = ' + MODIFIER_VK_SCAN_PS,
  'foreach ($m in $mods) {',
  '  $q = $m.Split(":")',
  '  $flags = 10   # SCANCODE(8)|KEYUP(2)',
  '  if ($q[2] -eq "1") { $flags = 11 }   # + EXTENDEDKEY(1)',
  '  [TkMod2.Native]::keybd_event(0, [byte][Convert]::ToInt32($q[1], 16), [uint32]$flags, [System.UIntPtr]::Zero)',
  '}',
].join('\r\n');

function releaseModifiersNow(spawnImpl) {
  let spawn = spawnImpl;
  if (!spawn) {
    try {
      ({ spawn } = require('child_process'));
    } catch {
      return false;
    }
  }
  try {
    const child = spawn('powershell.exe', [
      '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', MODIFIER_RELEASE_NOW_PS,
    ], { windowsHide: true, detached: true, stdio: 'ignore' });
    if (child && typeof child.unref === 'function') child.unref();
    return true;
  } catch {
    return false;
  }
}


/**
 * 解析常驻助手 `release` 命令的回复（2026-12-11：助手改成只释放真按着的键）。
 *
 * 回复有四种，别用 `ask()` 的 okMap 做精确匹配 —— 键列表是动态的（`ok:A0,A4`），
 * 精确匹配会把它判成 err，表现为"日志说失败、其实已经释放了"。
 *   `none`      → 一个修饰键都没按着，**一个 up 都没发**（开图零注入）
 *   `ok:A0,A4`  → 释放了这些 VK（十六进制）
 *   `ok`        → 旧版助手的回复（不带键列表），仍然算成功
 *   其它 / 非字符串 → `err`
 *
 * @param {string} raw 助手回复的那一行
 * @returns {'none'|'err'|string} 释放的 VK 列表（逗号分隔，可能为空串）/ 'none' / 'err'
 */
function parseReleaseReply(raw) {
  if (typeof raw !== 'string') return 'err';
  if (raw === 'none') return 'none';
  if (raw === 'ok') return 'ok';
  if (raw.startsWith('ok:')) return raw.slice(3);
  return 'err';
}


module.exports = {
  AutoShotRunner,
  createKeyPressHelper,
  releaseModifiersNow,
  parseReleaseReply,
  MODIFIER_RELEASE_NOW_PS,
  normalizeKeyName,
  normalizeKeyCombo,
  comboKeys,
  keyToCommand,
  keyDisplayName,
  singleKeyDisplayName,
  MOUSE_BUTTONS,
  MODIFIER_KEYS,
  MODIFIER_ORDER,
  MODIFIER_VK_SCAN,
  MODIFIER_VK_SCAN_PS,
  MODIFIER_ALIASES,
  clampIntervalSec,
  dryRunRequested,
  KEY_TO_VK,
  AUTO_SHOT_PS,
  GAME_PROCESS,
  DEFAULT_KEY,
  DEFAULT_INTERVAL_SEC,
  MIN_INTERVAL_SEC,
  MAX_INTERVAL_SEC,
  NO_EFFECT_LIMIT,
  PRESS_TIMEOUT_MS,
};
