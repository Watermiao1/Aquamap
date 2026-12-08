'use strict';

/**
 * 画面滤镜（Gamma Panel）配置与校验（纯函数，不依赖 Electron，便于单测）。
 *
 * 数值口径与 Gamma Panel 保持一致：
 *   - gamma:      0.40 ~ 3.00（1.00 为线性默认，>1 提亮暗部）
 *   - brightness: -50 ~ +50（0 为默认）
 *   - contrast:   -50 ~ +50（0 为默认 1.0x）
 */

function defaultGammaPresets() {
  const mk = (id, name, gamma, brightness, contrast) => ({
    id,
    name,
    hotkey: '',
    syncRgb: true,
    gamma,
    brightness,
    contrast,
    r: { gamma, brightness, contrast },
    g: { gamma, brightness, contrast },
    b: { gamma, brightness, contrast },
  });
  return [
    mk(0, '默认还原', 1.0, 0, 0),
    mk(1, '室内提亮', 1.55, 6, 8),
    mk(2, '暗图/立交桥', 2.05, 10, 14),
    mk(3, '夜视增强', 2.5, 15, 18),
  ];
}

function clampGammaChannel(ch, fallback) {
  const f = fallback || { gamma: 1.0, brightness: 0, contrast: 0 };
  const c = (ch && typeof ch === 'object') ? ch : {};
  const g = Number(c.gamma);
  const b = Number(c.brightness);
  const k = Number(c.contrast);
  return {
    gamma: Number.isFinite(g) ? Math.round(Math.max(0.4, Math.min(3.0, g)) * 100) / 100 : f.gamma,
    brightness: Number.isFinite(b) ? Math.round(Math.max(-50, Math.min(50, b))) : f.brightness,
    contrast: Number.isFinite(k) ? Math.round(Math.max(-50, Math.min(50, k))) : f.contrast,
  };
}

/** 判断一组配置是否为完全中性（等价于未开启滤镜） */
function isNeutralGamma(cfg) {
  if (!cfg) return true;
  if (cfg.syncRgb !== false) {
    return Math.abs(Number(cfg.gamma) - 1.0) < 0.005
      && Math.round(Number(cfg.brightness) || 0) === 0
      && Math.round(Number(cfg.contrast) || 0) === 0;
  }
  return ['r', 'g', 'b'].every((k) => {
    const ch = cfg[k];
    return ch
      && Math.abs(Number(ch.gamma) - 1.0) < 0.005
      && Math.round(Number(ch.brightness) || 0) === 0
      && Math.round(Number(ch.contrast) || 0) === 0;
  });
}

function normalizeGammaConfig(raw) {
  const defPresets = defaultGammaPresets();
  const r = (raw && typeof raw === 'object') ? raw : {};
  const base = clampGammaChannel(r, { gamma: 1.55, brightness: 6, contrast: 8 });
  const presets = Array.isArray(r.presets) && r.presets.length
    ? r.presets.map((p, idx) => {
        const fb = defPresets[idx] || defPresets[0];
        const ch = clampGammaChannel(p, fb);
        return {
          id: idx,
          name: (p && typeof p.name === 'string' && p.name.trim()) ? p.name.trim().slice(0, 20) : fb.name,
          hotkey: (p && typeof p.hotkey === 'string') ? p.hotkey.trim() : '',
          syncRgb: p && p.syncRgb !== false,
          ...ch,
          r: clampGammaChannel(p && p.r, ch),
          g: clampGammaChannel(p && p.g, ch),
          b: clampGammaChannel(p && p.b, ch),
        };
      })
    : defPresets;
  const activePreset = Number.isInteger(r.activePreset) && r.activePreset >= 0 && r.activePreset < presets.length
    ? r.activePreset
    : 1;
  return {
    enabled: r.enabled === true,
    monitor: (typeof r.monitor === 'string' && r.monitor.trim()) ? r.monitor.trim() : 'primary',
    syncRgb: r.syncRgb !== false,
    activePreset,
    ...base,
    r: clampGammaChannel(r.r, base),
    g: clampGammaChannel(r.g, base),
    b: clampGammaChannel(r.b, base),
    toggleHotkey: typeof r.toggleHotkey === 'string' ? r.toggleHotkey.trim() : 'F8',
    cycleHotkey: typeof r.cycleHotkey === 'string' ? r.cycleHotkey.trim() : 'Alt+F8',
    presets,
  };
}

/** 计算与 gamma_helper.cs 一致的 256 级 16-bit LUT（供测试验证曲线单调性与边界） */
function buildGammaLut(gamma, brightness, contrast) {
  const g = Math.max(0.35, Math.min(3.5, Number(gamma) || 1.0));
  const b = Math.max(-50, Math.min(50, Number(brightness) || 0)) / 100;
  const cNorm = Math.max(-50, Math.min(50, Number(contrast) || 0)) / 50;
  const cFactor = cNorm >= 0 ? (1 + cNorm) : (1 + cNorm * 0.75);
  const invG = 1 / g;
  const lut = new Uint16Array(256);
  for (let i = 0; i < 256; i += 1) {
    const x = i / 255;
    let v = Math.pow(x, invG);
    v = (v - 0.5) * cFactor + 0.5 + b;
    if (v < 0) v = 0;
    else if (v > 1) v = 1;
    lut[i] = Math.round(v * 65535);
  }
  return lut;
}

module.exports = {
  defaultGammaPresets,
  clampGammaChannel,
  isNeutralGamma,
  normalizeGammaConfig,
  buildGammaLut,
};
