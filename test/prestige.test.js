'use strict';

/**
 * 转生检测（用户 2026-11-22）：
 * 转生后最先接的就是那六个新手任务，所以同一个任务在同一个模式里被接取两次以上 = 转生过。
 * 检测到以后，把该模式"最近一批新手任务"之前的所有通知都作废。
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf-8');
const { detectPrestige, STARTER_QUESTS } = require('../src/prestige');

const DAY = 24 * 3600 * 1000;
const T0 = 1795000000;   // 秒（和游戏通知里的 dt 同一个口径）

const ev = (id, sec, status = 'started') => ({ questId: id, dt: sec, status });

test('六个新手任务的 id 和任务库对得上', () => {
  const dump = JSON.parse(read('data/quests-dump.json'));
  const ov = JSON.parse(read('data/quests-overlay.json'));
  const all = new Map([...dump.tasks, ...(ov.tasks || [])].map((t) => [t.id, t.name]));
  const want = ['新手上路', '水瓶座行动', '供给计划', '燃油危机', 'Make ULTRA Great Again', '探路者'];
  assert.strictEqual(STARTER_QUESTS.length, 6);
  for (const n of want) {
    const id = STARTER_QUESTS.find((x) => all.get(x) === n);
    assert.ok(id, `任务库里找不到「${n}」对应的 id`);
  }
});

test('只接过一次 -> 不算转生（新号也是这个特征）', () => {
  const d = detectPrestige(STARTER_QUESTS.map((id, i) => ev(id, T0 + i * 60)));
  assert.strictEqual(d.batches, 1);
  assert.strictEqual(d.prestige, false);
  assert.strictEqual(d.at, null);
});

test('两次（隔了几天）-> 转生，切点取最近一批的第一条', () => {
  const evs = [
    ...STARTER_QUESTS.map((id, i) => ev(id, T0 + i * 60)),                    // 上一世
    ...STARTER_QUESTS.slice(0, 3).map((id, i) => ev(id, T0 + DAY / 1000 + i * 60)), // 转生后
  ];
  const d = detectPrestige(evs);
  assert.strictEqual(d.batches, 2);
  assert.strictEqual(d.prestige, true);
  // 秒 -> 毫秒
  assert.strictEqual(d.at, (T0 + DAY / 1000) * 1000);
});

test('同一批里挤 6 个任务（间隔几分钟）只算一批', () => {
  const evs = STARTER_QUESTS.map((id, i) => ev(id, T0 + i * 300));   // 每个隔 5 分钟
  assert.strictEqual(detectPrestige(evs).batches, 1);
});

test('秒和毫秒混着传都能认', () => {
  const a = detectPrestige([ev(STARTER_QUESTS[0], T0), ev(STARTER_QUESTS[0], (T0 + 86400) * 1000)]);
  assert.strictEqual(a.prestige, true);
  assert.strictEqual(a.at, (T0 + 86400) * 1000);
});

test('没有时间戳 / 不是接取 -> 不参与；**非新手任务也算**（用户 2026-11-22 放宽）', () => {
  assert.strictEqual(detectPrestige([ev(STARTER_QUESTS[0], 0), ev(STARTER_QUESTS[0], 0)]).prestige, false);
  assert.strictEqual(detectPrestige([ev(STARTER_QUESTS[0], T0, 'completed'), ev(STARTER_QUESTS[0], T0 + DAY / 1000, 'completed')]).prestige, false);
  // 任何任务接两次都进**候选**（repeated），但 2026-11-24 起要新手任务两批以上才认转生
  const other = 'deadbeefdeadbeefdeadbeef';
  const d = detectPrestige([ev(other, T0), ev(other, T0 + DAY / 1000)]);
  assert.strictEqual(d.repeated.length, 1, '普通任务接两次没进候选');
  assert.strictEqual(d.prestige, false, '没有新手任务批次时不该判转生（防误报）');
  assert.strictEqual(d.source, 'none', '没有新手任务时不该硬给切点');
  assert.strictEqual(d.at, null, '没有新手任务时 at 必须是 null（交给用户手动选）');
});

test('切点仍优先取六个新手任务最近一批的第一条', () => {
  const other = 'deadbeefdeadbeefdeadbeef';
  const evs = [
    ...STARTER_QUESTS.map((id, i) => ev(id, T0 + i * 60)),                                  // 上一世
    ev(other, T0 + 3600),                                                                    // 上一世又接了个别的
    ...STARTER_QUESTS.slice(0, 3).map((id, i) => ev(id, T0 + DAY / 1000 + i * 60)),           // 转生后
    ev(other, T0 + DAY / 1000 + 7200),                                                       // 这一世又接了一次
  ];
  const d = detectPrestige(evs);
  assert.strictEqual(d.prestige, true);
  assert.strictEqual(d.source, 'starter');
  assert.strictEqual(d.at, (T0 + DAY / 1000) * 1000, '切点该是新手任务最近一批的第一条');
  assert.ok(d.repeated.length >= 1, '要报出重复接取的任务');
  assert.ok(d.repeated.every((r) => r.count >= 2), 'repeated 里不该有只接一次的');
});

test('主进程：dt 统一成毫秒、切点按模式生效、默认不删文件', () => {
  const main = read('main.js');
  assert.match(main, /if \(Number\.isFinite\(dt\) && dt > 0 && dt < 1e12\) ev\.dt = dt \* 1000;/, '没把秒换算成毫秒');
  assert.match(main, /const cutoffs = \(settings && settings\.quests && settings\.quests\.logCutoff\) \|\| \{\};/, '没读切点');
  assert.match(main, /evs\.filter\(\(ev\) => !\(Number\(ev\.dt\) > 0 && Number\(ev\.dt\) < cut\)\)/, '没按切点过滤');
  assert.match(main, /logCutoff: \{\}/, '默认配置没有 logCutoff');
  assert.match(main, /ipcMain\.handle\('quest:log-cutoff'/, '没有保存切点的接口');
  // 两条路：默认只写切点（不动文件）；deleteFiles 才真删（实现见 src/log-cleanup.js）
  assert.match(main, /require\('\.\/src\/log-cleanup'\)/, '没引入删除模块');
  assert.match(main, /if \(valid && msg && msg\.deleteFiles\) \{[\s\S]{0,220}deleteSessionsBefore\(settings\.logsPath, at, \{ skip: current/, '没有区分"只读取"和"删除"');
  assert.match(main, /if \(logWatcher\) logWatcher\.dirCache = null;/, '删完没让会话缓存失效');
});

test('转生弹窗：五个按钮，含「手动选择转生时间」', () => {
  const html = read('renderer/map.html');
  assert.match(html, /<dialog id="prestige-dialog"/, '没有独立的转生弹窗');
  assert.match(html, /检测到你转生过/, '标题文案不对');
  const acts = html.slice(html.indexOf('class="dialog-actions prestige-actions"'), html.indexOf('</dialog>', html.indexOf('class="dialog-actions prestige-actions"')));
  for (const [v, label] of [['cancel', '取消'], ['keep', '不删除继续识别'], ['cutoff', '只读取转生后日志'], ['delete', '删除转生前日志']]) {
    assert.ok(new RegExp(`value="${v}"[^>]*>[^<]*${label}`).test(acts), `缺按钮：${label}`);
  }
  assert.match(html, /id="prestige-manual-btn"[^>]*>手动选择转生时间/, '没有「手动选择转生时间」按钮');
  assert.match(html, /id="prestige-time"[^>]*type="datetime-local"|type="datetime-local"[^>]*id="prestige-time"/, '没有时间输入框');
  assert.ok(!html.includes('id="qls-prestige"'), '旧转生块还在');
  const js = read('renderer/map.js');
  assert.match(js, /async function askPrestigeNotice\(\)/, '没有独立的转生弹窗函数');
  assert.match(js, /检测到你转生过（\$\{label\}）/, '正文没带上模式');
  assert.match(js, /被接取过 \$\{rep\.count\} 次/, '正文没说哪个任务重复了');
  assert.match(js, /if \(!pres \|\| !pres\.prestige \|\| prog\.cutoff\) return 'skip';/, '没转生也会弹');
  // 手动时间接线
  assert.match(js, /function wirePrestigeManual\(\)/, '没有手动时间的接线函数');
  assert.match(js, /^wirePrestigeManual\(\);/m, '接线函数没被调用');
  assert.match(js, /dlg\.returnValue = 'manual';/, '手动时间没把结果带出去');
});

test('开启识别时：先问转生；通用风险提示已删除，不再有第二道弹窗', () => {
  const js = read('renderer/map.js');
  const html = read('renderer/map.html');
  const block = js.slice(js.indexOf('if (turningOn) {'), js.indexOf('quest.ui.logSync = turningOn;'));
  assert.match(block, /await askPrestigeNotice\(\)/, '没先问转生');
  assert.match(block, /if \(pres === 'cancel'\) return;/, '取消没拦住');
  // 2026-11-30：处理逻辑抽到 handlePrestigeResult（启动检测也要复用）
  assert.match(js, /async function handlePrestigeResult[\s\S]{0,900}deleteFiles: pres === 'delete'/, '删除文件没传给主进程');
  // 用户 2026-11-22："是否开启日志识别任务"这个提示整个不要了
  assert.ok(!js.includes('askLogSyncNotice'), 'askLogSyncNotice 还留着');
  assert.ok(!js.includes('LOG_SYNC_NOTICE_LIMIT'), '次数上限常量还留着');
  assert.ok(!html.includes('quest-log-sync-notice'), '弹窗节点还留着');
  assert.ok(!js.includes('logSyncNotice'), '配置里还留着 logSyncNotice');
});

test('剧情进度可以一键清空本模式（老存档迁移把三个模式灌成一样的）', () => {
  const html = read('renderer/map.html');
  assert.match(html, /id="story-reset"/, '剧情弹窗没有清空入口');
  const js = read('renderer/map.js');
  assert.match(js, /story\.checked\.clear\(\);/, '没有真的清空');
  assert.match(js, /清空 \$\{label\} 模式下的剧情进度/, '确认文案没说清是哪个模式');
  // 只能清当前模式：story.checked 是 byMode[mode] 的引用，clear() 才不会动别的模式
  assert.match(js, /story\.checked = b\.checked;/, 'story.checked 没挂在当前模式上（clear 会清错）');
});

test('删除：只删整段都在切点之前的会话，跨切点 / 正在用的 / 非会话目录都不动', () => {
  const os = require('node:os');
  const { deleteSessionsBefore } = require('../src/log-cleanup');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'logs-'));
  const mk = (name, mtimeMs) => {
    const dir = path.join(root, name);
    fs.mkdirSync(dir, { recursive: true });
    const f = path.join(dir, 'application_000.log');
    fs.writeFileSync(f, 'x');
    const s = mtimeMs / 1000;
    fs.utimesSync(f, s, s);
    return dir;
  };
  const cutoff = 1_700_000_000_000;
  const oldDir = mk('log_2026.01.01_10-00-00_1.0.0.1', cutoff - 86400000);      // 整段在切点前 -> 删
  const straddle = mk('log_2026.01.02_10-00-00_1.0.0.1', cutoff + 60000);       // 跨切点 -> 留
  const current = mk('log_2026.01.03_10-00-00_1.0.0.1', cutoff - 7200000);      // 在切点前但正在监听 -> 留
  fs.mkdirSync(path.join(root, 'not-a-session'), { recursive: true });

  const r = deleteSessionsBefore(root, cutoff, { skip: current });
  assert.strictEqual(r.deleted, 1, `删了 ${r.deleted} 个：${r.names.join(',')}`);
  assert.ok(!fs.existsSync(oldDir), '该删的没删');
  assert.ok(fs.existsSync(straddle), '跨切点的会话被删了（会连带删掉这一世的通知）');
  assert.ok(fs.existsSync(current), '正在监听的会话被删了');
  assert.ok(fs.existsSync(path.join(root, 'not-a-session')), '非会话目录被删了');
});

test('删除：切点非法 / 目录不存在时不做事也不抛', () => {
  const { deleteSessionsBefore } = require('../src/log-cleanup');
  assert.strictEqual(deleteSessionsBefore('', 1).deleted, 0);
  assert.strictEqual(deleteSessionsBefore('C:/definitely-not-here-xyz', Date.now()).deleted, 0);
  assert.strictEqual(deleteSessionsBefore('C:/definitely-not-here-xyz', 0).deleted, 0);
});

test('新手任务只有一批 -> 不给自动切点（失败重接 ≠ 转生）', () => {
  const other = 'deadbeefdeadbeefdeadbeef';
  const evs = [
    ...STARTER_QUESTS.map((id, i) => ev(id, T0 + i * 60)),   // 唯一一批
    ev(other, T0 + 7200),                                     // 同一世里失败后重接
    ev(other, T0 + DAY / 1000),
  ];
  const d = detectPrestige(evs);
  assert.strictEqual(d.prestige, false, '新手任务只有一批 -> 不认转生（2026-11-24 硬前提）');
  assert.strictEqual(d.repeated.length, 1, '候选还是要留着（给用户看）');
  assert.strictEqual(d.source, 'single');
  assert.strictEqual(d.at, null, '只有一批新手任务时不许自动定切点（会把整段日志切掉）');
});

test('弹窗：没有自动切点时禁用「只读取 / 删除」，并展开手动时间', () => {
  const js = read('renderer/map.js');
  const at = js.indexOf('async function askPrestigeNotice');
  const fn = js.slice(at, js.indexOf('\n}\n', at));
  assert.match(fn, /const hasAt = Number\.isFinite\(Number\(pres\.at\)\) && Number\(pres\.at\) > 0;/, '没判断有没有自动切点');
  assert.match(fn, /cutoffBtn\.disabled = !hasAt;/, '没切点也能点「只读取」');
  assert.match(fn, /deleteBtn\.disabled = !hasAt;/, '没切点也能点「删除」');
  assert.match(fn, /manualBox\.hidden = hasAt;/, '没切点时应直接展开手动时间');
  // 以输入框的时间为准
  assert.match(fn, /const picked = timeInput && timeInput\.value \? new Date\(timeInput\.value\)\.getTime\(\) : NaN;/, '没读输入框的时间');
  // 三种 source 的文案
  assert.match(fn, /pres\.source === 'single'/, '缺 single 的文案');
  assert.match(fn, /pres\.source === 'starter'/, '缺 starter 的文案');
});

test('失败后重新接取不算转生（用户 2026-11-23：这种任务不少）', () => {
  const other = 'deadbeefdeadbeefdeadbeef';
  const evs = [
    ev(other, T0),
    ev(other, T0 + 3600, 'failed'),          // 失败
    ev(other, T0 + DAY / 1000),              // 重新接 -> 正常流程，不是转生
  ];
  const d = detectPrestige(evs);
  assert.strictEqual(d.prestige, false, '失败重接被当成转生了');
  assert.deepStrictEqual(d.repeated, [], '不该把失败重接算进 repeated');
});

test('完成后重新接取也不算（重复任务/日常那类）', () => {
  const other = 'cafebabecafebabecafebabe';
  const evs = [
    ev(other, T0),
    ev(other, T0 + 3600, 'completed'),
    ev(other, T0 + DAY / 1000),
  ];
  assert.strictEqual(detectPrestige(evs).prestige, false);
});

test('混合：有失败重接的、也有凭空重接的 -> 只报后者', () => {
  const failedOne = '111111111111111111111111';
  const ghost = '222222222222222222222222';
  const evs = [
    ev(failedOne, T0),
    ev(failedOne, T0 + 600, 'failed'),
    ev(failedOne, T0 + 1200),
    ev(ghost, T0 + 60),                       // 上一世
    ev(ghost, T0 + DAY / 1000),               // 中间什么都没有 -> 转生证据
    // 新手任务两批（B 的硬前提）：上一世一批 + 这一世一批
    ...STARTER_QUESTS.map((id, i) => ev(id, T0 + 1800 + i * 60)),
    ...STARTER_QUESTS.map((id, i) => ev(id, T0 + DAY / 1000 + i * 60)),
  ];
  const d = detectPrestige(evs);
  assert.strictEqual(d.prestige, true);
  // 新手任务本身也会进 repeated（两批），所以按 id 查，不数总数
  assert.ok(!d.repeated.some((x) => x.questId === failedOne), '失败重接那条不该出现');
  const g = d.repeated.find((x) => x.questId === ghost);
  assert.ok(g, '凭空重接那条没出现');
  assert.strictEqual(g.lastAt, (T0 + DAY / 1000) * 1000, '时间该取"凭空重接"那一次');
});

test('新手任务也是"失败重接"时不提示（避免整段日志被切）', () => {
  const evs = [
    ev(STARTER_QUESTS[0], T0),
    ev(STARTER_QUESTS[0], T0 + 600, 'failed'),
    ev(STARTER_QUESTS[0], T0 + 1200),
  ];
  const d = detectPrestige(evs);
  assert.strictEqual(d.prestige, false);
  assert.strictEqual(d.at, null);
});
