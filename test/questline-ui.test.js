'use strict';

/**
 * 任务线的界面接线：
 *   1. 按钮在任务栏头部、**剧情左边**（用户明确要求的位置）；
 *   2. 弹窗的骨架 id 齐全（渲染层按这些 id 找节点，少一个就是"点了没反应"）；
 *   3. 勾选状态真的会存进配置（quests.done / doneSkip），并且截图批量勾选之后会自动推断；
 *   4. 主进程的默认配置里有这几个字段（否则老存档读出来是 undefined，过滤逻辑拿不到已完成任务）。
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf-8');
const html = read('renderer/map.html');
const js = read('renderer/map.js');
const css = read('renderer/map.css');
const main = read('main.js');

test('「任务线」按钮在任务栏头部、剧情按钮左边', () => {
  const head = html.slice(html.indexOf('quest-head-actions'), html.indexOf('quest-tools'));
  assert.match(head, /id="questline-open"/, '任务栏头部没有「任务线」按钮');
  assert.match(head, /id="story-open"/, '任务栏头部没有「剧情」按钮');
  assert.ok(
    head.indexOf('id="questline-open"') < head.indexOf('id="story-open"'),
    '「任务线」要放在「剧情」左边'
  );
});

test('任务线弹窗的骨架齐全（列表 / 搜索 / 隐藏已完成 / 单步 / 重置）', () => {
  const i = html.indexOf('id="questline-dialog"');
  assert.ok(i > 0, 'map.html 里没有任务线弹窗');
  const dlg = html.slice(i, html.indexOf('id="story-dialog"'));
  for (const id of ['ql-close', 'ql-count', 'ql-q', 'ql-hidedone', 'ql-single', 'ql-reset', 'ql-list']) {
    assert.ok(dlg.includes(`id="${id}"`), `弹窗里缺少 #${id}`);
  }
  // 「自动隐藏已完成」的勾选框已经换成按钮（勾选框状态不显眼，用户以为没生效）
  assert.ok(!dlg.includes('ql-autohide'), '「自动隐藏已完成」勾选框应该已经删掉了');
  assert.match(dlg, /id="ql-hidedone"[^>]*>隐藏已完成</, '按钮文案应该是「隐藏已完成」');
  // 「手动隐藏」已经换成「手动完成」：不该再留下隐藏按钮
  assert.ok(!dlg.includes('ql-showhidden'), '「显示手动隐藏」按钮应该已经删掉了');
});

test('连线图的骨架与视图切换都在（用户要的是"连线"，不是一列一列的清单）', () => {
  const i = html.indexOf('id="questline-dialog"');
  const dlg = html.slice(i, html.indexOf('id="story-dialog"'));
  for (const id of ['ql-view-graph', 'ql-view-list', 'ql-graph', 'qg-viewport', 'qg-space', 'qg-canvas', 'qg-bar']) {
    assert.ok(dlg.includes(`id="${id}"`), `弹窗里缺少 #${id}`);
  }
  // 列表默认显示、连线图默认隐藏：用户要的是"逐条打勾看进度"，图是备选
  assert.match(dlg, /<div id="ql-graph" class="ql-graph hidden">/, '连线图应该默认隐藏');
  assert.match(dlg, /<div id="ql-list" class="ql-list"><\/div>/, '列表应该默认显示');
  // 两个视图按钮的顺序：列表在前（和默认视图一致）
  assert.ok(
    dlg.indexOf('id="ql-view-list"') < dlg.indexOf('id="ql-view-graph"'),
    '「列表」按钮要排在「连线图」前面'
  );

  // 视图切换是"二选一"，做成一个圆角分段控件：整块一个外框，中间一条竖线把两半分
  // （两个独立小按钮看不出"只能挑一个"，用户要的就是这种开关感）
  assert.match(dlg, /<div class="ql-views"[^>]*>/, '缺 .ql-views 分段控件容器');
  assert.match(dlg, /id="ql-view-list" class="ql-seg"/, '「列表」应该是分段控件的一段');
  assert.match(dlg, /id="ql-view-graph" class="ql-seg"/, '「连线图」应该是分段控件的一段');
  assert.ok(!dlg.includes('id="ql-view-list" class="ql-chip"'), '视图按钮不该再用独立 chip 样式');

  // 样式：圆角外框 + 中间竖线 + 选中态
  const segRule = css.slice(css.indexOf('.ql-views {'), css.indexOf('.ql-graph {'));
  assert.match(segRule, /border-radius:\s*7px/, '分段控件外框要有圆角');
  assert.match(segRule, /overflow:\s*hidden/, '圆角要靠 overflow:hidden 把选中底色裁进去');
  assert.match(segRule, /\.ql-seg \+ \.ql-seg\s*\{\s*border-left:\s*1px solid/, '两段之间要有一条竖线');
  assert.match(segRule, /\.ql-seg\.active/, '选中态样式要在');

  // 渲染层接线
  assert.match(js, /from '\.\/common\/quest-graph\.js'/, 'map.js 没引入 quest-graph');
  assert.match(js, /function qlEnsureGraph\(/, '缺 qlEnsureGraph');
  assert.match(js, /function renderQuestGraph\(/, '缺 renderQuestGraph');
  assert.match(js, /function qlRender\(/, '缺统一的 qlRender 入口');
  assert.match(js, /buildQuestGraph\(quest\.dump\.tasks/, '没有用真实任务建图');
  assert.match(js, /graphIdsFor\(g, questLine\.query, seeds\)/, '搜索没接到图上');
  assert.match(js, /layoutQuestGraph\(g, drawIds, \{ isolated: isoExtra, lines: lineIdList, pinned: quest\.checked, alias, orphan: lineOnly \}\)/, '没有布局');
  // 每条任务线要占一条独占的横向带（用户 2026-11-12："每一条任务线周边存在一个隐藏的长方形"）
  assert.match(js, /qlEnsureLines\(\)\.map\(/, '布局没把任务线喂进去（分带布局不会生效）');
  assert.match(js, /lines: lineIdList/, 'layoutQuestGraph 没收到 lines');
  // 单步任务：2026-11-12 起连线图里**总是**画（排在主图下方），不再读那颗开关
  assert.match(js, /isolatedIds/, 'map.js 没引入 isolatedIds');
  assert.ok(!/const showSingle = Boolean\(questLine\.showSingle\)/.test(js),
    '连线图还在读「单步任务」开关（现在总是画，开关只在列表视图用）');
  assert.ok(css.includes('.qg-node.single'), 'map.css 缺少 .qg-node.single（单步任务的虚线框）');
  // 滚轮缩放 + 拖动平移：图比弹窗大得多，不能只能靠滚动条
  assert.match(js, /vp\.addEventListener\('wheel'/, '连线图没有滚轮缩放');
  assert.match(js, /vp\.addEventListener\('mousedown'/, '连线图不能拖动平移');
  // 缩放 / 点节点高亮必须走"就地改 style / class"的快路径（用户报过"展开和缩小任务卡顿"）：
  // 以前滚轮每滚一格、每点一下节点都 canvas.innerHTML 重建整张图，单步任务打开时一次 16~17ms。
  assert.match(js, /function qgApplyZoom\(/, '缺 qgApplyZoom（只改 transform 的快路径）');
  assert.match(js, /function qgApplyFocus\(/, '缺 qgApplyFocus（只改 class 的快路径）');
  assert.match(js, /function qgPaint\(/, '缺 qgPaint（整张重画的唯一入口）');
  const wheelBlock = js.slice(js.indexOf("vp.addEventListener('wheel'"), js.indexOf("vp.addEventListener('mousedown'"));
  // 用户 2026-11-13："任务线缩放，要依据鼠标位置缩放" —— 滚轮必须把指针坐标交给 qgZoomAt，
  // 它内部才调 qgApplyZoom（仍然只改 transform，不整张重画）。
  assert.ok(wheelBlock.includes('qgZoomAt(questLine.zoom * k, e.clientX, e.clientY)'), '滚轮缩放没有按鼠标位置锚定');
  assert.ok(!wheelBlock.includes('renderQuestGraph()'), '滚轮缩放不许整张重画');
  assert.match(js, /function qgZoomAt\(nextZoom, clientX, clientY\)/, '缺 qgZoomAt');
  const zoomByBlock = js.slice(js.indexOf('const zoomBy = (k)'), js.indexOf("const out = $('#qg-out')"));
  assert.ok(zoomByBlock.includes('qgZoomAt('), 'zoomBy 要按视口中心锚定');
  assert.ok(!zoomByBlock.includes('renderQuestGraph()'), 'zoomBy 不许整张重画');
  // 高亮就地改 class 的前提：每根连线得带 from/to，否则只能靠重画来体现"哪条线亮"
  assert.match(js, /data-from="\$\{escapeHtml\(e\.from\)\}"/, '连线缺 data-from（高亮只能退回整张重画）');
  assert.match(js, /data-to="\$\{escapeHtml\(e\.to\)\}"/, '连线缺 data-to');
  // 视图选择要落盘（不然每次打开都回到默认）
  assert.match(js, /lineView: questLine\.view === 'graph' \? 'graph' : 'list'/, 'saveQuestCfg 没有保存视图');
  assert.match(js, /questLine\.view = cfg\.lineView === 'graph' \? 'graph' : 'list'/, 'initQuests 没有读回视图');
  assert.match(main, /lineView: 'list'/, '主进程默认配置里 lineView 应该是 list');

  // 样式：节点 / 边 / 选中态 / 已完成态
  for (const cls of ['.qg-viewport', '.qg-canvas', '.qg-edge', '.qg-node', '.qg-node.done', '.qg-node.active', '.qg-node.focus', '.qg-bar']) {
    assert.ok(css.includes(cls), `map.css 缺少 ${cls}`);
  }
  // 高亮：2026-11-12 用户改成"只高亮选中的那一颗"（分带之后不需要整条线染红）。
  const cssRule = (sel) => {
    const at = css.indexOf(sel + ' {');
    return at < 0 ? '' : css.slice(at, css.indexOf('}', at));
  };
  assert.match(cssRule('.qg-node.focus'), /border-color: #ef4444/, '选中节点的边框不是红色');
  // 粗细 2.25 × 2 = 4.5（用户："选中的任务粗细是两倍"，整体又乘了 0.75）
  assert.match(cssRule('.qg-node.focus'), /outline: 4\.5px solid #ef4444/, '选中节点的外圈应该是 4.5px 实心红');
  // 2026-11-13 用户："把高亮拿回来吧" —— 整条线（含上下游闭包）重新一起亮。
  // 链上 2.25px、选中 4.5px（正好两倍），连线 1.8 / 3.6。
  assert.match(cssRule('.qg-node.line'), /outline: 2\.25px solid #b03434/, '同线节点的描边应该回来了（2.25px）');
  assert.match(cssRule('.qg-edge.line'), /stroke: #9b2f2f/, '同线连线应该跟着亮');
  assert.match(cssRule('.qg-edge.on'), /stroke: #ef4444/, '选中节点的直连箭头应该更粗的红');
  // 字号：用户 2026-11-12"任务框做大，字号加大，线条放短"→ 后来"做高一些，窄一些"
  const nodeRule = cssRule('.qg-node');
  assert.match(nodeRule, /font-size: 15\.5px/, '节点字号应该是 15.5px');
  assert.match(nodeRule, /width: 150px; height: 56px/, '节点尺寸要和 NODE_W/NODE_H 一致（150×56）');
  // 两行名字：系列小字 + 名字/序号大字
  assert.match(css, /\.qg-node \.qg-series \{/, '缺少系列小字的样式（.qg-series）');
  assert.match(css, /\.qg-node \.qg-main \{/, '缺少主名字的样式（.qg-main）');
  // 语义色不能被红色顺手改掉：已完成还是绿、进行中还是青
  assert.match(cssRule('.qg-node.done'), /rgba\(34, 197, 94/, '已完成不该被改成红色');
  assert.match(cssRule('.qg-node.active'), /var\(--accent\)/, '进行中不该被改成红色');
});

test('渲染层接线：切链用纯函数、推断在截图批量勾选之后跑、状态存进配置', () => {
  assert.match(js, /from '\.\/common\/quest-lines\.js'/, 'map.js 没引入 quest-lines');
  assert.match(js, /function qlEnsureLines\(/, '缺 qlEnsureLines');
  assert.match(js, /function qlSyncFromActive\(/, '缺 qlSyncFromActive（推断进度）');
  assert.match(js, /function renderQuestLines\(/, '缺 renderQuestLines');
  assert.match(js, /inferDoneFromActive\(/, '没有用推断函数');
  // 截图批量应用之后要推断（两种模式都走 qsApplyMatched，撤销走 qsUndo）
  const shot = js.slice(js.indexOf('const questShot = {'), js.indexOf('function wireQuestShot'));
  assert.match(shot, /qlSyncFromActive\(\)/, '截图批量应用后没有推断任务线进度');
  // 撤销这次批量改动时，顺带推断出来的"已完成"也要回滚
  assert.match(shot, /changes\.doneAdded/, '撤销时没有回滚推断出来的已完成');
  // 勾选状态要落盘（不然关掉窗口就丢了）
  const save = js.slice(js.indexOf('function saveQuestCfg'), js.indexOf('function currentMapId'));
  // 进度（checked / done / doneSkip / ignored）按模式分开存，由 serializeByMode 一次性序列化 ——
  // 三个模式都要带上，否则主进程那边（quests 是整体替换）会把另外两个模式的存档抹掉
  assert.match(save, /const byMode = serializeByMode\(quest\.byMode\)/, 'saveQuestCfg 没把三个模式的进度写进配置');
  for (const k of ['lineAutoHide:', 'lineSingle:']) {
    assert.ok(save.includes(k), `saveQuestCfg 没有保存 ${k}`);
  }
  // 初始化时要读回来（三个模式各一份）
  assert.match(js, /quest\.byMode = loadProgressByMode\(cfg\)/, 'initQuests 没有读回进度');
  assert.match(js, /qlInit\(\)/, 'initQuests 没有初始化任务线弹窗');
});

test('「手动完成」是唯一入口：任务行「详情」下方 / 任务线两处都走同一个函数', () => {
  // 统一的写入口：别名 id 也能落到同一个环节上，手动改过的不再被自动推断勾回来
  assert.match(js, /function qlStepOf\(/, '缺 qlStepOf（别名 id 找不到所属环节）');
  assert.match(js, /function qlIsDone\(/, '缺 qlIsDone');
  assert.match(js, /function qlSetTaskDone\(/, '缺 qlSetTaskDone');
  const setDone = js.slice(js.indexOf('function qlSetTaskDone'), js.indexOf('function renderQuestLines'));
  assert.match(setDone, /questLine\.skip\.add/, '手动取消时没进 skip 黑名单（会被自动推断勾回来）');

  // 位置是用户明确指定的：任务行右上角「详情」按钮**下方**，不在详情卡内部、
  // 也不在展开明细底部（那样一展开就掉到整块的最右下角）。
  const rowActions = js.slice(js.indexOf("actions.className = 'quest-row-actions'"), js.indexOf('row.appendChild(main)'));
  assert.match(rowActions, /actions\.appendChild\(detailBtn\)/, '任务行右侧没有「详情」按钮');
  assert.match(rowActions, /actions\.appendChild\(doneBtn\)/, '任务行「详情」下方没有「完成」按钮');
  assert.ok(
    rowActions.indexOf('detailBtn') < rowActions.indexOf('doneBtn'),
    '「完成」必须在「详情」之后 append（先详情后完成 = 完成在下方）',
  );
  // 「完成」的三个旧位置必须撤掉，否则同一件事有三个按钮
  assert.ok(!js.includes('qc-mark-done'), '详情卡里还留着「标记已完成」按钮');
  assert.ok(!js.includes('quest-done-btn'), '展开明细底部还留着「标记已完成」按钮');
  // 展开明细底部那块操作区只允许放「不想做/失败」，不许再塞一个「完成」
  const detailActs = js.slice(js.indexOf("acts.className = 'quest-detail-actions'"), js.indexOf('return wrap;'));
  assert.ok(detailActs.length > 0, '展开明细底部没有操作区（「不想做/失败」没地方放）');
  assert.ok(!detailActs.includes('qlSetTaskDone('), '展开明细底部又塞了一个「完成」按钮');
  assert.match(detailActs, /qlSetTaskIgnored\(/, '展开明细底部没有「不想做/失败」按钮');
  // 任务线弹窗：每环右侧 + 整条线
  assert.match(js, /data-toggle-done/, '任务线每环没有「完成」按钮');
  assert.match(js, /data-toggle-line/, '任务线没有整条「全部完成」按钮');
  assert.ok(!js.includes("data-hide="), '任务线里还在渲染「隐藏」按钮');

  // 样式：竖排让两颗按钮上下排，父级 flex-start 保证展开后仍钉在右上角
  assert.match(css, /\.quest-row-actions\s*\{[^}]*flex-direction:\s*column/, '任务行右侧没有竖排（完成按钮不会在详情下方）');
  for (const cls of ['.ql-done-btn', '.quest-row-done']) {
    assert.ok(css.includes(cls), `map.css 缺少 ${cls}`);
  }
  assert.ok(!css.includes('.info-actions button.info-done'), '详情卡按钮的样式没删');
});

test('任务完成时前置一起标：顺序线 + requires 闭包两条线索都要走，且要一路爬到不动点', () => {
  assert.match(js, /import \{[^}]*prereqClosure[^}]*\} from '\.\/common\/quest-graph\.js'/,
    'map.js 没引入 prereqClosure（把"前面有哪些任务"算成传递闭包的纯函数）');
  assert.match(js, /function qlMarkPrereqs\(/, '缺 qlMarkPrereqs');

  const body = js.slice(js.indexOf('function qlMarkPrereqs'), js.indexOf('function renderQuestLines'));
  assert.match(body, /prereqClosure\(lines, graph, \[taskId\]\)/, 'qlMarkPrereqs 没用 prereqClosure 算前置闭包');
  // 用户 2026-11-13 改口："出于好奇点完成，前置化学品-4 不起效果……完成一个后置就应该算成功"。
  // 点了后续的「完成」，前置按定义必然做完 —— 手动撤销（skip）不该再压住这一次明确的完成动作；
  // 旧撤销仍然管着"自动推断"那条路（qlSetTaskDone 里 want=true 会顺手把 skip 清掉）。
  assert.ok(!body.includes('questLine.skip.has'), '前置连带仍被旧的 skip 黑名单挡住');
  assert.match(body, /questLine\.done\.has/, '已经完成的环节还在重复写盘');
  assert.match(body, /cascade: false/, '循环里调用没关 cascade（会自己调自己）');

  // 连带必须挂在 qlSetTaskDone 上，这样"所有任务"都成立（用户要求），
  // 而不是靠每个按钮各自记得先调一次
  const setDone = js.slice(js.indexOf('function qlSetTaskDone'), js.indexOf('function qlMarkPrereqs'));
  assert.match(setDone, /if \(want && cascade\) qlMarkPrereqs\(taskId\)/, 'qlSetTaskDone 没有统一连带前置');
  assert.match(setDone, /cascade = true/, 'qlSetTaskDone 的 cascade 默认值不是 true');

  // 任务行那颗「完成」要数量用来提示，所以自己先算一遍（qlSetTaskDone 里那次就是幂等的空转）
  assert.match(js, /const before = want \? qlMarkPrereqs\(task\.id\) : 0/, '任务行「完成」没算连带环数');
  // 任务线里的两个入口不再手动调（已经在 qlSetTaskDone 里统一做了，别重复）
  assert.ok(!js.includes('qlMarkBefore'), '还留着旧的 qlMarkBefore（应该统一叫 qlMarkPrereqs）');
});

test('「不想做/失败」：展开明细左下角一颗，点了取消勾选 + 隐藏，筛选里能看回来', () => {
  // 写入口：和 done 完全独立的集合（不参与自动推断），但会顺手取消勾选
  assert.match(js, /function qlSetTaskIgnored\(/, '缺 qlSetTaskIgnored');
  const body = js.slice(js.indexOf('function qlSetTaskIgnored'), js.indexOf('function qlSetTaskDone'));
  assert.match(body, /questLine\.ignored\.add/, '标「不想做/失败」没写进 ignored 集合');
  assert.match(body, /questLine\.ignored\.delete/, '撤销「不想做/失败」没从 ignored 删掉');
  // 只许**读** done（连带时跳过已完成的后置），不许写 —— "已完成"是另一套语义
  assert.ok(!/questLine\.done\.(add|delete)/.test(body), '「不想做/失败」不该动 done（那是"已完成"的语义）');
  assert.ok(!/questLine\.skip/.test(body), '「不想做/失败」不该动 doneSkip（那是挡住自动推断的）');
  // 用户要求：点「不想做/失败」那一刻自动取消勾选（地图上不再画它、也不再算进「本图要带」）
  assert.match(body, /quest\.checked\.delete\(id\)/, '标「不想做/失败」没有取消勾选');
  // 只在那一下取消：撤销「不想做/失败」时不许把勾选加回来（用户说"后面可以再次勾选"，得他自己勾）
  const undoBranch = body.slice(body.indexOf('} else {'));
  assert.ok(!/quest\.checked\.add/.test(undoBranch), '撤销「不想做/失败」不该自动把勾选加回来');

  // 存盘 / 读回 / 主进程默认配置（进度按模式分开存，见 renderer/common/quest-progress.js）
  assert.match(js, /const byMode = serializeByMode\(quest\.byMode\)/, 'saveQuestCfg 没保存按模式分开的进度');
  assert.match(js, /showIgnored: Boolean\(quest\.ui\.showIgnored\)/, 'saveQuestCfg 没保存 showIgnored');
  assert.match(js, /questLine\.ignored = p\.ignored/, 'applyQuestProgress 没读回 ignored');
  assert.match(main, /byMode: \{[\s\S]{0,400}?ignored: \[\]/, '主进程默认配置里没有 byMode[*].ignored');
  assert.match(main, /showIgnored: false/, '主进程默认配置里没有 showIgnored');

  // 筛选按钮（查看/撤销那份清单的唯一入口，必须留着）
  assert.match(html, /id="qc-ignored"/, '筛选栏没有「不想做/失败」开关');
  assert.match(js, /chip\('#qc-ignored', 'showIgnored'\)/, '「不想做/失败」开关没接上 showIgnored');
  // 但任务行上不再挂「不想做/失败」角标：连带标了后置任务之后，一屏几十个角标纯属噪音（用户要求）
  assert.ok(!js.includes('qbadge ignored'), '任务行上还挂着「不想做/失败」角标');
  assert.ok(!css.includes('.qbadge.ignored'), 'map.css 里还留着「不想做/失败」角标的样式');
  assert.match(css, /\.quest-ignore-btn/, 'map.css 缺少 .quest-ignore-btn');
  // 左下角：容器必须左对齐（不是居中/右对齐）
  assert.match(css, /\.quest-detail-actions\s*\{[^}]*justify-content:\s*flex-start/, '展开明细底部不是左对齐');
});

test('勾选只有一个写入口：勾上时顺手摘掉「不想做/失败」，两条路不会互相打脸', () => {
  assert.match(js, /function setQuestChecked\(/, '缺 setQuestChecked（勾选的唯一写入口）');
  const body = js.slice(js.indexOf('function setQuestChecked'), js.indexOf('function setQuestPanelOpen'));
  assert.match(body, /quest\.checked\.add/, 'setQuestChecked 没写 checked');
  assert.match(body, /questLine\.ignored\.delete\(id\)/, '勾上任务时没把「不想做/失败」摘掉（会变成"已勾但列表里看不见"）');

  // 三处勾选入口都必须走它，不许再各自 quest.checked.add/delete
  for (const [label, re] of [
    ['信息卡的勾选按钮', /setQuestChecked\(task\.id, !quest\.checked\.has\(task\.id\)\)/],
    ['任务行的勾选框', /setQuestChecked\(task\.id, box\.checked\)/],
    ['截图识别的批量勾选', /setQuestChecked\(m\.id, true\)/],
  ]) {
    assert.match(js, re, `${label} 没走 setQuestChecked`);
  }
});

test('点「已完成」放烟花：只有"变成已完成"才放，撤销和批量中间态不放', () => {
  const fw = read('renderer/common/fireworks.js');
  assert.match(js, /from '\.\/common\/fireworks\.js'/, 'map.js 没引入 fireworks');
  assert.match(js, /burstFireworks\(at\.x, at\.y\)/, 'qlSetTaskDone 里没在点击位置放烟花');
  // 撤销不该放：只认 want === true
  const setDone = js.slice(js.indexOf('function qlSetTaskDone'), js.indexOf('function renderQuestLines'));
  assert.match(setDone, /if \(want && at\)/, '撤销时也会放烟花（应该只在标记完成时放）');
  // 批量改（silent）必须提前返回，否则整条线十几环会连放十几朵
  assert.match(setDone, /if \(silent\) return true;[\s\S]*burstFireworks/, 'silent 批量改的路径没拦住烟花');

  // 画布本身：不吃鼠标事件、跟着弹窗换宿主（dialog 是 top layer，挂 body 上看不见）
  assert.match(fw, /pointer-events/, '没有 pointer-events: none 的话画布会挡住整个界面');
  assert.match(fw, /querySelector\('dialog\[open\]'\)/, '没处理 dialog top layer（画布会被压在弹窗下面）');
  assert.match(fw, /prefers-reduced-motion/, '没尊重系统的「减少动态效果」');
  assert.match(css, /\.fx-fireworks/, 'map.css 缺少 .fx-fireworks');
});

test('「不想做/失败」往后连带：后置任务一起标上，已完成/已标的跳过', () => {
  assert.match(js, /import \{[^}]*stepsAfter[^}]*\} from '\.\/common\/quest-lines\.js'/, 'map.js 没引入 stepsAfter');
  assert.match(js, /import \{[^}]*successorClosure[^}]*\} from '\.\/common\/quest-graph\.js'/, 'map.js 没引入 successorClosure');
  assert.match(js, /function qlDownstreamIds\(/, '缺 qlDownstreamIds');
  const body = js.slice(js.indexOf('function qlSetTaskIgnored'), js.indexOf('function qlSetTaskDone'));
  assert.match(body, /qlDownstreamIds\(taskId\)/, '标「不想做/失败」没有往后连带后置任务');
  assert.match(body, /questLine\.done\.has\(id\) \|\| questLine\.ignored\.has\(id\)/, '连带时没跳过已完成/已标的');
  // 两条线索都要走：只爬 requires 图会漏掉整条系列线（惩罚者 1→6 之间常常没有连线）
  const down = js.slice(js.indexOf('function qlDownstreamIds'), js.indexOf('function qlSetTaskIgnored'));
  assert.match(down, /stepsAfter\(hit\.line/, '连带没走顺序线');
  assert.match(down, /successorClosure\(graph/, '连带没走 requires 后置闭包');
});

test('任务行不再有「链N」角标（用户 2026-11-15："链x 不需要存在"）', () => {
  assert.ok(!/qbadge stage/.test(js), '任务行还在画「链N」角标');
  assert.ok(!/链\$\{task\.stage\}/.test(js), '任务行还在拼「链N」文案');
});

test('主进程默认配置里有任务线字段（OCR 需求过滤要用 quests.done）', () => {
  const i = main.indexOf('quests: {');
  const block = main.slice(i, main.indexOf('// 剧情面板', i));
  for (const k of ['done:', 'doneSkip:', 'lineExpanded:', 'lineAutoHide:', 'lineSingle:']) {
    assert.ok(block.includes(k), `main.js 默认 quests 配置里缺少 ${k}`);
  }
});

test('样式：任务线的类名都在（线 / 环节 / 进度条 / 标签）', () => {
  for (const cls of ['.ql-line', '.ql-line-head', '.ql-bar', '.ql-step', '.ql-check', '.ql-tag', '.ql-done-btn', '.ql-empty']) {
    assert.ok(css.includes(cls), `map.css 缺少 ${cls}`);
  }
  assert.match(css, /\.ql-line\.collapsed \.ql-steps \{ display: none; \}/, '收起状态下环节没有隐藏');
});

test('定位任务时，「已完成 / 不想做/失败」筛选必须双向跟随（否则定位普通任务会找不到）', () => {
  const start = js.indexOf('function focusQuest');
  assert.ok(start > 0, '缺 focusQuest');
  const body = js.slice(start, js.indexOf('\nfunction ', start + 10));
  // 无条件赋值：目标不是已完成 -> showDone 必须被关掉（以前只在 true 时打开，切不回来）
  assert.match(body, /quest\.ui\.showDone = isDone/, 'focusQuest 没有按目标状态同步「已完成」筛选');
  assert.match(body, /quest\.ui\.showIgnored = isIgnored/, 'focusQuest 没有按目标状态同步「不想做/失败」筛选');
  assert.match(body, /#qc-done'\)\.classList\.toggle\('active', isDone\)/, '筛选按钮的高亮没跟着变');
  assert.match(body, /#qc-ignored'\)\.classList\.toggle\('active', isIgnored\)/, '「不想做/失败」按钮的高亮没跟着变');
  // 不能写成 `if (isDone && !showDone)` 那种单向打开
  assert.doesNotMatch(body, /if \(isDone && !quest\.ui\.showDone\)/, '还在用单向打开的老写法');
});

test('连线图：节点左侧有勾选框，点节点会自动定位到任务栏', () => {
  const graph = js.slice(js.indexOf('function renderQuestGraph'), js.indexOf('function qlPlaceWindow'));
  assert.match(graph, /class="qg-check"/, '节点上没有勾选框');
  assert.match(graph, /data-check="\$\{escapeHtml\(n\.id\)\}"/, '勾选框没绑任务 id');
  // 勾选框的 change 走事件委托（挂在 canvas 上），不再给每颗节点单独绑 ——
  // 单步任务打开时 556 颗 × 2 个监听，光绑就十几毫秒（用户："单步任务点开是卡的"）
  assert.match(graph, /canvas\.addEventListener\('change'[\s\S]*?closest\('\.qg-check input'\)/, '勾选框没接事件');
  assert.match(graph, /if \(e\.target\.closest\('\.qg-check'\)\) return;/, '点勾选框会误触发"选中节点"');
  assert.match(graph, /if \(!same\) focusQuest\(id, \{ fromLine: true \}\)/, '点节点没有自动定位到任务栏');
  assert.ok(css.includes('.qg-node .qg-check'), 'map.css 缺少节点勾选框样式');
});

test('任务左侧的勾选框是「加进任务栏」，不是「已完成」', () => {
  const list = js.slice(js.indexOf('function renderQuestLines'), js.indexOf('function renderQuestGraph'));
  // 列表：勾选框绑 quest.checked（active），不是 questLine.done
  assert.match(list, /const checked = ids\.some\(\(id\) => quest\.checked\.has\(id\)\)/, '列表没有读 quest.checked');
  assert.match(list, /data-check="\$\{escapeHtml\(t\.id\)\}"\$\{checked \? ' checked' : ''\}/, '列表勾选框绑的不是"加进任务栏"的状态');
  assert.doesNotMatch(list, /data-done="\$\{escapeHtml\(t\.id\)\}"\$\{done/, '列表勾选框还在绑「已完成」');
  assert.match(list, /qlSetTaskChecked\(id, cb\.checked\)/, '勾选框没有走 setQuestChecked 的写入口');
  // 连线图同理
  const graph = js.slice(js.indexOf('function renderQuestGraph'), js.indexOf('function qlPlaceWindow'));
  assert.match(graph, /data-check="\$\{escapeHtml\(n\.id\)\}"\$\{active \? ' checked' : ''\}/, '连线图勾选框绑的不是 quest.checked');
  assert.match(graph, /qlSetTaskChecked\(id, box\.checked\)/, '连线图勾选框没有走 setQuestChecked');
  // 写入口本身：走 setQuestChecked + 刷新 + 存盘 + 推断
  assert.match(js, /function qlSetTaskChecked\(taskId, on\) \{[\s\S]*?setQuestChecked\(taskId, on\)/, 'qlSetTaskChecked 没走唯一写入口');
  assert.match(js, /function qlSetTaskChecked\(taskId, on\) \{[\s\S]*?qlScheduleSync\(\)/, '勾上之后没有推断前面几环已完成');
  // 「完成」仍然只走 qlSetTaskDone（两套状态不能串）
  assert.match(list, /data-toggle-done="\$\{escapeHtml\(t\.id\)\}"/, '「完成」按钮丢了');
});

test('连线图缩放：默认 100%，没有「适应」按钮', () => {
  assert.match(js, /zoom: 1,\s+\/\/ 连线图缩放/, 'questLine.zoom 默认值不是 1（100%）');
  assert.doesNotMatch(js, /id="qg-fit"/, '「适应」按钮还在');
  assert.doesNotMatch(js, /#qg-fit/, '「适应」按钮的事件还挂着');
  // 不能再出现"0 = 自动适应"的语义
  assert.doesNotMatch(js, /questLine\.zoom = 0/, '还有地方把缩放重置成"自动适应"');
});

test('每环右下角那排：「不想做/失败」在左、「完成」在右，一起钉在右下角', () => {
  // 2026-11-11 起右下角是**两颗**（用户要求："任务线'完成'左侧加一个小的'不想做/失败'"），
  // 所以定位从「完成」按钮本身挪到了包住它俩的 .ql-step-actions 上 ——
  // 两颗各自绝对定位的话，第一颗的 right 得写死「完成」↔「取消」的宽度差，一改文案就重叠。
  assert.match(css, /\.ql-step-actions \{[^}]*position: absolute;[^}]*right: 6px;[^}]*bottom: 5px;/, '按钮组没有钉在行右下角');
  assert.match(css, /\.ql-step-actions \{[^}]*display: flex;/, '按钮组不是 flex（两颗排不开会重叠）');
  assert.match(css, /\.ql-step \.ql-done-btn \{[^}]*position: static;/, '「完成」不该再自己绝对定位（交给 .ql-step-actions）');
  assert.match(css, /\.ql-step \.ql-done-btn \{[^}]*font-weight: 700;/, '「完成」按钮没有加粗放大');
  assert.match(css, /\.ql-step \.ql-done-btn \{[^}]*background: #22c55e;/, '「完成」按钮不是实心配色');
  assert.match(css, /\.ql-step \.ql-done-btn\.on \{/, '「撤销」态没有单独样式');
  // 「不想做/失败」在任务线里要更小一档（它不该和「完成」抢注意力）
  assert.match(css, /\.ql-step \.quest-ignore-btn \{[^}]*font-size: 10px;/, '「不想做/失败」没有缩到小号');
  // 名称占完整行，动作在底部独占36px，长名称不再被固定152px的右留白截断。
  assert.match(css, /\.ql-step \{[^}]*padding: 8px 8px 36px 8px;/, '行没有给底部动作保留独立空间');
  assert.match(css, /\.ql-step-name \{[^}]*white-space: normal/, '长任务名应该能换行');
  // 模板顺序：不想做/失败 在 完成 左边（DOM 顺序 = 视觉顺序，flex 不改方向）
  const tpl = js.slice(js.indexOf('ql-step-actions'), js.indexOf('</span>\n      </div>`', js.indexOf('ql-step-actions')));
  assert.ok(tpl.indexOf('data-toggle-ignore') < tpl.indexOf('data-toggle-done'), '「不想做/失败」没有排在「完成」左边');
});

test('旧任务线排版：三层工具栏、独立动作行和只移动视口的目录', () => {
  assert.match(html, /class="ql-filters"/, '显示开关应有独立工具区');
  assert.match(css, /\.ql-head \{[^}]*display: grid/);
  assert.match(js, /class="ql-step-body"/);
  assert.match(js, /class="ql-step-tags"/);
  assert.match(js, /class="qg-sel-name"/);
  assert.match(js, /class="qg-sel-actions"/);
  // 用户 2026-11-13："把「跳到任务线」「回到选中」的功能删除" —— 两个控件都不能再回来
  assert.ok(!js.includes('id="qg-nav"'), '「跳到任务线」目录又加回来了');
  assert.ok(!js.includes('id="qg-recenter"'), '「回到选中」按钮又加回来了');
  assert.ok(!js.includes('q.nav'), '目录数据（q.nav）还在构建');
  assert.doesNotMatch(js, /width:\$\{TITLE_W - 10\}/, '标题不应再次扣掉10px可读宽度');
  const focus = js.slice(js.indexOf('function qgApplyFocus'), js.indexOf('function qgApplyZoom'));
  const svgAt = focus.indexOf("const svg = canvas.querySelector('.qg-svg')");
  assert.ok(focus.indexOf('for (const e of lineEdges)', svgAt) < focus.indexOf('for (const e of onEdges)', svgAt), '亮红直连边应最后叠放');
});

test('「隐藏已完成」按钮：两个视图都要生效（列表收环节 + 连线图摘节点）', () => {
  // 按钮本身：开关式，亮着 = 正在隐藏
  assert.match(js, /const hideDoneBtn = \$\('#ql-hidedone'\)/, '没有绑定「隐藏已完成」按钮');
  assert.match(js, /questLine\.autoHide = !questLine\.autoHide/, '按钮没有切换状态');
  assert.match(js, /function qlSyncHideDoneBtn\(/, '缺 qlSyncHideDoneBtn（按钮亮灭）');
  assert.match(js, /btn\.classList\.toggle\('active', on\)/, '按钮没有高亮态');
  assert.ok(css.includes('#ql-hidedone.active'), 'map.css 缺少 #ql-hidedone.active');
  // 列表：已完成的环节 / 整条线要收起来
  const list = js.slice(js.indexOf('function renderQuestLines'), js.indexOf('function renderQuestGraph'));
  assert.match(list, /if \(allDone && questLine\.autoHide\)/, '整条完成的线没有收起');
  // 刚点完成的那批先留 2 秒（让用户看见前置确实标上了），之后再按开关收起
  assert.match(list, /if \(done && questLine\.autoHide && !\(questLine\.justDone/, '已完成的环节没有收起（或没保留刚完成的）');
  // 连线图：以前完全不看这个开关（勾选框怎么点图都不变，用户报的"不起效"）
  const graph = js.slice(js.indexOf('function renderQuestGraph'), js.indexOf('function qlPlaceWindow'));
  assert.match(graph, /const hideDone = questLine\.autoHide !== false;/, '连线图没有读「隐藏已完成」');
  // 刚点完成的那批先留 2 秒（让用户看见前置确实标上了），之后再摘
  assert.match(graph, /picked\.ids\]\.filter\(\(id\) => !questLine\.done\.has\(id\) \|\| \(freshDone/, '连线图没有摘掉已完成的节点（或没保留刚完成的）');
  assert.match(graph, /这些任务都标成「已完成」了/, '全被隐藏时没有给出解释');
});

test('列表不能被压成细缝：.ql-list 的网格行要按内容撑开（grid-auto-rows: max-content）', () => {
  // 踩过的坑：.ql-list 是 flex 子项、高度被外层压成定值，75 条线的内容远超这个高度，
  // 默认的 auto 行会被压扁到只剩边框（每行 2px），行头再被 .ql-line 的 overflow:hidden 裁掉
  // —— 整个列表只剩一排细缝，用户看到的就是"列表非常窄，看不见"。
  const rule = css.slice(css.indexOf('.ql-list {'), css.indexOf('.ql-list.hidden'));
  assert.match(rule, /grid-auto-rows:\s*max-content/, '.ql-list 少了 grid-auto-rows: max-content，行会被压扁');
  assert.match(rule, /overflow:\s*auto/, '列表还得能滚');
  assert.match(rule, /align-content:\s*start/, '行少时不能把卡片撑高');
  // .ql-line 靠 overflow:hidden 裁圆角，行高被压扁时正是它把行头裁没的
  assert.match(css, /\.ql-line \{[^}]*overflow: hidden/, '.ql-line 的圆角裁切还在（行高正常时没问题）');
});

test('连线图的「已完成」是右下角大按钮，不是勾选框', () => {
  const graph = js.slice(js.indexOf('function renderQuestGraph'), js.indexOf('function qlPlaceWindow'));
  assert.match(graph, /id="qg-done" class="ql-done-btn/, '选中面板里的「已完成」应该是 ql-done-btn 按钮');
  assert.ok(!/id="qg-done"[^>]*type="checkbox"/.test(graph), '不能再用勾选框');
  assert.ok(!graph.includes('input type="checkbox" id="qg-done"'), '不能再用勾选框');
  // 点它 = 切换完成态（不是读 checked）
  assert.match(graph, /const on = !questLine\.done\.has\(id\)/, '按钮没有按当前状态取反');
  assert.match(graph, /doneBox\.addEventListener\('click'/, '按钮要挂 click，不是 change');
  // 样式：和列表那颗一个模样
  const btnRule = css.slice(css.indexOf('.qg-bar .qg-sel .ql-done-btn {'), css.indexOf('.qg-bar .qg-sel .ql-done-btn:hover'));
  assert.match(btnRule, /margin-left:\s*auto/, '按钮要推到面板最右边');
  assert.match(btnRule, /background:\s*#22c55e/, '实心绿');
  assert.match(btnRule, /font-weight:\s*700/, '字要粗');
  assert.match(css, /\.qg-bar \.qg-sel \.ql-done-btn\.on/, '撤销态样式要在');
});

test('商人等级：Lv0 一律不标（灯塔商人没有等级）', () => {
  // 用户原话（2026-11-11）："灯塔守望者，改成灯塔商人，如果是lv0，则不标"。
  // 两处会写等级：任务详情卡那一行、列表行的 Lv 角标。0 级不是"0 级解锁"，
  // 是"这个商人没有等级"，写出来只会让人以为要 0 级（其实是无意义信息）。
  assert.ok(!js.includes('Lv${task.level || 0}'), '还有地方把 level=0 写成「Lv0」');
  assert.match(js, /task\.level > 0 \? ` · Lv\$\{task\.level\}` : ''/, '详情卡没跳过 Lv0');
  assert.match(js, /\$\{task\.level > 0 \? `<span class="qbadge lv">Lv\$\{task\.level\}<\/span>` : ''\}/,
    '列表行的 Lv 角标没跳过 Lv0');
});

test('任务栏底部不再挂"本图没有位置"的常驻横幅', () => {
  // 用户原话（2026-11-11）："把任务栏里面的『勾选的xx任务在这张图上没有位置  切到xxx
  // 另有xx个任务公开数据里没有坐标』去掉"。
  // 那条横幅是常驻的（勾了任何"位置在别的图"的任务就会出现），占掉列表的顶部空间，
  // 而同样的信息在**任务行角标**（位置在 XX / 无坐标）和**展开明细**里已经有了。
  // 只看代码、不看注释：map.js 里那段注释故意引用了用户原话（留个来龙去脉），
  // 直接对整个文件 includes 会被自己的注释绊倒。
  const jsCode = js.replace(/^\s*\/\/.*$/gm, '');
  assert.ok(!html.includes('quest-hint'), 'map.html 里还有 #quest-hint 节点');
  assert.ok(!jsCode.includes('quest-hint'), 'map.js 里还在往 #quest-hint 写东西');
  assert.ok(!css.includes('quest-hint'), 'map.css 里还留着 .quest-hint 样式');
  // 横幅那两句文案不能以别的方式回来
  assert.ok(!jsCode.includes('个任务在这张图上没有位置'), '横幅文案"…个任务在这张图上没有位置"还在');
  assert.ok(!jsCode.includes('公开数据里没有坐标'), '横幅文案"公开数据里没有坐标"还在');
  // 信息本身不能跟着一起丢：行上角标 + 明细里的切图按钮都得在
  assert.match(js, /class="qbadge elsewhere"/, '任务行的「位置在 XX」角标被误删了');
  assert.match(js, /'quest-obj quest-obj-none'/, '展开明细里"这张图没有位置"那一段被误删了');
  assert.match(js, /没有该任务的位置，可以切到：/, '明细里没写明可以切图');
});

test('任务线：主界面按钮叫「任务栏」、打开时禁用，冲突标记已移除，节点字号统一', () => {
  // 用户 2026-11-13："让打开任务线的时候，主界面的"任务"按钮不可用，顺便把按钮名字改成"任务栏""
  assert.match(html, /id="btn-quests"[^>]*>任务栏</, '主界面按钮文案应该是「任务栏」');
  assert.match(js, /const qBtn = \$\('#btn-quests'\);\s*\n\s*if \(qBtn\) qBtn\.disabled = true;/, '打开任务线没有禁用「任务栏」按钮');
  assert.match(js, /if \(qBtn\) qBtn\.disabled = false;/, '关闭任务线没有恢复「任务栏」按钮');
  assert.match(js, /addEventListener\('close'/, 'dialog 被别的路径关掉时没有兜底恢复按钮');

  // 用户："冲突任务标记都是错误的，去了" —— 节点不再打 conflict、title 不再写互斥
  assert.ok(!js.includes("cls.push('conflict')"), '互斥标记又被加回来了');
  assert.ok(!js.includes('互斥（完成一个'), '节点 title 还在写互斥文案');

  // 用户："字体有大有小，很怪" —— 节点正文/后缀/外置标题收进同一档
  assert.match(css, /\.qg-node \.qg-main \{[^}]*font-size: 15\.5px/, '节点正文字号不统一');
  assert.match(css, /\.qg-main\.solo \{[^}]*font-size: 15\.5px/, '外置标题后的后缀字号没收回来');
  assert.match(css, /\.qg-main\.num \{[^}]*font-size: 18px/, '数字后缀字号没收回来');
  assert.match(css, /\.qg-line-title \{[^}]*font-size: 20px/, '系列标题字号没收回来');
});

test('任务线：没勾选任务时默认不铺全部连线任务，孤立节点只在所属线已上屏时保留', () => {
  // 用户 2026-11-13："逐光而行这种，是aaa-xxx，没勾选看全部，也没选中还是会出现"
  assert.match(js, /!questLine\.scopeAll && !questLine\.query && quest\.checked\.size === 0/, '默认空态判断丢了');
  assert.match(js, /任务栏里还没有勾选任务/, '空态没说明要先勾任务');
  assert.match(js, /lineOnCanvas/, '孤立节点没有按「所属线是否已经在图上」过滤');
  assert.ok(!/new Set\(\[\.\.\.isoAll\]\.filter\(\(id\) => lineMember\.has\(id\)\)\)/.test(js),
    '又回到"只要属于线就无条件塞进图里"');
  // 「看全部 / 只看进行中」必须始终在，否则默认空态里没有出口
  assert.match(js, /id="qg-scope"/, '「看全部」按钮不见了');
});
