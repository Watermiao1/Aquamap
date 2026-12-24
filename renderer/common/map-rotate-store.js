/**
 * 每张地图**手动旋转角**的存储（localStorage 封装）。
 *
 * 为什么单独一个文件而不是塞进 map-scale-store：
 * 那个存的是缩放倍率，钳制范围、默认值、合理性检查全都不一样（倍率有"整图适配"这个
 * 参照系，角度没有）。混在一起以后改一个必然伤另一个。
 *
 * 要守住的行为：
 *   - 没记录 / 记录坏了 / 不是数字 -> 返回 null，调用方按 0° 处理；
 *   - 写入一律归一化到 [0, 360)，负数（-90°）等价于 270°，不会存出奇怪的值；
 *   - storage 抛异常（隐私模式、配额满）不能让界面崩，只是记不住。
 *
 * 键名带 .v1：以后如果要改存储形状（比如改成 {deg, mode}），换 v2 就行，
 * 老数据留在那儿不影响，不用写迁移。
 */

export const ROTATE_STORE_KEY = 'mapAngles.v1';

/** 归一化到 [0, 360)，保留一位小数；不是有限数就返回 null */
export function clampDeg(v) {
  // 先挡掉"看起来像数字、其实不是"的值：Number(null) === 0、Number('') === 0、
  // Number(false) === 0 —— 不挡的话，坏记录会被当成"这张图转到了 0°"，
  // 分不清"没记录"和"记录就是 0"（单测抓到的，2026-12-14）。
  if (v === null || v === undefined || v === '' || typeof v === 'boolean') return null;
  const n = Number(v);
  if (!Number.isFinite(n)) return null;
  const m = ((n % 360) + 360) % 360;
  // 359.9999 归一化后可能是 360 的浮点邻居，别存出 360
  const r = Math.round(m * 10) / 10;
  return r >= 360 ? 0 : r;
}

export function createRotateStore(storage, key = ROTATE_STORE_KEY) {
  const read = () => {
    try {
      const raw = storage && storage.getItem(key);
      const obj = raw ? JSON.parse(raw) : null;
      return obj && typeof obj === 'object' && !Array.isArray(obj) ? obj : {};
    } catch { return {}; }
  };
  const write = (obj) => {
    try { storage.setItem(key, JSON.stringify(obj)); } catch { /* 记不住就算了 */ }
  };

  return {
    /** @returns {number|null} 没有记录（或记录坏了）返回 null，调用方按 0° 处理 */
    get(id) {
      if (!id) return null;
      const v = clampDeg(read()[id]);
      return v == null ? null : v;
    },
    set(id, deg) {
      const v = clampDeg(deg);
      if (!id || v == null) return null;
      const all = read();
      // 值没变就不写：拖滑块时 input 事件很密，避免无谓的 JSON 序列化
      if (clampDeg(all[id]) === v) return v;
      all[id] = v;
      write(all);
      return v;
    },
    /** 回到 0°（双击归零 / 清记录用） */
    reset(id) {
      if (!id) return null;
      const all = read();
      if (!(id in all)) return 0;
      delete all[id];
      write(all);
      return 0;
    },
    all() { return read(); },
    clear() { write({}); },
  };
}
