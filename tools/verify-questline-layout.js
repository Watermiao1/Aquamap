#!/usr/bin/env node
'use strict';

// 真旧入口副本验收：不能让旧主进程的后台更新触碰原始数据，也不改用户日常存档。
const fs = require('fs'), path = require('path'), crypto = require('crypto');
const { createReport, makeProfile } = require('./lib/suite');
const { launchReady } = require('./lib/spawn-electron');
const { evaluate, waitFor, cdp } = require('./lib/cdp');
const { nextFreePort } = require('./verify-all');
const ROOT = path.join(__dirname, '..');
const report = createReport('旧任务线排版：分层工具栏 / 长名称 / 紧凑分组 / 字号统一');
const protectedFiles = ['main.js', 'preload.js', 'renderer/common/quest-lines.js', 'renderer/common/quest-progress.js', 'data/quests-dump.json', 'data/quests-overlay.json', 'data/quest-requires.json', 'data/quest-conflicts.json', 'package.json', 'package-lock.json'];
const hash = () => crypto.createHash('sha256').update(protectedFiles.map(f => f + ':' + crypto.createHash('sha256').update(fs.readFileSync(path.join(ROOT, f))).digest('hex')).join('\n')).digest('hex');
function copyApp(prof) {
  const appPath = prof.path('isolated-app'); fs.mkdirSync(appPath);
  for (const f of ['main.js', 'preload.js', 'package.json']) fs.copyFileSync(path.join(ROOT, f), path.join(appPath, f));
  const tree = (from, to) => {
    fs.mkdirSync(to);
    for (const e of fs.readdirSync(from, { withFileTypes: true })) {
      if (e.isDirectory()) tree(path.join(from, e.name), path.join(to, e.name));
      else if (e.isFile() && /\.(js|css|html)$/.test(e.name)) fs.copyFileSync(path.join(from, e.name), path.join(to, e.name));
    }
  };
  tree(path.join(ROOT, 'src'), path.join(appPath, 'src')); tree(path.join(ROOT, 'renderer'), path.join(appPath, 'renderer'));
  fs.mkdirSync(path.join(appPath, 'server')); fs.copyFileSync(path.join(ROOT, 'server/protocol.js'), path.join(appPath, 'server/protocol.js'));
  fs.mkdirSync(path.join(appPath, 'data'));
  for (const f of fs.readdirSync(path.join(ROOT, 'data'))) if (f.endsWith('.json')) fs.copyFileSync(path.join(ROOT, 'data', f), path.join(appPath, 'data', f));
  return appPath;
}
async function main() {
  const baseline = hash(), prof = makeProfile('takov-questline-layout-'); let app;
  try {
    const appPath = copyApp(prof), arg = process.argv.find(x => x.startsWith('--port='));
    const port = await nextFreePort(Number(arg ? arg.split('=')[1] : 9432));
    const env = { ...process.env, NODE_PATH: path.join(ROOT, 'node_modules') }; delete env.ELECTRON_RUN_AS_NODE; delete env.NODE_OPTIONS;
    const launch = await launchReady({ appPath, cwd: ROOT, port, userData: prof.userData, env, logFile: prof.path('electron.log'), match: t => t.url.endsWith('/map.html'), timeoutMs: 40000 });
    app = launch.app; const ws = launch.target.webSocketDebuggerUrl, ev = expr => evaluate(ws, expr);
    report.check('真实旧主界面以静默隔离副本启动', true, launch.degraded ? '受限宿主让步参数' : '发布同款参数');
    // CDP 目标出现不等于页面初始化完成；等真实入口和旧模型就绪再点，避免加载竞态误报。
    if (!await waitFor(() => ev(`!!window.api && !!window.__questLine && !!document.getElementById('questline-open')`), 15000)) throw new Error('旧任务线入口初始化超时');
    await ev(`document.getElementById('questline-open').click()`);
    await waitFor(() => ev(`document.querySelectorAll('.ql-line').length>0 || document.querySelectorAll('.qg-node').length>0`), 15000);
    await ev(`document.getElementById('ql-view-list').click();document.querySelector('.ql-line-head').click()`);
    report.check('原列表视图和展开任务仍正常', await waitFor(() => ev(`document.querySelectorAll('.ql-line:not(.collapsed) .ql-step').length>0`), 8000));
    const list = await ev(`(() => { const rows=[...document.querySelectorAll('.ql-line:not(.collapsed) .ql-step')];let bad=0;for(const row of rows){const body=row.querySelector('.ql-step-body').getBoundingClientRect(), act=row.querySelector('.ql-step-actions').getBoundingClientRect();if(body.bottom>act.top+1)bad++;}const n=rows[0].querySelector('.ql-step-name');return {rows:rows.length,bad,wrap:getComputedStyle(n).whiteSpace,nameSize:getComputedStyle(n).fontSize,scroll:document.getElementById('ql-list').scrollHeight>document.getElementById('ql-list').clientHeight};})()`);
    report.check('名称完整换行、标签独立且不压到右下动作', list.rows > 0 && list.bad === 0 && list.wrap === 'normal' && list.nameSize === '14px', JSON.stringify(list));
    const beforeLong = await ev(`(() => {const row=document.querySelector('.ql-line:not(.collapsed) .ql-step'),name=row.querySelector('.ql-step-name');name.textContent='长任务名称排版测试：枪匠大师与猎人之路的多个目标说明，不应挤进右下角的完成和不想做/失败按钮下面'.repeat(3);const n=name.getBoundingClientRect(),a=row.querySelector('.ql-step-actions').getBoundingClientRect();return {height:n.height,bottom:n.bottom,actionTop:a.top,width:n.width,clip:name.scrollHeight>name.clientHeight+1};})()`);
    report.check('超长名称按内容增高，无省略和动作重叠', beforeLong.height > 40 && beforeLong.bottom <= beforeLong.actionTop && !beforeLong.clip, JSON.stringify(beforeLong));
    await ev(`document.getElementById('ql-view-graph').click()`);
    const emptyDefault = await ev(`({nodes:document.querySelectorAll('.qg-node').length,hint:document.getElementById('qg-canvas').textContent,scope:!!document.getElementById('qg-scope')})`);
    report.check('没勾选任务时默认不铺全部连线任务，并给出「看全部」入口', emptyDefault.nodes === 0 && emptyDefault.hint.includes('看全部') && emptyDefault.scope, JSON.stringify(emptyDefault));
    const emptyBox = await ev(`(() => {const e=document.querySelector('#qg-canvas .ql-empty'),r=e.getBoundingClientRect();return {w:r.width,h:r.height};})()`);
    report.check('空态提示正常横排（不再一字一排）', emptyBox.w > 240 && emptyBox.h < 160, JSON.stringify(emptyBox));
    await ev(`document.getElementById('qg-scope').click()`);
    report.check('旧连线图仍完整绘制', await waitFor(() => ev(`document.querySelectorAll('.qg-node').length>100 && !!document.getElementById('qg-bar')`), 15000));
    const head = await ev(`(() => {const rect=el=>{const r=el.getBoundingClientRect();return {x:r.x,y:r.y,w:r.width,h:r.height,b:r.bottom};};return {title:rect(document.getElementById('ql-count')),h2:rect(document.querySelector('.ql-head h2')),dialog:rect(document.getElementById('questline-dialog')),views:rect(document.getElementById('ql-view-list')),search:rect(document.getElementById('ql-q')),close:rect(document.getElementById('ql-close')),nav:!!document.getElementById('qg-nav'),recenter:!!document.getElementById('qg-recenter')};})()`);
    report.check('标题统计、视图筛选、搜索三层分开，目录/回到选中已移除', head.title.b <= head.views.y && head.views.b <= head.search.y && !head.nav && !head.recenter, JSON.stringify(head));
    report.check('关闭键在左上、标题在它右边', head.close.x < head.h2.x && head.close.x - head.dialog.x < 24, JSON.stringify({ close: head.close, h2: head.h2, dialogX: head.dialog.x }));
    const layout = await ev(`(() => {const ns=[...document.querySelectorAll('.qg-node')].map(n=>({id:n.dataset.id,g:n.dataset.group,x:parseFloat(n.style.left),y:parseFloat(n.style.top),w:n.offsetWidth,h:n.offsetHeight,s:n.classList.contains('single')}));let overlap=0;for(let a=0;a<ns.length;a++)for(let b=a+1;b<ns.length;b++){const x=ns[a],y=ns[b];if(x.x<y.x+y.w&&x.x+x.w>y.x&&x.y<y.y+y.h&&x.y+x.h>y.y)overlap++;}const groups=new Map();for(const n of ns){if(n.s||!n.g)continue;const box=groups.get(n.g)||{top:Infinity,bottom:0};box.top=Math.min(box.top,n.y);box.bottom=Math.max(box.bottom,n.y+n.h);groups.set(n.g,box);}const gs=[...groups.values()].sort((a,b)=>a.top-b.top);const gaps=gs.slice(1).map((g,i)=>g.top-gs[i].bottom);let titleClash=0,titleClip=0;for(const t of document.querySelectorAll('.qg-line-title')){const b={x:parseFloat(t.style.left),y:parseFloat(t.style.top),w:t.offsetWidth,h:t.offsetHeight};if(t.scrollWidth>t.clientWidth+1)titleClip++;for(const n of ns)if(b.x<n.x+n.w&&b.x+b.w>n.x&&b.y<n.y+n.h&&b.y+b.h>n.y)titleClash++;}return {nodes:ns.length,edges:document.querySelectorAll('.qg-edge').length,groups:groups.size,overlap,titleClash,titleClip,minGap:Math.min(...gaps),maxGap:Math.max(...gaps),width:window.__questLine.qg.L.width,height:window.__questLine.qg.L.height};})()`);
    report.check('节点和外置标题无重叠', layout.overlap === 0 && layout.titleClash === 0, JSON.stringify(layout));
    report.check('分组横排独占且净距统一32px', layout.groups > 5 && layout.minGap === 32 && layout.maxGap === 32, `${layout.groups}组，间距 ${layout.minGap}–${layout.maxGap}px`);
    report.check('外置系列标题无额外10px截断', layout.titleClip === 0, `截断 ${layout.titleClip} 个`);
    const gunBlock = await ev(`(() => {const L=window.__questLine.qg.L;const ns=L.nodes.filter(n=>(n.group||'').startsWith('rest:枪匠'));const t=[...document.querySelectorAll('.qg-line-title')].find(el=>el.textContent.trim()==='枪匠');return {nodes:ns.length,top:ns.length?Math.min(...ns.map(n=>n.y)):null,minX:ns.length?Math.min(...ns.map(n=>n.x)):null,titleY:t?parseFloat(t.style.top):null,titleX:t?parseFloat(t.style.left):null,restGroups:[...new Set(L.nodes.filter(n=>(n.group||'').startsWith('rest:')).map(n=>n.group.slice(5)))].filter(g=>![...document.querySelectorAll('.qg-line-title')].some(el=>el.textContent.trim()===g))};})()`);
    report.check('枪匠标题贴在自己的横排块左上，不再跑到 HK MP5 旁，且所有横排块都有标题', gunBlock.nodes > 5 && gunBlock.titleY === gunBlock.top && gunBlock.titleX === gunBlock.minX - 180 && gunBlock.restGroups.length === 0, JSON.stringify(gunBlock));
    const typo = await ev(`(() => {const sizes=[...new Set([...document.querySelectorAll('.qg-node .qg-main')].map(n=>getComputedStyle(n).fontSize))].sort();const titles=[...document.querySelectorAll('.qg-line-title')].map(t=>parseFloat(getComputedStyle(t).fontSize));return {sizes,maxTitle:Math.max(...titles),conflict:document.querySelectorAll('.qg-node.conflict').length,rival:document.querySelectorAll('.qg-node[title*="互斥"]').length};})()`);
    report.check('节点字号统一，冲突标记已移除', typo.conflict === 0 && typo.rival === 0 && typo.sizes.every(s => s === '15.5px' || s === '18px') && typo.maxTitle <= 20, JSON.stringify(typo));
    const questBtn = await ev(`(() => {const b=document.getElementById('btn-quests');return {text:b.textContent.trim(),disabled:b.disabled};})()`);
    report.check('主界面按钮改名「任务栏」，任务线打开时不可用', questBtn.text === '任务栏' && questBtn.disabled === true, JSON.stringify(questBtn));
    const collectorPosition = () => ev(`(() => {const L=window.__questLine.qg.L,n=L.nodes.find(n=>n.name==='收藏家');if(!n)return {missing:true};const incoming=L.edges.filter(e=>e.to===n.id),seen=new Set([n.id]),pending=incoming.map(e=>e.from),upstream=[];while(pending.length){const id=pending.pop();if(seen.has(id))continue;seen.add(id);upstream.push(L.nodes.find(p=>p.id===id));for(const e of L.edges)if(e.to===id)pending.push(e.from);}const min=Math.min(...upstream.map(p=>p.y)),max=Math.max(...upstream.map(p=>p.y)),target=(min+max)/2;const el=document.querySelector('.qg-node[data-id="'+n.id+'"]');let overlaps=0;for(const p of L.nodes)if(p.id!==n.id&&p.x<n.x+150&&p.x+150>n.x&&p.y<n.y+56&&p.y+56>n.y)overlaps++;return {name:n.name,parents:incoming.length,y:n.y,target,delta:Math.abs(n.y-target),domY:parseFloat(el.style.top),overlaps,arrows:incoming.every(e=>e.y2===n.y+28),rightOfAll:incoming.every(e=>e.x1<=n.x)};})()`);
    const fullCollector = await collectorPosition();
    report.check('全量图收藏家居于接入任务线中间，五条前置完整且箭头同步', !fullCollector.missing && fullCollector.parents === 5 && fullCollector.delta === 0 && fullCollector.domY === fullCollector.y && fullCollector.overlaps === 0 && fullCollector.arrows && fullCollector.rightOfAll, JSON.stringify(fullCollector));
    const joins = await ev(`(() => {const L=window.__questLine.qg.L,pos=new Map(L.nodes.map(n=>[n.id,n])),incoming=new Map(),outgoing=new Map();for(const e of L.edges){if(!incoming.has(e.to))incoming.set(e.to,[]);incoming.get(e.to).push(e.from);if(!outgoing.has(e.from))outgoing.set(e.from,[]);outgoing.get(e.from).push(e.to);}return L.nodes.filter(n=>(incoming.get(n.id)||[]).length>1).map(n=>{const seen=new Set([n.id]),todo=[...incoming.get(n.id)],up=[];while(todo.length){const id=todo.pop();if(seen.has(id))continue;seen.add(id);up.push(pos.get(id));todo.push(...(incoming.get(id)||[]));}const top=Math.min(...up.map(p=>p.y)),bottom=Math.max(...up.map(p=>p.y)),target=(top+bottom)/2,moving=new Set([n.id]);let tail=n;while((outgoing.get(tail.id)||[]).length===1){const next=pos.get(outgoing.get(tail.id)[0]);if((incoming.get(next.id)||[]).length!==1||next.y!==n.y||next.x<=tail.x||next.group!==n.group)break;moving.add(next.id);tail=next;}const ms=[...moving].map(id=>pos.get(id)),obstacles=L.nodes.filter(p=>!moving.has(p.id)&&ms.some(m=>p.x<m.x+150&&p.x+150>m.x));const group=L.nodes.filter(p=>p.group===n.group),bandTop=Math.min(...group.map(p=>p.y)),bandBottom=Math.max(...group.map(p=>p.y));const options=[target,n.y,...obstacles.flatMap(p=>[p.y-64,p.y+64])].filter(y=>y>=bandTop&&y<=bandBottom&&obstacles.every(p=>y+64<=p.y||p.y+64<=y));const best=Math.min(...options.map(y=>Math.abs(y-target)));const el=document.querySelector('.qg-node[data-id="'+n.id+'"]');return {name:n.name,parents:incoming.get(n.id).length,continuation:(outgoing.get(n.id)||[]).length>0,y:n.y,target,delta:Math.abs(n.y-target),nearest:best,domY:parseFloat(el.style.top),arrows:L.edges.filter(e=>e.to===n.id||e.from===n.id).every(e=>e.to===n.id?e.y2===n.y+28:e.y1===n.y+28)};});})()`);
    report.check('所有类似多线汇合点（含中途汇合）居中或最近空位避让，箭头跟随', joins.length >= 8 && joins.some(n=>n.continuation) && joins.every(n=>n.delta===n.nearest && n.domY===n.y && n.arrows), JSON.stringify(joins));
    // 用户 2026-11-13："把「跳到任务线」「回到选中」的功能删除" —— 两个控件都不该再出现，
    // 打开任务线时的自动定位（qgRevealFocus）保留。
    const removedNav = await ev(`({nav:document.querySelectorAll('#qg-nav').length,recenter:document.querySelectorAll('#qg-recenter').length,barButtons:[...document.querySelectorAll('#qg-bar button')].map(b=>b.textContent.trim())})`);
    report.check('「跳到任务线」「回到选中」已从工具条移除', removedNav.nav === 0 && removedNav.recenter === 0 && !removedNav.barButtons.some(t => t === '回到选中'), JSON.stringify(removedNav));
    // 至少选中三环链的起点，必须同时出现暗红整线和亮红直连，不能用两环链空测层级。
    await ev(`(() => {const L=window.__questLine.qg.L;const node=L.nodes.find(n=>L.edges.some(e=>e.from===n.id && L.edges.some(next=>next.from===e.to)));if(!node)throw new Error('找不到三环链');document.querySelector('.qg-node[data-id="'+node.id+'"]').dispatchEvent(new MouseEvent('click',{bubbles:true}));})()`);
    const selection = await ev(`(() => {const bar=document.getElementById('qg-bar').getBoundingClientRect(),name=document.querySelector('.qg-sel-name').getBoundingClientRect(),act=document.querySelector('.qg-sel-actions').getBoundingClientRect();const edges=[...document.querySelectorAll('.qg-svg .qg-edge')];const firstOn=edges.findIndex(e=>e.classList.contains('on'));const lastOther=edges.reduce((n,e,i)=>e.classList.contains('line')&&!e.classList.contains('on')?i:n,-1);return {barH:bar.height,nameMid:(name.top+name.bottom)/2,actMid:(act.top+act.bottom)/2,firstOn,lastOther,focus:document.querySelectorAll('.qg-node.focus').length,lit:document.querySelectorAll('.qg-node.line').length};})()`);
    report.check('底栏只有一排，任务名和操作同一行，整线高亮保持', selection.barH <= 60 && Math.abs(selection.nameMid - selection.actMid) <= 8 && selection.focus === 1 && selection.lit > 1, JSON.stringify(selection));
    report.check('亮红直连边最后叠放，不被暗红整线遮盖', selection.firstOn >= 0 && selection.lastOther >= 0 && selection.firstOn > selection.lastOther, JSON.stringify(selection));
    const originalNode = await ev(`(() => {window.__layoutZoomNode=document.querySelector('.qg-node');document.getElementById('qg-in').click();return window.__layoutZoomNode===document.querySelector('.qg-node') && document.getElementById('qg-zoom').textContent==='120%';})()`);
    report.check('缩放仍只改transform，不重建节点', originalNode);
    const anchor = await ev(`(() => {
      const vp=document.getElementById('qg-viewport'), vr=vp.getBoundingClientRect();
      // 选一颗完整落在视口里的节点：锚点在视口外时滚动会被 clamp，测不出真实偏差
      const n=[...document.querySelectorAll('.qg-node')].find(el=>{const r=el.getBoundingClientRect();return r.x>vr.x+40&&r.right<vr.right-40&&r.y>vr.y+40&&r.bottom<vr.bottom-40;});
      if(!n) return {skip:true};
      const before=n.getBoundingClientRect(), mx=before.x+before.width/2, my=before.y+before.height/2;
      vp.dispatchEvent(new WheelEvent('wheel',{deltaY:-100,clientX:mx,clientY:my,bubbles:true,cancelable:true}));
      const after=n.getBoundingClientRect();
      return {dx:Math.abs((after.x+after.width/2)-mx),dy:Math.abs((after.y+after.height/2)-my),zoom:document.getElementById('qg-zoom').textContent};
    })()`);
    report.check('滚轮按鼠标位置缩放，指针下的节点不跑', !anchor.skip && anchor.dx < 6 && anchor.dy < 6 && anchor.zoom !== '120%', JSON.stringify(anchor));
    for (const width of [1280, 900, 700]) {
      await cdp(ws, [['Emulation.setDeviceMetricsOverride', { width, height: 900, deviceScaleFactor: 1, mobile: false }]]);
      await ev(`window.dispatchEvent(new Event('resize'))`);
      const narrow = await ev(`(() => {const d=document.getElementById('questline-dialog').getBoundingClientRect(),h=document.querySelector('.ql-head').getBoundingClientRect(),bar=document.getElementById('qg-bar');const ids=['ql-close','ql-q'];const bad=ids.filter(id=>{const r=document.getElementById(id).getBoundingClientRect();return r.x<d.x-1||r.right>d.right+1;});return {width:innerWidth,dialogWidth:d.width,bad,graphHeight:document.getElementById('qg-viewport').clientHeight,headHeight:h.height,barH:bar.getBoundingClientRect().height,barOverflow:bar.scrollWidth>bar.clientWidth+1};})()`);
      report.check(`${width}px视口下关键控件不溢出、画布仍可操作`, narrow.bad.length === 0 && narrow.graphHeight >= 200 && narrow.barH <= 60 && !narrow.barOverflow, JSON.stringify(narrow));
      await ev(`(() => {document.getElementById('ql-view-list').click();const line=document.querySelector('.ql-line');if(line.classList.contains('collapsed'))line.querySelector('.ql-line-head').click();})()`);
      const longList = await ev(`(() => {const row=document.querySelector('.ql-line:not(.collapsed) .ql-step'),name=row.querySelector('.ql-step-name');name.textContent='超长任务名称与多项目标说明，名字必须正常折行，不能与右下角操作按钮重叠。'.repeat(3);const n=name.getBoundingClientRect(),body=row.querySelector('.ql-step-body').getBoundingClientRect(),a=row.querySelector('.ql-step-actions').getBoundingClientRect(),r=row.getBoundingClientRect();return {height:n.height,overlap:body.bottom>a.top+1,overflow:a.right>r.right+1||a.left<r.left-1,clip:name.scrollHeight>name.clientHeight+1};})()`);
      report.check(`${width}px视口长名称不截断、不与操作重叠`, longList.height > 40 && !longList.overlap && !longList.overflow && !longList.clip, JSON.stringify(longList));
      await ev(`document.getElementById('ql-view-graph').click()`);
      await waitFor(() => ev(`!!document.getElementById('qg-bar') && document.querySelectorAll('.qg-node').length>100`), 8000);
    }
    await cdp(ws, [['Emulation.clearDeviceMetricsOverride', {}]]);
    await ev(`(() => {const input=document.getElementById('ql-q');input.value='收藏家';input.dispatchEvent(new Event('input',{bubbles:true}));})()`);
    if (!await waitFor(() => ev(`window.__questLine.query==='收藏家' && window.__questLine.qg.L.nodes.length>5 && window.__questLine.qg.L.nodes.length<100`), 10000)) throw new Error('收藏家搜索视图未就绪');
    const searchCollector = await collectorPosition();
    report.check('搜索收藏家时仍按可见任务线居中，不贴最上或最下排', !searchCollector.missing && searchCollector.parents === 5 && searchCollector.delta === 0 && searchCollector.domY === searchCollector.y && searchCollector.overlaps === 0 && searchCollector.arrows && searchCollector.rightOfAll, JSON.stringify(searchCollector));
    // 用户 2026-11-13："出于好奇点完成，前置化学品-4 不起效果" —— 其实标上了，但「隐藏已完成」
    // 立刻收走。现在刚标的前置先留在图上 2 秒（done 样式），之后才收。
    const COLLECTOR = '5c51aac186f77432ea65c552';
    await ev(`(() => {const q=document.getElementById('ql-q'); q.value=''; q.dispatchEvent(new Event('input',{bubbles:true}));})()`);
    await waitFor(() => ev(`document.querySelectorAll('.qg-node').length>100`), 10000);
    await ev(`(() => {const el=document.querySelector('.qg-node[data-id="${COLLECTOR}"]');el.dispatchEvent(new MouseEvent('click',{bubbles:true}));document.getElementById('qg-done').click();})()`);
    const freshSeen = await ev(`(() => {const reqs=window.__questLine.graph.reqs.get('${COLLECTOR}')||[];return {n:reqs.length,seen:reqs.map(r=>{const el=document.querySelector('.qg-node[data-id="'+r+'"]');return !!(el&&el.classList.contains('done'));})};})()`);
    await new Promise(r => setTimeout(r, 2400));
    const freshGone = await ev(`(() => {const reqs=window.__questLine.graph.reqs.get('${COLLECTOR}')||[];return {gone:reqs.map(r=>!document.querySelector('.qg-node[data-id="'+r+'"]'))};})()`);
    report.check('点完成时连带的前置先显示为已完成，2 秒后再按设置收起', freshSeen.n === 5 && freshSeen.seen.every(Boolean) && freshGone.gone.every(Boolean), JSON.stringify({ freshSeen, freshGone }));
    report.check('旧数据/进度模块/新任务线/版本文件全部未改', hash() === baseline, baseline);
    await ev(`document.getElementById('ql-close').click()`);
    const restored = await ev(`(() => {const b=document.getElementById('btn-quests');return {disabled:b.disabled,open:document.getElementById('questline-dialog').open};})()`);
    report.check('关闭任务线后「任务栏」按钮恢复可用', restored.disabled === false && restored.open === false, JSON.stringify(restored));
  } catch (e) { report.check('完整执行真实旧UI验收', false, e.stack || e.message); }
  finally {
    if (app) { const exit = new Promise(resolve => app.proc.exitCode !== null ? resolve() : app.proc.once('exit', resolve)); app.kill(); await exit; }
    prof.cleanup(); report.finish();
  }
}
if (require.main === module) main().catch(e => { console.error(e); process.exitCode = 1; });
