'use strict';

/**
 * 悬停气泡（SVG <title>）不该出现在小地图上，也不该来自底图。
 *
 * 用户反馈两件事：
 *  1)「鼠标放在小地图上会弹出描述」—— 例子是「灯塔更新版底图」。
 *     那是底图 Lighthouse.svg 根上的 `<title id="lighthouse-update-title">`，
 *     整张图 398 个 <title>（Reserve 47 个、Customs 5 个），浏览器全当 tooltip：
 *     鼠标在地图上随便一划就弹一串制图校核备注。必须导入时删干净。
 *  2) 我们自己给标记挂的 <title>（楼层、任务名、队友距离…）在雷达上同样是干扰，
 *     雷达只是块透明小窗，要细节点开主窗口。
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const MV = fs.readFileSync(path.join(ROOT, 'renderer/common/map-view.js'), 'utf-8');

test('导入底图时把所有 <title> 删掉（否则鼠标一划就弹制图备注）', () => {
  const at = MV.indexOf('#buildBase(svgText) {');
  assert.ok(at > 0, '找不到 #buildBase');
  const body = MV.slice(at, at + 2200);
  assert.match(body, /clone\.querySelectorAll\('title'\)/, '没有清理底图里的 <title>');
  assert.match(body, /t\.remove\(\)/, '找到了 <title> 却没删');
  // 必须在 appendChild(clone) 之前删：挂进 DOM 之后再删会闪一下气泡
  const stripAt = body.indexOf("querySelectorAll('title')");
  const appendAt = body.indexOf('this.worldG.appendChild(clone)');
  assert.ok(stripAt > 0 && appendAt > stripAt, '<title> 的清理必须排在插入 DOM 之前');
});

test('雷达上的标记不挂悬停提示', () => {
  const at = MV.indexOf('#tip(parent, text) {');
  assert.ok(at > 0, '没有 #tip 这个统一入口');
  const body = MV.slice(at, at + 320);
  assert.match(body, /if \(this\.mini\) return;/, '#tip 没在小地图上短路');
  assert.match(body, /titleNode\(text\)/, '#tip 主窗口应该照常挂提示');
});

test('所有悬停提示都走 #tip，不许有裸的 appendChild(titleNode(...))', () => {
  // 唯一的例外是 #tip 自己的实现
  const raw = [...MV.matchAll(/appendChild\(titleNode\(/g)];
  assert.strictEqual(raw.length, 1, `还有 ${raw.length} 处直接挂 titleNode，小地图上会漏出气泡`);
  const at = MV.indexOf('#tip(parent, text) {');
  const impl = MV.slice(at, at + 320);
  assert.ok(impl.includes('appendChild(titleNode('), '那一处应该就在 #tip 里');
});
