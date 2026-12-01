'use strict';

/**
 * 快捷键（Electron accelerator）的归一化与校验 —— 纯函数，便于单测。
 *
 * 为什么需要这一层：
 *  - 这个值来自设置页的「按下按键捕获」，也可能被人手改 settings.json
 *    （写成 `ctrl+alt+q`、`Ctrl-Alt-Q`、空串、甚至两个主键 `Ctrl+A+B`）。
 *  - 直接丢给 globalShortcut.register 的后果是：非法字符串抛异常，注册失败的
 *    表现又只是"按了没反应" —— 从界面上完全看不出来。
 *
 * 所以：能认的写法统一成 Electron 的标准写法（Control+Alt+Q），认不出的返回 ''，
 * 由调用方回退默认键并把结果回报给界面。
 *
 * 能绑什么键**不做限制**（裸字母也行）：抢了打字键是用户的自由，这里只负责给建议
 * （acceleratorAdvice），不负责拦。
 */

/**
 * 默认快捷键：OCR 查价。
 * 用 F3（用户 2026-11-05 要求）：单手可及、游戏里没占它，比原来的 Control+Alt+Q 顺手 ——
 * 查价是战斗中反复按的操作，三个键的组合在紧张时容易按丢。
 * 只改默认值，不动用户已经存下来的配置（设置页改过的照旧生效）。
 */
const OCR_HOTKEY_DEFAULT = 'F3';

/**
 * 默认快捷键：自动截图开关（定时刷新定位的启停）。
 * 用 F4 是因为游戏里默认没占它，而且单键不打断手；不带修饰键也是 F 键的常态，
 * acceleratorAdvice() 对 F1~F24 不会唠叨（它只提醒字母/数字这类打字键）。
 */
const AUTO_SHOT_HOTKEY_DEFAULT = 'F4';

/**
 * 默认快捷键：自动健身宏（双击触发）。
 * F9 游戏里默认没占，离 WASD 远一点，不容易误触；双击才算触发，单次按不会动。
 */
const FITNESS_MACRO_HOTKEY_DEFAULT = 'F9';

/**
 * 默认快捷键：开/关小地图雷达。
 * F6 和 OCR F3 / 自动截图 F4 / 健身宏 F9 错开，单键不打断手。
 */
const MINI_HOTKEY_DEFAULT = 'F6';

/** 修饰键别名 -> Electron 写法（顺序即输出顺序，保证同一个组合只有一种字符串形态） */
const MODIFIERS = {
  ctrl: 'Control',
  control: 'Control',
  cmdorctrl: 'CommandOrControl',
  commandorcontrol: 'CommandOrControl',
  alt: 'Alt',
  option: 'Alt',
  shift: 'Shift',
  super: 'Super',
  meta: 'Super',
  win: 'Super',
  command: 'Command',
  cmd: 'Command',
};

/** 具名主键别名 -> Electron 写法 */
const NAMED_KEYS = {
  space: 'Space',
  tab: 'Tab',
  enter: 'Return',
  return: 'Return',
  esc: 'Escape',
  escape: 'Escape',
  backspace: 'Backspace',
  delete: 'Delete',
  del: 'Delete',
  insert: 'Insert',
  ins: 'Insert',
  home: 'Home',
  end: 'End',
  pageup: 'PageUp',
  pagedown: 'PageDown',
  up: 'Up',
  down: 'Down',
  left: 'Left',
  right: 'Right',
  printscreen: 'PrintScreen',
  capslock: 'Capslock',
  numlock: 'Numlock',
  scrolllock: 'Scrolllock',
};

const FKEY_RE = /^F([1-9]|1\d|2[0-4])$/;

/**
 * 归一化加速键写法；不合法返回 ''。
 *
 * 这里**不限制**能绑什么键（裸字母、裸数字都行）—— 绑什么是用户自己的事，
 * 抢了打字键也只是他自己的选择。是否值得提醒由 acceleratorAdvice() 负责：
 * 建议归建议，不许拦着。
 *
 * @param {string} input 例如 'ctrl+alt+q' / 'Alt + D' / 'F8' / 'q'
 * @returns {string} 例如 'Control+Alt+Q'；认不出来返回 ''
 */
function normalizeAccelerator(input) {
  const raw = String(input == null ? '' : input).trim();
  if (!raw) return '';
  const parts = raw.split('+').map((s) => s.trim()).filter(Boolean);
  if (!parts.length) return '';

  const mods = [];
  let key = '';
  for (const part of parts) {
    const low = part.toLowerCase();
    if (MODIFIERS[low]) {
      const mod = MODIFIERS[low];
      if (!mods.includes(mod)) mods.push(mod);
      continue;
    }
    if (key) return ''; // 出现了两个主键：不合法（多半是手改配置写错了）
    if (NAMED_KEYS[low]) key = NAMED_KEYS[low];
    else if (/^[a-z]$/i.test(part)) key = part.toUpperCase();
    else if (FKEY_RE.test(part.toUpperCase())) key = part.toUpperCase();
    else if (/^num([0-9])$/i.test(part)) key = 'num' + part.slice(3);
    else if (/^[0-9]$/.test(part)) key = part;
    else if (part.length === 1) key = part; // 单字符标点（, . / ; 之类）
    else return '';
  }
  if (!key) return '';
  return [...mods, key].join('+');
}

/** 不需要修饰键也不会误伤的键（功能键 / 截图键） */
const STANDALONE_SAFE = new Set(['PrintScreen']);

/** 方向键：不带修饰键绑上去会被应用全局抢走，游戏里/别的程序都用不了 */
const ARROW_KEYS = new Set(['Up', 'Down', 'Left', 'Right']);

/**
 * 给已归一化的加速键一条**建议**（不是错误）：没有修饰键的字母/数字/空格/回车
 * 会在打字时被全局抢走 —— 提醒一句，但绝不拦着用户绑。
 * @returns {string} 空串 = 没什么好说的
 */
function acceleratorAdvice(accel) {
  const parts = String(accel == null ? '' : accel).split('+').filter(Boolean);
  if (parts.length < 2) {
    const key = parts[0] || '';
    if (!key || FKEY_RE.test(key) || STANDALONE_SAFE.has(key)) return '';
    if (ARROW_KEYS.has(key)) {
      return '方向键不带修饰键时会被本应用全局抢走：游戏里和别的程序都用不了这几个键，建议加 Ctrl / Alt / Shift';
    }
    // 单个字母/数字不再警告（用户 2026-11-25）：这类键改走 uiohook 只观察不拦截，
    // 而且只在游戏锁鼠标时触发，解锁状态下照常打字，不会再"连带触发"。
    if (/^[A-Z0-9]$/.test(key)) return '';
    return '这个键不带修饰键：打字或操作时会连带触发这个功能，建议加 Ctrl / Alt / Shift';
  }
  return '';
}

module.exports = { normalizeAccelerator, acceleratorAdvice, OCR_HOTKEY_DEFAULT, AUTO_SHOT_HOTKEY_DEFAULT, FITNESS_MACRO_HOTKEY_DEFAULT, MINI_HOTKEY_DEFAULT };
