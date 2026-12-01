/**
 * 剧情（storyline）面板。
 *
 * 守四件事：
 *  1. data/storylines.json 的完整性 —— 步数必须和页面标称一致（少一步就是解析器漏了块，
 *     实测漏过一次：分支选择块 story-choice-card 跟普通步骤的标记结构不一样）；
 *  2. 步骤序号连续、objId 唯一 —— 面板按序号排序、勾选按 objId 存，重复/断号会串进度；
 *  3. 抓取脚本的解析器能复现同样的结果（拿 build/upstream 里的真实页面回放）；
 *  4. 界面接线 —— 按钮在「截图添加任务」左边、initStories 被调用、默认配置里有 story.checked。
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const REPO = path.join(__dirname, '..');
const DATA = path.join(REPO, 'data');
const dump = JSON.parse(fs.readFileSync(path.join(DATA, 'storylines.json'), 'utf8'));

test('剧情数据：10 条，按 order 排好', () => {
  const list = dump.storylines || [];
  assert.strictEqual(list.length, 10, '剧情条数不是 10（上游增删了？）');
  for (let i = 1; i < list.length; i++) {
    assert.ok(list[i - 1].order < list[i].order, `${list[i].name} 的 order 没排好`);
  }
  for (const sl of list) {
    assert.ok(sl.id && /^[0-9a-f]{24}$/.test(sl.id), `${sl.name} 的 id 不合法`);
    assert.ok(sl.name && sl.name.trim(), '有剧情没名字');
    assert.ok(sl.total > 0, `${sl.name} 没有标称步数`);
  }
});

test('每条剧情的步骤数必须等于页面标称数', () => {
  for (const sl of dump.storylines) {
    assert.strictEqual(
      sl.steps.length,
      sl.total,
      `${sl.name}: 解析出 ${sl.steps.length} 步，页面标称 ${sl.total} 步（解析器漏块了）`,
    );
  }
});

test('步骤序号从 1 连续，objId 不重复', () => {
  for (const sl of dump.storylines) {
    const idx = sl.steps.map((s) => s.index);
    const want = idx.map((_, i) => i + 1);
    assert.deepStrictEqual(idx, want, `${sl.name} 的步骤序号不连续`);

    const ids = sl.steps.map((s) => s.objId);
    assert.strictEqual(new Set(ids).size, ids.length, `${sl.name} 有重复的 objId（勾选会串进度）`);

    for (const s of sl.steps) {
      assert.ok(s.title && s.title.trim(), `${sl.name} 第 ${s.index} 步没标题`);
      assert.ok(['goal', 'item', 'key', 'choice'].includes(s.kind), `${sl.name} 第 ${s.index} 步 kind 非法：${s.kind}`);
    }
  }
});

test('分支步骤带选项，物品步骤带物品，地图步骤带 mapId', () => {
  const all = dump.storylines.flatMap((sl) => sl.steps);
  const choices = all.filter((s) => s.kind === 'choice');
  assert.ok(choices.length >= 3, `分支步骤只有 ${choices.length} 个（陨落星辰/神秘蓝焰/门票 各有一个）`);
  for (const c of choices) {
    assert.ok(c.options.length >= 2, `${c.title} 至少该有两个分支选项`);
    for (const o of c.options) assert.ok(o.title, `${c.title} 有选项没标题`);
  }

  const withItems = all.filter((s) => s.items.length);
  assert.ok(withItems.length >= 20, `物品步骤只有 ${withItems.length} 个，解析大概率失效了`);

  const withMap = all.filter((s) => s.map);
  assert.ok(withMap.length >= 30, `带地图的步骤只有 ${withMap.length} 个`);
  for (const s of withMap) {
    assert.ok(/^[0-9a-f]{24}$/.test(s.map.mapId), `${s.title} 的 mapId 不合法`);
  }
});

test('每条剧情的图标文件真的存在（否则面板上一排破图）', () => {
  for (const sl of dump.storylines) {
    const p = path.join(DATA, sl.icon);
    assert.ok(fs.existsSync(p), `${sl.name} 的图标缺失：${sl.icon}`);
    assert.ok(fs.statSync(p).size > 0, `${sl.name} 的图标是空文件`);
  }
});

test('解析器回放：真实页面解析出的步数与标称一致', (t) => {
  const cache = path.join(REPO, 'build', 'upstream', 'storylines');
  if (!fs.existsSync(cache)) {
    t.skip('没有 build/upstream/storylines 缓存（干净检出），跳过');
    return;
  }
  const { parseSteps } = require('../tools/fetch-storylines.js');
  for (const sl of dump.storylines) {
    const file = path.join(cache, `${sl.id}.html`);
    if (!fs.existsSync(file)) continue;
    const steps = parseSteps(fs.readFileSync(file, 'utf8'));
    assert.strictEqual(steps.length, sl.total, `${sl.name} 回放解析出 ${steps.length} 步，标称 ${sl.total}`);
  }
});

test('界面接线：剧情按钮在「截图添任务」左边，initStories 被调用', () => {
  const html = fs.readFileSync(path.join(REPO, 'renderer', 'map.html'), 'utf8');
  const iStory = html.indexOf('id="story-open"');
  const iShot = html.indexOf('id="quest-shot-add"');
  assert.ok(iStory > 0, 'map.html 里没有剧情按钮');
  assert.ok(iShot > 0, 'map.html 里没有截图添任务按钮');
  assert.ok(iStory < iShot, '剧情按钮没排在「截图添任务」左边');
  assert.ok(html.includes('id="story-dialog"'), '没有剧情弹窗');
  assert.ok(html.includes('id="story-steps"'), '没有步骤容器');

  const js = fs.readFileSync(path.join(REPO, 'renderer', 'map.js'), 'utf8');
  assert.match(js, /initQuests\(\);\s*\n\s*initStories\(\);/, 'initStories() 没被调用');
  assert.ok(js.includes("fetch('app://data/storylines.json')"), '渲染层没去取 storylines.json');

  const main = fs.readFileSync(path.join(REPO, 'main.js'), 'utf8');
  assert.match(main, /story:\s*\{[\s\S]{0,240}?checked:\s*\[\]/, 'main.js 的默认配置里没有 story.checked');
});

test('勾选状态的键带剧情前缀（分支步骤的 objId 会重名）', () => {
  const js = fs.readFileSync(path.join(REPO, 'renderer', 'map.js'), 'utf8');
  assert.match(js, /const storyKey = \(sl, step\) => `\$\{sl\.id\}:\$\{step\.objId\}`/, '勾选键没带剧情 id 前缀');
});

// ---------------------------------------------------------------------------
// 攻略图文 + 精确落点（用户反馈"页面太简单，没有攻略和图片，在地图上找也没定位"）
// ---------------------------------------------------------------------------

test('攻略富文本：抽到了正文，且只含白名单标签（要 innerHTML，不能带脚本/事件）', () => {
  const all = dump.storylines.flatMap((sl) => sl.steps);
  const rich = all.filter((s) => s.guideHtml);
  assert.ok(rich.length >= 100, `带攻略的步骤只有 ${rich.length} 个（上游结构变了？）`);

  for (const s of rich) {
    assert.ok(!/<script|<style|on[a-z]+\s*=|javascript:/i.test(s.guideHtml), `${s.title} 的攻略里混进了危险内容`);
    assert.ok(!/\sclass=|\sstyle=|\sdata-[a-z-]+=/.test(s.guideHtml), `${s.title} 的攻略还留着属性（清洗没做干净）`);
    const tags = [...s.guideHtml.matchAll(/<\/?([a-zA-Z0-9]+)/g)].map((m) => m[1].toLowerCase());
    const allowed = new Set(['p', 'br', 'strong', 'b', 'em', 'i', 'u', 's', 'del', 'sub', 'sup', 'ul', 'ol', 'li', 'blockquote', 'span', 'h3', 'h4', 'h5', 'img']);
    for (const t of tags) assert.ok(allowed.has(t), `${s.title} 的攻略里有白名单外的标签 <${t}>`);
  }
});

test('攻略截图：每个引用的文件都在 data/storyline-images 里，且不是空文件', () => {
  const all = dump.storylines.flatMap((sl) => sl.steps);
  const refs = new Set(all.flatMap((s) => s.images || []));
  assert.ok(refs.size >= 200, `攻略截图只有 ${refs.size} 张（用户要的就是这个）`);
  let bytes = 0;
  for (const rel of refs) {
    const p = path.join(DATA, rel);
    assert.ok(fs.existsSync(p), `截图缺失：${rel}（跑 node tools/fetch-storylines.js）`);
    const size = fs.statSync(p).size;
    assert.ok(size > 0, `截图是空文件：${rel}`);
    bytes += size;
  }
  // 400 张 2560×1440 原图约 350MB，压到 900 宽后应远小于此（打进 exe 的体积）
  assert.ok(bytes < 60 * 1024 * 1024, `截图总体积 ${(bytes / 1048576).toFixed(1)}MB 太大，打包会明显变胖`);
  // guideHtml 里引用的图必须都在 images 里（否则渲染出来是破图）
  for (const s of all) {
    for (const m of (s.guideHtml || '').matchAll(/<img src="([^"]+)"/g)) {
      assert.ok((s.images || []).includes(m[1]), `${s.title} 的图 ${m[1]} 没进 images 列表`);
    }
  }
});

test('精确落点：每个点位都有归一化坐标，且都能落到我们的地图范围内', () => {
  const { makeProjection, mapPixelBounds } = require('../src/projection.js');
  const mapsDump = JSON.parse(fs.readFileSync(path.join(DATA, 'maps-dump.json'), 'utf8'));
  const byId = new Map(mapsDump.maps.map((m) => [m.id, m.detail]));

  const pins = dump.storylines.flatMap((sl) => sl.steps.flatMap((s) => (s.maps || []).map((m) => ({ sl, s, m }))));
  assert.ok(pins.length >= 60, `点位只有 ${pins.length} 个（上游把标记点去掉了？）`);

  for (const { s, m } of pins) {
    assert.ok(/^[0-9a-f]{24}$/.test(m.mapId), `${s.title} 的点位 mapId 非法`);
    assert.ok(/^[0-9a-f]{24}$/.test(m.markerId), `${s.title} 的点位 markerId 非法`);
    assert.ok(m.w > 0 && m.h > 0, `${s.title} 的点位缺图幅尺寸`);
    assert.ok(m.x >= 0 && m.x <= m.w, `${s.title} 的点位 x 越界：${m.x}/${m.w}`);
    assert.ok(m.y >= 0 && m.y <= m.h, `${s.title} 的点位 y 越界：${m.y}/${m.h}`);
    assert.ok(byId.has(m.mapId), `${s.title} 的点位在图上 ${m.mapId} 我们根本没有这张图`);

    // 归一化 -> 我们的像素 -> 反投影成世界坐标：必须落在 detail.bounds 里
    // （森林那张图 coordinateRotation=180、transform 还有负系数，符号搞错会直接飞到地图外）
    const detail = byId.get(m.mapId);
    const proj = makeProjection(detail);
    const pb = mapPixelBounds(detail, proj);
    const world = proj.unproject(pb.minX + (m.x / m.w) * pb.width, pb.minY + (m.y / m.h) * pb.height);
    const [[x1, z1], [x2, z2]] = detail.bounds;
    const padX = Math.abs(x2 - x1) * 0.02;
    const padZ = Math.abs(z2 - z1) * 0.02;
    assert.ok(
      world.x >= Math.min(x1, x2) - padX && world.x <= Math.max(x1, x2) + padX
      && world.z >= Math.min(z1, z2) - padZ && world.z <= Math.max(z1, z2) + padZ,
      `${s.title} 的点位换算后落到地图外：(${world.x.toFixed(0)}, ${world.z.toFixed(0)})，bounds=${JSON.stringify(detail.bounds)}`,
    );
  }
});

test('落点接线：按钮带坐标、跳转走 unproject + focusWorld + setStoryPin', () => {
  const js = fs.readFileSync(path.join(REPO, 'renderer', 'map.js'), 'utf8');
  assert.ok(js.includes('data-jump='), '「在地图上找」按钮没把坐标带过去');
  // 属性里塞 JSON 必须用 storyAttrJson：escapeHtml 不转单引号，标题里有一个就会把属性截断
  assert.ok(js.includes("data-jump='${storyAttrJson(payload)}'"), 'data-jump 没用 storyAttrJson 转义');
  assert.ok(js.includes("data-shots='${storyAttrJson(shots)}'"), 'data-shots 没用 storyAttrJson 转义');
  assert.match(js, /function jumpToStoryMap\(ds\)/, 'jumpToStoryMap 的入参变成了点位对象');
  assert.ok(js.includes('pendingStoryPin'), '跨图跳转要先把落点存起来，等图装好再应用');
  assert.match(js, /proj\.unproject\(/, '要用 unproject 把像素坐标换回世界坐标');
  assert.match(js, /view\.setStoryPin\(out\)/, '没有把图钉交给地图视图');
  assert.match(js, /focusWorld\(cx, cz/, '落点后要聚焦过去（多个点时聚焦到包围盒中心）');
  assert.ok(js.includes('applyPendingStoryPin()'), '图装好后没人调用 applyPendingStoryPin');
  assert.match(js, /view\.clearStoryPin\(\)/, '换图要清掉上一张图的图钉');

  // 同一件物品多个刷新点：一个按钮带 points 数组，一次全画出来
  // （用户 2026-11-20："直接显示全部的刷新点，而不是一个点一个定位"）
  assert.match(js, /const mapGroups = storyPointGroups\(maps\)/, '没有按地图分组，多点步骤会变成一堆按钮');
  assert.match(js, /points\.length > 1 \? `\$\{place\}（\$\{points\.length\} 处）`/, '多点按钮没写「N 处」');
  assert.match(js, /Array\.isArray\(ds\.points\)/, 'jumpToStoryMap 没处理 points 数组');

  const mv = fs.readFileSync(path.join(REPO, 'renderer', 'common', 'map-view.js'), 'utf8');
  assert.ok(mv.includes('setStoryPin(pin)'), 'map-view 没有 setStoryPin');
  assert.ok(mv.includes('#renderStoryPin()'), 'map-view 没有真正画图钉');
  assert.match(mv, /storyPinLayer\.innerHTML = ''/, '换图钉时要清掉旧节点（否则会叠一堆）');
  // J 段修复：图钉节点按 key 缓存，没变就只改 transform。
  // 无条件重建会让 .story-pin-halo 的脉冲动画每帧重置，圆圈看起来乱跳。
  assert.match(mv, /storyPinKey/, '图钉节点要按 key 缓存，不能每帧重建');
  assert.match(mv, /node\.setAttribute\('transform'/, '图钉没变时要走只更新 transform 的快路径');
  assert.match(mv, /#buildStoryPin\(pin\)/, '图钉节点构建要拆成独立方法（只在 key 变化时调用）');
  // 多个点：storyPins 是数组，节点一一对应
  assert.match(mv, /const list = Array\.isArray\(pin\) \? pin :/, 'setStoryPin 没接受数组');
  assert.match(mv, /this\.storyPinNodes\.push\(\{ pin: p, node \}\)/, '多个图钉没按点缓存节点');
});

test('截图放大：弹窗存在，左右切换接好', () => {
  const html = fs.readFileSync(path.join(REPO, 'renderer', 'map.html'), 'utf8');
  assert.ok(html.includes('id="story-shot-dialog"'), '没有截图放大弹窗');
  assert.ok(html.includes('id="story-shot-img"'), '弹窗里没有 img');
  assert.ok(html.includes('id="story-shot-prev"') && html.includes('id="story-shot-next"'), '没有上一张/下一张');

  const js = fs.readFileSync(path.join(REPO, 'renderer', 'map.js'), 'utf8');
  assert.ok(js.includes('function storyShowShot('), '没有打开大图的函数');
  assert.match(js, /story-guide img/, '步骤里的截图没绑点击放大');
  const css = fs.readFileSync(path.join(REPO, 'renderer', 'map.css'), 'utf8');
  assert.ok(css.includes('.story-shot-dialog'), '缺少大图弹窗样式');
  assert.ok(css.includes('.story-guide img'), '缺少攻略截图样式（限宽/圆角）');
  assert.ok(css.includes('.story-pin-halo'), '缺少地图图钉样式');
  // J 段修复：脉冲只动 r/opacity。SVG 的 transform-origin 默认按整个 viewBox 算，
  // 用 scale() 做脉冲会把圆圈沿"图钉 → 视口中心"甩出去。
  const pulse = css.match(/@keyframes story-pin-pulse \{[\s\S]*?\n\}/);
  assert.ok(pulse, '缺少 story-pin-pulse 关键帧');
  assert.ok(!pulse[0].includes('transform'), '脉冲动画不能用 transform（会沿图钉→视口中心方向甩出去）');
});
