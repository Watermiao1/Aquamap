'use strict';

/**
 * 画面滤镜（Gamma Panel）纯逻辑与接线测试。
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const {
  defaultGammaPresets,
  clampGammaChannel,
  isNeutralGamma,
  normalizeGammaConfig,
  buildGammaLut,
} = require('../src/gamma-config');

test('clampGammaChannel：越界值与非法值安全钳制', () => {
  assert.deepStrictEqual(clampGammaChannel({ gamma: 10, brightness: 200, contrast: -200 }), {
    gamma: 3.0,
    brightness: 50,
    contrast: -50,
  });
  assert.deepStrictEqual(clampGammaChannel({ gamma: 0.01, brightness: 'abc', contrast: null }), {
    gamma: 0.4,
    brightness: 0,
    contrast: 0,
  });
});

test('isNeutralGamma：联动与独立 RGB 通道中性判定', () => {
  assert.strictEqual(isNeutralGamma({ syncRgb: true, gamma: 1.0, brightness: 0, contrast: 0 }), true);
  assert.strictEqual(isNeutralGamma({ syncRgb: true, gamma: 1.5, brightness: 0, contrast: 0 }), false);
  assert.strictEqual(isNeutralGamma({
    syncRgb: false,
    r: { gamma: 1.0, brightness: 0, contrast: 0 },
    g: { gamma: 1.0, brightness: 0, contrast: 0 },
    b: { gamma: 1.0, brightness: 0, contrast: 0 },
  }), true);
  assert.strictEqual(isNeutralGamma({
    syncRgb: false,
    r: { gamma: 1.2, brightness: 0, contrast: 0 },
    g: { gamma: 1.0, brightness: 0, contrast: 0 },
    b: { gamma: 1.0, brightness: 0, contrast: 0 },
  }), false);
});

test('normalizeGammaConfig：缺省回退默认值、默认关闭不改用户桌面', () => {
  const cfg = normalizeGammaConfig(null);
  assert.strictEqual(cfg.enabled, false);
  assert.strictEqual(cfg.monitor, 'primary');
  assert.strictEqual(cfg.toggleHotkey, 'F8');
  assert.strictEqual(cfg.cycleHotkey, 'Alt+F8');
  assert.strictEqual(cfg.presets.length, defaultGammaPresets().length);

  // 允许用户显式清空快捷键
  const cleared = normalizeGammaConfig({ toggleHotkey: '', cycleHotkey: '', activePreset: 99 });
  assert.strictEqual(cleared.toggleHotkey, '');
  assert.strictEqual(cleared.cycleHotkey, '');
  assert.strictEqual(cleared.activePreset, 1);
});

test('buildGammaLut：标准线性与暗部提亮曲线性质', () => {
  const linear = buildGammaLut(1.0, 0, 0);
  assert.strictEqual(linear.length, 256);
  assert.strictEqual(linear[0], 0);
  assert.strictEqual(linear[255], 65535);
  assert.ok(Math.abs(linear[128] - 32896) <= 10, `线性中点应接近 32896，实际 ${linear[128]}`);

  // Gamma > 1 时暗部 (i=32) 明显提亮且整体单调非降
  const bright = buildGammaLut(2.0, 5, 5);
  assert.ok(bright[32] > linear[32], 'Gamma=2.0 应显著提亮暗部');
  for (let i = 1; i < 256; i += 1) {
    assert.ok(bright[i] >= bright[i - 1], `LUT 在 ${i} 处应保持单调非降`);
  }
});

test('Gamma 滤镜接线守卫：IPC、preload、设置卡片与退出自动还原都在', () => {
  const main = fs.readFileSync(path.join(ROOT, 'main.js'), 'utf-8');
  const preload = fs.readFileSync(path.join(ROOT, 'preload.js'), 'utf-8');
  const html = fs.readFileSync(path.join(ROOT, 'renderer/map.html'), 'utf-8');

  assert.match(main, /ipcMain\.handle\('gamma:get'/);
  assert.match(main, /ipcMain\.handle\('gamma:apply'/);
  assert.match(main, /ipcMain\.handle\('gamma:reset'/);
  assert.match(main, /ipcMain\.handle\('gamma:hotkeys'/);
  assert.match(main, /initGammaOnBoot\(\);/, '启动时未注册滤镜快捷键');
  const quit = main.slice(main.indexOf("app.on('before-quit'"));
  assert.match(quit, /stopGammaHelperOnQuit\(\);/, 'before-quit 未还原屏幕 Gamma 并停止辅助进程');
  assert.match(preload, /gammaApply:/);
  assert.match(preload, /gammaSetHotkeys:/);
  assert.match(html, /id="set-gamma-card"/);
  assert.match(html, /id="set-gamma-toggle-hk"/);
});
