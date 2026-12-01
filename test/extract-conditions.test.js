'use strict';

/**
 * 撤离点条件标注（储备站 D-2 需要拉闸这类）。
 *
 * 用户需求：「对于需要条件的撤离点，加上撤离条件，比如储备站的 d5 需要拉闸」。
 * 上游数据几乎不带条件，所以三层来源：
 *   A. 上游 conditions 字符串（3 条孤例）
 *   B. data/extract-conditions.json 人工核对表（wiki 核对）
 *   C. 数据驱动推导：switches / transferItem / 名字里的 信号弹/合作/载具/装甲列车
 * 这里同时锁住：推导规则、人工表与真实 dump 的对齐（名字打错立刻红）、渲染端真的在用。
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const DUMP = JSON.parse(fs.readFileSync(path.join(ROOT, 'data/maps-dump.json'), 'utf-8'));
const TABLE = JSON.parse(fs.readFileSync(path.join(ROOT, 'data/extract-conditions.json'), 'utf-8'));
const EC = require('../src/extract-conditions');
const detailOf = (id) => DUMP.maps.find((m) => m.detail && m.detail.id === id).detail;

// ---------------------------------------------------------------------------
// C 层：数据驱动推导
// ---------------------------------------------------------------------------

test('推导：带开关的撤离点 -> 需拉闸；全按钮 -> 需按钮', () => {
  const a = EC.deriveExtractCondition({ name: 'X', switches: [{ name: 'ZB-013 Power Switch' }] });
  assert.match(a.text, /ZB-013 Power Switch/);
  assert.strictEqual(a.short, '需拉闸');
  const b = EC.deriveExtractCondition({ name: 'Y', switches: [{ name: '主电梯电源按钮' }, { name: '主电梯呼叫按钮' }] });
  assert.strictEqual(b.short, '需按钮');
  assert.match(b.text, /主电梯电源按钮 → 主电梯呼叫按钮/);
});

test('推导：transferItem 货币 -> 付费，物品 -> 需携带+短名', () => {
  const pay = EC.deriveExtractCondition({ name: '大桥载具撤离点', transferItem: { item: { name: '卢布', shortName: '卢布' }, count: 5000 } });
  assert.match(pay.text, /支付 5000 卢布/);
  assert.strictEqual(pay.short, '付费+载具', '名字里带「载具」会叠加载具条件');
  const item = EC.deriveExtractCondition({ name: '前往森林的路', transferItem: { item: { name: '雷区地图（储备站）', shortName: '雷区' }, count: 1 } });
  assert.match(item.text, /需携带「雷区地图（储备站）」×1/);
  assert.strictEqual(item.short, '需雷区');
});

test('推导：名字关键词 信号弹/合作/装甲列车/载具', () => {
  // 2026-11-17 用户："如果是信号棒撤离，会在狙击区之内"，随后又要求把
  // "在狙击区内注意狙击手"换成"右下角变成可通行即可撤离"（那句套话所有撤离点都写，等于没说）。
  // 注意这是**玩家自己打信号弹**那类，跟"地图自己冒绿烟"（老加油站/院子）不是一回事。
  const flare = EC.deriveExtractCondition({ name: '铁路通道（信号弹）' });
  assert.strictEqual(flare.short, '需信号弹');
  assert.match(flare.text, /发射绿色信号弹/, '信号弹条件没写"发射绿色信号弹"');
  assert.match(flare.text, /可通行/, '信号弹条件没写"右下角变成可通行即可撤离"');
  assert.doesNotMatch(flare.text, /冒绿烟|地图自己升起/, '信号弹撤离不该写成"地图冒绿烟"（用户专门纠正过）');
  assert.strictEqual(EC.deriveExtractCondition({ name: 'Scav之地（合作撤离点）' }).short, '合作');
  assert.strictEqual(EC.deriveExtractCondition({ name: '装甲列车' }).short, '列车到站');
  const v = EC.deriveExtractCondition({ name: '警方封锁线（载具撤离点）', transferItem: { item: { name: '卢布', shortName: '卢布' }, count: 5000 } });
  assert.match(v.short, /载具/);
  assert.match(v.text, /支付 5000 卢布；载具撤离/, '载具与付费两个条件要用「；」拼在一起');
});

test('推导：上游已有的 conditions 字符串直接沿用；什么都没有 -> null', () => {
  const c = EC.deriveExtractCondition({ name: '停车场大门', conditions: '需要前往A办桌子拾取钥匙' });
  assert.match(c.text, /A办桌子/);
  assert.strictEqual(c.short, '有条件', '没有人工短标签时兜底');
  assert.strictEqual(EC.deriveExtractCondition({ name: '十字路口' }), null);
});

// ---------------------------------------------------------------------------
// B 层：人工核对表
// ---------------------------------------------------------------------------

test('海关老加油站：PMC / Scav 两条都要标"冒绿烟才能撤"', () => {
  // 2026-11-16 用户纠正："老加油站的条件是错误的，是冒绿烟可撤离"。
  // 2026-11-17 再纠正："不是谁放都行，绿烟是地图的，玩家放烟也没用" ——
  // 所以文案写"绿烟由地图自己升起"，并且 PMC / Scav 两条都标（去掉了 faction 限定）。
  const entry = TABLE.maps['56f40101d2720b2a4d8b45d6'];
  for (const faction of ['pmc', 'scav']) {
    const got = EC.curatedFor({ name: '老加油站', faction }, entry);
    assert.ok(got, `${faction} 版没被标注`);
    assert.match(got.text, /绿烟|绿色信号弹/, `${faction} 版条件没写绿烟`);
    assert.strictEqual(got.random, true, `${faction} 版没标成"不保证每局可用"`);
  }
});

test('人工表与真实 dump 对齐：每张图、每个点名都必须真实存在（防手滑写错字）', () => {  const byId = new Map(DUMP.maps.filter((m) => m.detail).map((m) => [m.detail.id, m.detail]));
  for (const [mapId, entry] of Object.entries(TABLE.maps)) {
    const detail = byId.get(mapId);
    assert.ok(detail, `人工表里的地图 id ${mapId} 在 maps-dump 里不存在`);
    const extracts = detail.extracts || [];
    for (const [name, val] of Object.entries(entry.extracts || {})) {
      const list = Array.isArray(val) ? val : [val];
      for (const one of list) {
        const hit = extracts.filter((e) => e.name === name && (!one.faction || String(e.faction).toLowerCase() === one.faction));
        assert.ok(hit.length >= 1, `${detail.name}（${mapId}）人工表里的撤离点「${name}」${one.faction ? `(${one.faction}) ` : ''}在 maps-dump 里找不到，八成是名字写错了`);
      }
    }
  }
});

test('储备站 D-2 / 地堡密闭门都标了拉闸条件（用户点名的需求）', () => {
  const stat = EC.applyExtractConditions(DUMP.maps, path.join(ROOT, 'data'), TABLE);
  assert.ok(stat.applied >= 40, `全图至少应标注 40 条，实际 ${stat.applied}`);
  assert.ok(stat.maps.includes('储备站'));
  const reserve = detailOf('5704e5fad2720bc05b8b4567');
  const d2 = reserve.extracts.find((e) => e.name === 'D-2');
  assert.match(d2.condition, /拉下 D-2 电源开关/);
  assert.strictEqual(d2.conditionShort, '需拉闸');
  const hermetic = reserve.extracts.find((e) => e.name === '地堡密闭门');
  assert.match(hermetic.condition, /拉杆/);
  assert.strictEqual(hermetic.conditionShort, '需拉闸');
  // 无条件的不许瞎标：十字路口（海关）就该干干净净
  const customs = detailOf('56f40101d2720b2a4d8b45d6');
  const cross = customs.extracts.find((e) => e.name === '十字路口');
  assert.strictEqual(cross.condition, undefined);
});

test('人工表没有条目的图也要走推导（实验室整图条件全靠 switches；用户反馈「实验室一个条件都没有」）', () => {
  // 回归：以前没人工表条目就整图 continue，实验室 7 条里 6 条带开关的一个都没标
  const lab = detailOf('5b0fc42d86f7744a585f9105');
  const stat = EC.applyExtractConditions(DUMP.maps, path.join(ROOT, 'data'), TABLE);
  assert.ok(stat.maps.includes('实验室'), `实验室必须在标注名单里，实际：${stat.maps.join(',')}`);
  const gate = lab.extracts.find((e) => e.name === '库房大门');
  assert.strictEqual(gate.conditionShort, 'B24 开门', '人工表优先于 switches 推导（B24 开门比"需拉闸"更有用）');
  assert.match(gate.condition, /B24/);
  const elev = lab.extracts.find((e) => e.name === '主电梯');
  assert.strictEqual(elev.conditionShort, '供电+呼叫', '人工表优先于推导');
  assert.match(elev.condition, /R4 对面供电/);
  assert.match(elev.condition, /R6 与 R8 之间呼叫电梯/);
  // 破冰船直升机：原来走 transferItem 推导成"支付 2400 欧元"，但 eftarkov 的说明是
  // **打绿色信号棒召唤 + 2500 欧元**（上游那份是旧价），所以现在人工表覆盖。
  const heli = detailOf('69af492a4819ea4ba10a69c5').extracts.find((e) => e.name === '直升机');
  assert.match(heli.condition, /2500 欧元/, '直升机撤离费用不是 2500 欧元');
  assert.match(heli.condition, /信号棒/, '直升机没写"打绿色信号棒召唤"');
  assert.strictEqual(heli.conditionShort, '直升机+欧元');
});

// ---------------------------------------------------------------------------
// 渲染端接线
// ---------------------------------------------------------------------------

test('阵营合并后条件字段不丢（一 pmc 一 scav 两条里任意一条带了就保留）', async () => {
  const { mergeExtractFactions } = await import('../renderer/common/extract-merge.js');
  const base = { id: 'x', name: '老加油站', faction: 'pmc', position: { x: 0, y: 0, z: 0 }, condition: 'PMC 需绿信号弹', conditionShort: '绿信号弹' };
  const out = mergeExtractFactions([base, { ...base, id: 'x', faction: 'scav', position: { x: 1, y: 0, z: 0 }, condition: undefined, conditionShort: undefined }]);
  assert.strictEqual(out.length, 1);
  assert.strictEqual(out[0].condition, 'PMC 需绿信号弹');
  assert.strictEqual(out[0].conditionShort, '绿信号弹');
});

test('渲染端真的在用条件字段（标签/悬浮/信息卡/数据加载）', () => {
  const view = fs.readFileSync(path.join(ROOT, 'renderer/common/map-view.js'), 'utf-8');
  assert.match(view, /e\.conditionShort \? `\$\{e\.name\} · \$\{e\.conditionShort\}`/, '撤离点标签没拼短条件');
  assert.match(view, /m\.condition \? `\$\{m\.label\} ｜ \$\{m\.condition\}`/, '悬浮提示没带完整条件');
  const map = fs.readFileSync(path.join(ROOT, 'renderer/map.js'), 'utf-8');
  assert.match(map, /撤离条件/, '信息卡没有单独的条件行');
  const md = fs.readFileSync(path.join(ROOT, 'src/maps-data.js'), 'utf-8');
  assert.match(md, /applyExtractConditions\(maps, dataRoot\)/, 'maps-data.load 没有标注条件');
  const main = fs.readFileSync(path.join(ROOT, 'main.js'), 'utf-8');
  assert.match(main, /applyExtractConditions\(raw\.maps, DATA_DIR\)/, 'app:// 协议层没有标注条件（渲染层会拿不到）');
});

test('丢包撤离点（不能背背包）全部标了「免背包」', () => {
  // 2026-11-17 用户："丢包撤条件没标吗，围栏破洞"。
  // 这几个在游戏里都是 no-backpack 撤离点，但上游 conditions 全是 null ——
  // 之前只有实验室「通风管道」和储备站「下水道检修孔」在人工表里，
  // 立交桥/海岸线/街区那三个一直空着。
  const maps = JSON.parse(JSON.stringify(DUMP.maps));   // 别污染模块级的 DUMP
  EC.applyExtractConditions(maps, path.join(ROOT, 'data'));
  // 塔科夫街区的「通风管道」是 SCAV 撤离点，eftarkov 的 marker 没给任何条件
  // （只有实验室那条写明"撤离时不可携带背包"），所以不在这里。
  // 立交桥「围栏破洞」2026-11-29 已从数据里删掉（游戏内移除了这个撤离点），不再检查
  const want = [
    ['海岸线', '毁坏的房屋围栏'],
    ['实验室', '通风管道'],
    ['储备站', '下水道检修孔'],
  ];
  for (const [mapName, extName] of want) {
    const hit = maps.find((m) => m.detail && m.detail.name === mapName);
    assert.ok(hit, `数据里没有「${mapName}」这张图`);
    const e = (hit.detail.extracts || []).find((x) => x.name === extName);
    assert.ok(e, `${mapName} 没有「${extName}」这个撤离点`);
    assert.match(String(e.condition || ''), /背包/, `${mapName}「${extName}」没标丢包条件`);
    assert.strictEqual(e.conditionShort, '免背包', `${mapName}「${extName}」短标签不是「免背包」`);
  }
});

test('海关 ZB-1012：暗号纸条 + 开灯（用户 2026-11-17："zb1012还要亮灯才行"）', () => {
  // 上游 transferItem 只给了"暗号纸条"，没有"亮灯"这个条件（数据里没有灯的开关）。
  // 用户点名要补，走人工表；暗号那条也一并写进去（人工表命中后就不再走推导了）。
  const entry = TABLE.maps['56f40101d2720b2a4d8b45d6'];
  const got = EC.curatedFor({ name: '走私者地堡 (ZB-1012)' }, entry);
  assert.ok(got, 'ZB-1012 没被标注');
  // eftarkov 把这一类统称"隐藏撤离点，需要专属撤离纸条"，ZB-1012 用的就是那张暗号纸条
  assert.match(got.text, /专属撤离纸条|暗号/, 'ZB-1012 没写纸条条件');
  assert.match(got.text, /灯/, 'ZB-1012 没写开灯条件');
  assert.strictEqual(got.short, '纸条+亮灯');
});

test('绿烟类撤离点：分「地图自己冒烟」和「玩家打信号弹」两类，都提示「右下角可通行」', () => {
  // 用户 2026-11-17 两次纠正：
  //   ① "院子撤离点条件是冒绿烟"、"类似老加油站都是冒绿烟"
  //   ② "描述错误，不是谁放都行，绿烟是地图的，玩家放烟也没用"
  // 所以两类必须分开写：
  //   地图冒烟（老加油站 / 院子）：绿烟由地图升起，玩家自己放没用；
  //   信号棒（名字带"信号弹" / 码头的船）：玩家自己朝天发射。
  // 2026-11-17 用户补充："右下角的**信号弹发射区域**变成可通行，**只有信号弹撤离才会出现，
  // 绿烟随机撤离点不会**" —— 所以「右下角可通行」只给信号弹类，绿烟类一个字都不能提。
  const maps = JSON.parse(JSON.stringify(DUMP.maps));
  EC.applyExtractConditions(maps, path.join(ROOT, 'data'));

  const flare = [];
  for (const m of maps) {
    const det = m.detail;
    if (!det) continue;
    for (const e of det.extracts || []) {
      if (/信号弹/.test(e.name) || /绿烟|信号弹/.test(String(e.conditionShort || ''))) {
        flare.push({ map: det.name, name: e.name, short: e.conditionShort, text: String(e.condition || '') });
      }
    }
  }
  assert.ok(flare.length >= 8, `绿烟/信号弹撤离点只找到 ${flare.length} 个？数据变了？`);

  // ① 信号弹类必须写"右下角的「信号弹发射区域」提示变成「可通行」"
  const signal = flare.filter((f) => /信号弹/.test(String(f.short || '')));
  assert.ok(signal.length >= 5, `信号弹撤离点只找到 ${signal.length} 个？`);
  const noReady = signal.filter((f) => !/信号弹发射区域/.test(f.text) || !/可通行/.test(f.text));
  assert.deepStrictEqual(noReady.map((f) => `${f.map} ${f.name}`), [],
    '这些信号弹撤离点没写「信号弹发射区域 → 可通行」');

  // ② 绿烟随机撤离点（老加油站 / 院子 / 码头的船）**不会**有这个提示，不许出现"可通行"
  const smoke = flare.filter((f) => f.short === '需绿烟');
  assert.ok(smoke.length >= 2, `绿烟撤离点只找到 ${smoke.length} 个？`);
  const smokeReady = smoke.filter((f) => /可通行/.test(f.text));
  assert.deepStrictEqual(smokeReady.map((f) => f.name), [],
    '绿烟撤离点写了「可通行」——用户明确说绿烟随机撤离点不会出现这个提示');

  // ③ 套话不许再回来
  const snipe = flare.filter((f) => /狙击/.test(f.text));
  assert.deepStrictEqual(snipe.map((f) => f.name), [], '又在写"注意狙击手"了（应改成"右下角可通行"）');

  // ② 地图冒烟的那几个：必须写"地图自己升起"，不许再出现"谁放都行"
  const mapSmoke = flare.filter((f) => /地图自己升起/.test(f.text));
  assert.ok(mapSmoke.length >= 2, '老加油站 / 院子 没写成"地图自己升起绿烟"');
  const wrongWho = flare.filter((f) => /谁放都行/.test(f.text));
  assert.deepStrictEqual(wrongWho.map((f) => f.name), [], '还在写"谁放都行"（绿烟是地图的，玩家放没用）');

  // ④ 信号棒那类：必须写"发射绿色信号弹"，不能混成"地图冒绿烟"
  const mixed = signal.filter((f) => !/发射绿色信号弹/.test(f.text) || /地图自己升起/.test(f.text));
  assert.deepStrictEqual(mixed.map((f) => f.name), [], '信号棒撤离点的文案写混了');

  // ⑤ 短标签不许再出现旧写法
  const oldShort = flare.filter((f) => f.short === '绿信号弹');
  assert.deepStrictEqual(oldShort.map((f) => f.name), [], '短标签还在用「绿信号弹」');
});

test('森林撤离点：按 Wiki 核对过的那几条（用户 2026-11-17："错了很多"）', () => {
  // 对照 escapefromtarkov.fandom.com/wiki/Woods 的 Extractions 表逐条核过。
  const maps = JSON.parse(JSON.stringify(DUMP.maps));
  EC.applyExtractConditions(maps, path.join(ROOT, 'data'));
  const det = maps.find((m) => m.detail && m.detail.key === 'woods').detail;
  const byName = new Map();
  for (const e of det.extracts || []) {
    if (!byName.has(e.name)) byName.set(e.name, []);
    byName.get(e.name).push(e);
  }
  const get = (name) => {
    const list = byName.get(name);
    assert.ok(list && list.length, `森林没有「${name}」这个撤离点`);
    return list[0];
  };

  // ① 前往塔科夫的铁路桥：**需要**携带「雷区地图（森林）」×1 —— 那是张暗号纸条，
  //    从 Shturman（三枪）/ AI Scav / 彩蛋容器拿；撤离点本身在雷区里。
  //    2026-11-17 我一度把上游这条 transferItem 当成"错数据"删掉，用户："你真的搜了吗，铁路桥你再看看"。
  const bridge = get('前往塔科夫的铁路桥');
  assert.match(bridge.condition, /纸条|雷区地图/, '铁路桥没写需要专属撤离纸条（雷区地图）');
  assert.match(bridge.condition, /BTR/, '铁路桥没写"只能坐 BTR 到列车停放处"');
  assert.doesNotMatch(bridge.condition, /不需要携带|不用携带|不需要任何道具/, '又写成"不需要道具"了（那是错的）');

  // ② 大桥载具：费用随 Scav 声望变化、最多 4 人、提示右下角可通行
  const vex = get('大桥载具撤离点');
  assert.match(vex.condition, /卢布/, '载具撤离没写付费');
  assert.match(vex.condition, /声望/, '没写"金额随 Scav 声望变化"');
  assert.match(vex.condition, /可通行/, '没写"右下角变成可通行即可撤离"');

  // ③ 两个 UN 路障：本来就无条件，不该被标任何东西
  for (const name of ['UN路障', '北部UN路障']) {
    assert.ok(!get(name).conditionShort, `${name} 本来无条件，不该标「${get(name).conditionShort}」`);
  }

  // ④ RUAF大门：用户 2026-11-17 纠正，是**地图自己冒绿烟**，不是玩家打信号弹
  const ruaf = get('RUAF大门');
  assert.strictEqual(ruaf.conditionShort, '需绿烟', 'RUAF大门短标签不是「需绿烟」');
  assert.match(ruaf.condition, /绿烟/, 'RUAF大门没写绿烟');
  assert.match(ruaf.condition, /地图自己升起/, 'RUAF大门没写"绿烟是地图自己升起的"');
  assert.doesNotMatch(ruaf.condition, /发射绿色信号弹|可通行/, 'RUAF大门不该写成玩家打信号弹/右下角可通行');
  assert.doesNotMatch(ruaf.condition, /玩家自己放|放信号弹|烟雾弹/, 'RUAF大门不该再写玩家放烟/信号弹');

  // ⑤ 无条件的那几个不该被瞎标条件
  for (const name of ['郊区', '那艘船', '亡者之所', '东部岩石', '山间仓库', '旧火车站', 'Scav小屋', 'Scav地堡', 'RUAF路障']) {
    const e = get(name);
    assert.ok(!e.conditionShort, `${name} 本来无条件，却被标了「${e.conditionShort}」`);
  }

  // ⑥ 该有的都在（Wiki 18 个撤离点，我们按 pmc/scav 拆成 20 条）
  assert.strictEqual(det.extracts.length, 20, `森林撤离点 ${det.extracts.length} 条（应该 20 条）`);
});
