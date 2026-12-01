#!/usr/bin/env node
/**
 * 资料库窗口验收（v2.5）：真开一个窗口，真点每一个页签。
 *
 * 覆盖的回归点：
 *   1) 主窗口顶栏能打开资料库（走 `api.openLibrary`，不是新窗口里的假路由）
 *   2) 10 个页签都在，且**每一个**都能渲染出内容（不是白屏、不是只有表头）
 *   3) 物品页数据真的加载了（表格行数 > 0），搜索能过滤，模式（PVP / PVE / PVPS）切换会改价格
 *      —— PVPS = PVP 赛季，独立跳蚤市场，切过去价格必须变（和常规 PVP 一样就说明抓错了）
 *   4) 页面上不出现明显坏值（undefined / NaN / null ₽ / [object Object]）
 *   5) 顺手留一张截图给人工看：test-artifacts/verify-library.png
 *
 * 用法:
 *   npx electron . --remote-debugging-port=9222 --no-sandbox --disable-gpu
 *   node tools/verify-library.js [--port=9222]
 */
const path = require('path');
const { sleep, targets, evaluate, waitFor, waitForTarget, screenshot } = require('./lib/cdp');
const { createReport } = require('./lib/suite');

const arg = (n, d) => {
  const a = process.argv.find((x) => x.startsWith(`--${n}`));
  return a && a.includes('=') ? a.split('=')[1] : d;
};
const PORT = Number(arg('port', 9222));
const ART = path.join(__dirname, '..', 'test-artifacts');

/** 页面上所有可点元素的文字（页签/按钮都靠它对上，不依赖具体 class 名） */
const TEXTS = `[...document.querySelectorAll('button,a,[role="tab"],li')].map(e => (e.textContent || '').trim()).filter(Boolean)`;
const ROWS = `document.querySelectorAll('table tbody tr').length`;
const BAD = `(function(){const t=document.body.innerText||'';const hits=[];for(const p of ['undefined','NaN','[object Object]','null ₽','Infinity']) if(t.includes(p)) hits.push(p);return hits;})()`;

/** 按可见文字点一个元素（找不到就返回 false） */
const clickByText = (text) => `(function(){
  const want = ${JSON.stringify(text)};
  const els = [...document.querySelectorAll('button,a,[role="tab"],li,div')];
  const hit = els.find(e => (e.textContent || '').trim() === want)
    || els.find(e => (e.textContent || '').trim().startsWith(want) && e.children.length <= 3);
  if (!hit) return false;
  hit.click();
  return true;
})()`;

(async () => {
  const rep = createReport('资料库窗口');

  const list = await targets(PORT).catch(() => []);
  const mapT = list.find((t) => /map\.html/.test(t.url));
  rep.check('主窗口在（先 npm start 或 npx electron .）', !!mapT);
  if (!mapT) { rep.summary(); process.exitCode = 1; return; }

  // 打开资料库
  await evaluate(mapT.webSocketDebuggerUrl, `window.api.openLibrary({})`).catch(() => {});
  const libT = await waitForTarget(PORT, (t) => /library\.html/.test(t.url), 20000);
  rep.check('资料库窗口打开', !!libT, libT ? libT.url : '20s 内没等到 library.html');
  if (!libT) { rep.summary(); process.exitCode = 1; return; }
  const ws = libT.webSocketDebuggerUrl;

  // 数据加载（8MB JSON，给足时间）
  const rows = await waitFor(async () => {
    const n = await evaluate(ws, ROWS).catch(() => 0);
    return Number(n) > 0 ? Number(n) : 0;
  }, 30000);
  rep.check('物品页表格有数据', rows > 0, `${rows} 行`);

  const texts = await evaluate(ws, TEXTS).catch(() => []);
  const joined = (texts || []).join('|');
  const wants = ['物品', '弹药', '防具', '钥匙', '藏身处', '制作', '交换', '倒卖', 'BOSS', 'BTR', '收集', '仪式圈', '特质', '来源'];
  const missing = wants.filter((w) => !joined.includes(w));
  rep.check('14 个页签都在', missing.length === 0, missing.length ? '缺少: ' + missing.join(',') : wants.join('/'));

  const bad = await evaluate(ws, BAD).catch(() => []);
  rep.check('页面无坏值', Array.isArray(bad) && bad.length === 0, (bad || []).join(','));

  // 模式切换：PVP/PVE 价格必须不同
  const priceOf = `(function(){
    const tr = document.querySelector('table tbody tr');
    if (!tr) return null;
    const t = tr.innerText || '';
    const m = t.match(/[0-9][0-9,]{2,}/g);
    return m ? m.join(',') : null;
  })()`;
  const before = await evaluate(ws, priceOf).catch(() => null);
  const switched = await evaluate(ws, clickByText('PVP')).catch(() => false);
  await sleep(600);
  let afterPvp = await evaluate(ws, priceOf).catch(() => null);
  if (switched && afterPvp === before) {
    await evaluate(ws, clickByText('PVE')).catch(() => {});
    await sleep(600);
    afterPvp = await evaluate(ws, priceOf).catch(() => null);
  }
  rep.check('模式切换按钮存在', !!switched);
  rep.check('切换模式后价格会变', !!before && !!afterPvp && before !== afterPvp, `${before} -> ${afterPvp}`);

  // PVPS = PVP 赛季（用户 2026-11-11："给地图软件加上 PVP season 的分类，就叫 PVPS"）。
  // 赛季角色是独立跳蚤市场，价格必须和常规 PVP 不一样 —— 一样就说明抓的还是 regular。
  const pvpsClicked = await evaluate(ws, clickByText('PVPS')).catch(() => false);
  await sleep(600);
  const afterPvps = await evaluate(ws, priceOf).catch(() => null);
  rep.check('PVPS（PVP 赛季）按钮存在', !!pvpsClicked);
  rep.check('切到 PVPS 价格会变（不是常规 PVP 的副本）', !!afterPvps && afterPvps !== before, `${before} -> ${afterPvps}`);
  await evaluate(ws, clickByText('PVP')).catch(() => {}); // 复位，别影响后面的用例
  await sleep(300);

  // 搜索过滤
  // 经济数据（8.5MB）：给"买不到不显示数量"和"检测出什么就搜什么"两处取真实样本用。
  // 必须在下面所有用到它的检查之前声明（const 有 TDZ，挪到后面会 ReferenceError）。
  const dump = require(path.join(__dirname, '..', 'data', 'economy-dump.json'));
  const setQuery = (q) => `(function(){
    const el = document.querySelector('input[type="search"]') || document.querySelector('input[type="text"]') || document.querySelector('input');
    if (!el) return false;
    el.value = ${JSON.stringify(q)};
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    return true;
  })()`;
  const beforeRows = await evaluate(ws, ROWS).catch(() => 0);
  const typed = await evaluate(ws, setQuery('急救')).catch(() => false);
  await sleep(700);
  const afterRows = await evaluate(ws, ROWS).catch(() => 0);
  rep.check('搜索框存在', !!typed);
  rep.check('搜索能过滤（行数变少且 > 0）', afterRows > 0 && afterRows < beforeRows, `${beforeRows} -> ${afterRows}`);
  await evaluate(ws, setQuery('')).catch(() => {});
  await sleep(400);

  // 逐个页签点开：内容区必须有东西
  for (const w of wants) {
    const ok = await evaluate(ws, clickByText(w)).catch(() => false);
    // 「来源」页是版权说明 + 外链；「仪式圈」正常渲染也就是一句话汇总 + 一张小表。
    // 文案精简后这两个页签天然比别的短，单独放宽；其余页签仍要求真实数据量（不靠废话凑字数）。
    const minLen = w === '来源' ? 150 : (w === '仪式圈' ? 120 : 400);
    const readTab = `(function(){
      const t = document.body.innerText || '';
      return { len: t.length, rows: document.querySelectorAll('table tbody tr').length };
    })()`;
    // 数据是异步读的（app:// 协议 fetch + JSON 解析），固定 sleep 偶尔会量到"正在加载数据…"占位
    // —— 表现就是文字只有 90 来字、0 行（BTR 页就因此偶发红过一次）。改成轮询到够长为止，
    // 超时再取一次快照给断言看（真缺数据时仍然是红的，只是不再冤枉）。
    await waitFor(async () => {
      const i = await evaluate(ws, readTab).catch(() => null);
      return i && i.len > minLen ? i : null;
    }, w === '仪式圈' ? 8000 : 5000);
    const info = await evaluate(ws, readTab).catch(() => null);
    const good = ok && info && info.len > minLen;
    rep.check(`页签「${w}」有内容`, good, info ? `文字 ${info.len} 字 / ${info.rows} 行` : '取不到内容');
  }

  // ---------------------------------------------------------------- 钥匙详情的信息顺序
  // 用户原话（2026-11-11）："资料库「钥匙」界面下的钥匙，先显示获取方式，再显示用途，
  // 再显示商人需求，最后是价格"。这里按渲染出来的 <h4> 顺序验，不看源码。
  const keysTab = await evaluate(ws, clickByText('钥匙')).catch(() => false);
  await sleep(900);
  const opened = await evaluate(ws, `(function(){
    const tr = document.querySelector('table tbody tr[data-idx]');
    if (!tr) return false;
    tr.click();
    return true;
  })()`).catch(() => false);
  const heads = await waitFor(async () => {
    const h = await evaluate(ws,
      `[...document.querySelectorAll('#detail .detail-body h4')].map(function (e) { return (e.textContent || '').trim(); })`,
    ).catch(() => null);
    return Array.isArray(h) && h.length ? h : null;
  }, 8000, 300);
  rep.check('钥匙页能点开详情（详情里有小标题）', !!keysTab && !!opened && !!heads,
    heads ? heads.join(' → ') : '没等到 #detail 里的 h4');
  const iGet = (heads || []).findIndex((h) => h.startsWith('获取方式'));
  const iUse = (heads || []).findIndex((h) => h.startsWith('用途'));
  const iNeed = (heads || []).findIndex((h) => h.startsWith('商人需求'));
  rep.check('钥匙详情顺序：获取方式 → 用途 → 商人需求',
    iGet >= 0 && iUse > iGet && iNeed > iUse, `获取 ${iGet} / 用途 ${iUse} / 商人需求 ${iNeed}`);
  const iFlea = (heads || []).findIndex((h) => h.startsWith('跳蚤市场'));
  const iSell = (heads || []).findIndex((h) => h.startsWith('各商人收购价'));
  rep.check('价格排在最后（跳蚤市场 / 各商人收购价都在上面三块之后）',
    iFlea > iNeed && iSell > iFlea, `跳蚤 ${iFlea} / 收购 ${iSell}`);

  // 只能随缘摸的钥匙：不列点位，写「随缘摸出」（用户 2026-11-11：
  // "只能随机战利品堆摸的钥匙就别标记了，写个'随缘摸出'得了"）。
  // 当前这把样本（"白鲸"餐厅经理办公室钥匙）正好就是 —— 它只出现在街区那 5 个随机战利品堆里。
  const chanceNote = await evaluate(ws, `(function(){
    const el = document.getElementById('detail');
    if (!el) return null;
    const t = el.innerText || '';
    return { hasChance: t.indexOf('随缘摸出') >= 0,
             hasSpawnHead: t.indexOf('地图内刷新点') >= 0,
             rows: el.querySelectorAll('table.mini-table tr').length };
  })()`).catch(() => null);
  rep.check('只能随缘摸的钥匙：详情里写「随缘摸出」，不列假点位',
    !!chanceNote && chanceNote.hasChance && chanceNote.hasSpawnHead,
    chanceNote ? JSON.stringify(chanceNote) : '取不到');

  // 钥匙详情的「打开中文 Wiki」（用户："也加一个打开中午wiki的按钮" = 中文 wiki）。
  // 物品详情一直有，钥匙漏了；这里验它真在、真指向当前这把钥匙的 /item/<id>。
  const keyWiki = await evaluate(ws, `(function(){
    const b = document.querySelector('#detail [data-act="open-url"]');
    if (!b) return { missing: true };
    const id = (document.querySelector('#detail .detail-sub.mono') || {}).textContent || '';
    return { text: (b.textContent || '').trim(), url: b.getAttribute('data-url') || '', id: id.trim() };
  })()`).catch(() => null);
  rep.check('钥匙详情有「打开中文 Wiki」按钮，且指向这把钥匙的 /item/<id>',
    !!keyWiki && !keyWiki.missing && keyWiki.text === '打开中文 Wiki'
      && !!keyWiki.id && keyWiki.url === 'https://www.eftarkov.com/item/' + keyWiki.id,
    keyWiki ? `${keyWiki.text} -> ${keyWiki.url}` : '取不到');

  // ---------------------------------------------------------------- 钥匙只在「钥匙」页
  // 用户原话（2026-11-11）："钥匙信息窗口的「在资料库打开」，ocr查询钥匙，应该直接跳到
  // 资料库的「钥匙」那一部分，顺便，把所有钥匙类物品全部从「物品」移除，只留在「钥匙」"。
  // 拿当前选中的这把钥匙当样本（名字 + id 都从详情里读，不写死数据）。
  const keySample = await evaluate(ws, `(function(){
    const name = (document.querySelector('#detail .detail-name') || {}).textContent || '';
    const id = (document.querySelector('#detail .detail-sub.mono') || {}).textContent || '';
    return { name: name.trim(), id: id.trim() };
  })()`).catch(() => null);
  rep.check('拿到一把钥匙的名字和 id（下面三件事都拿它当样本）',
    !!(keySample && keySample.name && keySample.id), JSON.stringify(keySample));

  if (keySample && keySample.name) {
    // 1) 物品页搜这把钥匙的名字 -> 一条都不该有
    await evaluate(ws, clickByText('物品')).catch(() => {});
    await sleep(700);
    await evaluate(ws, setQuery(keySample.name)).catch(() => {});
    // 物品页要过滤 5498 条：固定 sleep 偶尔会量到"表格已清空、空行还没画上"的中间态（这条偶发红过一次），
    // 改成轮询等空行文字出现，再取一次快照交给断言。
    const readItems = `(function(){
      return { rows: document.querySelectorAll('table tbody tr[data-idx]').length,
               empty: ((document.querySelector('table tbody tr.empty-row') || {}).innerText || '').trim(),
               text: (document.body.innerText || '') };
    })()`;
    await waitFor(async () => {
      const s = await evaluate(ws, readItems).catch(() => null);
      return !!s && s.rows === 0 && /没有匹配的物品/.test(s.empty);
    }, 8000);
    const itemsHit = await evaluate(ws, readItems).catch(() => null);
    rep.check('「物品」页搜这把钥匙的名字 -> 0 行（钥匙不再出现在物品里）',
      !!itemsHit && itemsHit.rows === 0, itemsHit ? `${itemsHit.rows} 行` : '取不到');
    rep.check('空列表有指路提示（指向「钥匙」页，不然"搜不到"看着像坏了）',
      !!itemsHit && /钥匙/.test(itemsHit.empty) && /没有匹配的物品/.test(itemsHit.empty),
      itemsHit ? (itemsHit.empty || '（空行里没有文字）').slice(0, 70) : '取不到');

    // 2) 钥匙页搜同一个名字 -> 至少 1 行（搜索词还留着，正好一起验了）
    await evaluate(ws, clickByText('钥匙')).catch(() => {});
    await sleep(900);
    const keysHit = await evaluate(ws, `(function(){
      const rows = [...document.querySelectorAll('table tbody tr[data-idx]')];
      return { rows: rows.length, first: rows.length ? (rows[0].innerText || '').split('\\n')[0].trim() : '' };
    })()`).catch(() => null);
    rep.check('「钥匙」页搜同一个名字 -> 至少 1 行（钥匙只留在这儿）',
      !!keysHit && keysHit.rows >= 1, keysHit ? `${keysHit.rows} 行，第一条：${keysHit.first}` : '取不到');

    // 3) 走 OCR 那条路：openLibrary({ tab:'keys', id }) -> 落到钥匙页并选中这一把，
    //    且搜索框被清空（上一轮的搜索词会把目标行过滤掉，看着像跳错了页）
    if (keySample.id) {
      await evaluate(ws, `window.api.openLibrary({ tab: 'keys', id: ${JSON.stringify(keySample.id)} })`).catch(() => {});
      await sleep(1300);
      const landed = await evaluate(ws, `(function(){
        const active = document.querySelector('#tabs button.tab.active');
        const name = (document.querySelector('#detail .detail-name') || {}).textContent || '';
        const q = document.getElementById('q');
        return { tab: active ? active.textContent.trim() : '', name: name.trim(), q: q ? q.value : '' };
      })()`).catch(() => null);
      rep.check('openLibrary({tab:"keys", id}) -> 落到「钥匙」页并选中这一把',
        !!landed && landed.tab.indexOf('钥匙') >= 0 && landed.name === keySample.name,
        JSON.stringify(landed));
      rep.check('跳转时把搜索框清空（不然目标行会被上一轮的搜索词过滤掉）',
        !!landed && landed.q === '', landed ? JSON.stringify(landed.q) : '取不到');

      // 3b) 带搜索词的那种 —— OCR 浮窗点「搜」走的就是这条（q 原样进搜索框）：
      //     用户原话"点击搜按钮之后没有把检测出的字扔进钥匙里面搜索"，
      //     所以除了落到钥匙页、选中这一把，搜索框里也得有字、列表要跟着筛。
      //     注意这里传的 q 就是 keySample.name（"检测出的字恰好等于钥匙名"那种情况），
      //     真正的规则见 3c：q 永远等于**检测出的字**，不是物品全名。
      await evaluate(ws, `window.api.openLibrary({ tab: 'keys', id: ${JSON.stringify(keySample.id)}, q: ${JSON.stringify(keySample.name)} })`).catch(() => {});
      await sleep(1300);
      const landedQ = await evaluate(ws, `(function(){
        const active = document.querySelector('#tabs button.tab.active');
        const name = (document.querySelector('#detail .detail-name') || {}).textContent || '';
        const q = document.getElementById('q');
        return { tab: active ? active.textContent.trim() : '', name: name.trim(),
                 q: q ? q.value : '', rows: document.querySelectorAll('table tbody tr[data-idx]').length };
      })()`).catch(() => null);
      rep.check('带搜索词跳转（OCR 浮窗那条路）：搜索框里是这把钥匙的名字，列表筛出它',
        !!landedQ && landedQ.tab.indexOf('钥匙') >= 0 && landedQ.q === keySample.name
          && landedQ.rows >= 1 && landedQ.name === keySample.name,
        JSON.stringify(landedQ));

      // 3c) 用户报的那个场景（2026-11-11）："检测出是什么字就搜索什么 —— 检测海关 Tarcone
      //     主管办公室钥匙后半段，办公室钥匙，应该只搜索办公室钥匙"。
      //     OCR 只截到「办公室钥匙」时，认出来的第一件是 17 把里排第一的 Tarcone 那把；
      //     点「搜」**搜索框必须是「办公室钥匙」**（列表筛出多把），同时仍选中认到的那把。
      //     之前填的是物品全名 —— 列表只剩一行，等于替用户挑了物品。
      const tarcone = (dump.keys || []).find((k) => /Tarcone/.test(k.name));
      if (tarcone) {
        await evaluate(ws, `window.api.openLibrary({ tab: 'keys', id: ${JSON.stringify(tarcone.id)}, q: '办公室钥匙' })`).catch(() => {});
        await sleep(1300);
        const byWord = await evaluate(ws, `(function(){
          const q = document.getElementById('q');
          const name = (document.querySelector('#detail .detail-name') || {}).textContent || '';
          return { q: q ? q.value : '', name: name.trim(),
                   rows: document.querySelectorAll('table tbody tr[data-idx]').length };
        })()`).catch(() => null);
        rep.check('搜「办公室钥匙」：搜索框就是检测出的这几个字，列表筛出多把（不是只剩认到的那一把）',
          !!byWord && byWord.q === '办公室钥匙' && byWord.rows > 1, JSON.stringify(byWord));
        rep.check('同时仍选中认到的那把（海关 Tarcone 主管办公室钥匙）',
          !!byWord && byWord.name === tarcone.name,
          byWord ? `${byWord.name}（期望 ${tarcone.name}）` : '取不到');
      }
    }
  }

  // ---- 在卖（跳蚤挂单数）：用户要求"能不能查询跳蚤内有几个在卖？放资料库里就好，
  //      不能买的不显示数量" —— 数据本来就有（p.<mode>.offers），这里验它真显示出来了。
  const readOffersCol = (limit) => `(function(){
    const ths = [...document.querySelectorAll('table thead th')];
    const idx = ths.findIndex(t => (t.textContent || '').trim().indexOf('在卖') === 0);
    if (idx < 0) return { idx: -1, header: ths.map(t => (t.textContent || '').trim()).join(' | ') };
    const rows = [...document.querySelectorAll('table tbody tr[data-idx]')].slice(0, ${limit || 20});
    const vals = rows.map(tr => ((tr.children[idx] || {}).innerText || '').trim());
    return {
      idx: idx, header: ths[idx].textContent.trim(), rows: rows.length,
      nums: vals.filter(v => /^[0-9,]+$/.test(v)).length,
      dashes: vals.filter(v => v === '—').length,
      sample: vals.slice(0, 6),
      title: ths[idx].getAttribute('title') || '',
    };
  })()`;

  await evaluate(ws, clickByText('物品')).catch(() => {});
  await sleep(500);
  await evaluate(ws, setQuery('')).catch(() => {});
  await waitFor(async () => (await evaluate(ws, ROWS).catch(() => 0)) > 10, 8000);
  const itemOffers = await evaluate(ws, readOffersCol(20)).catch(() => null);
  rep.check('物品页有「在卖」这一列（表头带悬停说明）',
    !!itemOffers && itemOffers.idx >= 0 && !!itemOffers.title,
    itemOffers ? (itemOffers.idx >= 0 ? itemOffers.title : itemOffers.header) : '取不到');
  rep.check('物品页「在卖」列里真有数字（不是一排破折号）',
    !!itemOffers && itemOffers.nums >= 10,
    itemOffers ? `前 ${itemOffers.rows} 行里 ${itemOffers.nums} 个数字 / ${itemOffers.dashes} 个破折号：${(itemOffers.sample || []).join(',')}` : '取不到');
  // 多了一列最容易挤坏版面，留一张给人工看（钥匙页那张在最后）
  await screenshot(ws, path.join(ART, 'verify-library-items.png')).then(
    () => {},
    () => {},
  );

  // 买不到的（noFlea）一件都不许显示数字。两个样本：
  //   卢布                     —— 压根没有挂单数据
  //   一件纯弹药（types 带 noFlea，上游却给了 offers 残留数字）—— 从 dump 里现找，不写死名字。
  // 注意别拿"弹药包"（ammoBox）当样本：那个**能**在跳蚤交易，显示数字是对的（踩过一次）。
  const noFleaSample = (dump.items || []).find((x) => ((x.types || []).indexOf('noFlea') >= 0)
    && (x.types || []).indexOf('ammo') >= 0
    && x.p && x.p.regular && typeof x.p.regular.offers === 'number');
  const samples = [{ q: '卢布', label: '卢布', upstream: null }];
  if (noFleaSample) {
    // 按 id 搜：名字搜出来可能是好几条（M855 / M855A1），id 一定唯一
    samples.push({ q: noFleaSample.id, label: noFleaSample.name, upstream: noFleaSample.p.regular.offers });
  }
  rep.check('找到一个"上游有挂单数但买不到"的样本（noFlea 优先这条才有东西可验）',
    !!noFleaSample, noFleaSample ? `${noFleaSample.name}（上游 ${noFleaSample.p.regular.offers} 个挂单）` : '数据里没有这种样本');

  for (const sample of samples) {
    await evaluate(ws, setQuery(sample.q)).catch(() => {});
    await waitFor(async () => (await evaluate(ws, ROWS).catch(() => 0)) > 0, 6000);
    await sleep(400);
    const row = await evaluate(ws, `(function(){
      const ths = [...document.querySelectorAll('table thead th')];
      const idx = ths.findIndex(t => (t.textContent || '').trim().indexOf('在卖') === 0);
      const tr = document.querySelector('table tbody tr[data-idx]');
      if (!tr || idx < 0) return null;
      return { name: ((tr.children[1] || {}).innerText || '').trim().split('\\n')[0],
               offers: ((tr.children[idx] || {}).innerText || '').trim() };
    })()`).catch(() => null);
    rep.check(`买不到的「${sample.label}」不显示数量（单元格是破折号）`,
      !!row && row.offers === '—',
      row ? `${row.name} -> ${JSON.stringify(row.offers)}${sample.upstream != null ? `（上游其实给了 ${sample.upstream}）` : ''}` : '取不到');
  }

  // 钥匙页同样有这一列（215/259 把钥匙有挂单数，不该一排破折号）
  await evaluate(ws, setQuery('')).catch(() => {});
  await evaluate(ws, clickByText('钥匙')).catch(() => {});
  await waitFor(async () => (await evaluate(ws, ROWS).catch(() => 0)) > 10, 8000);
  const keyOffers = await evaluate(ws, readOffersCol(20)).catch(() => null);
  rep.check('钥匙页也有「在卖」列，且大部分是数字',
    !!keyOffers && keyOffers.idx >= 0 && keyOffers.nums >= 10,
    keyOffers ? `前 ${keyOffers.rows} 行：${keyOffers.nums} 个数字 / ${keyOffers.dashes} 个破折号` : '取不到');

  // ---- 顶栏「刷新」：数据时间右边的手动刷新（用户要求"这样可以手动获取最新的数据"）。
  //      只验位置和通道，不真点 —— 真点会去下 8.5MB，套件里不该联网。
  const refreshBtn = await evaluate(ws, `(function(){
    const b = document.getElementById('data-refresh');
    const t = document.getElementById('data-time');
    if (!b || !t) return { missing: true };
    const rb = b.getBoundingClientRect(), rt = t.getBoundingClientRect();
    return {
      text: (b.textContent || '').trim(),
      title: b.getAttribute('title') || '',
      rightOfTime: rb.left >= rt.right - 2,
      sameRow: Math.abs((rb.top + rb.height / 2) - (rt.top + rt.height / 2)) < 12,
      visible: rb.width > 0 && rb.height > 0,
      api: typeof (window.api && window.api.refreshData),
    };
  })()`).catch(() => null);
  rep.check('顶栏有「刷新」按钮，紧挨着数据时间右边（同一行）',
    !!refreshBtn && refreshBtn.visible && refreshBtn.rightOfTime && refreshBtn.sameRow,
    refreshBtn ? JSON.stringify(refreshBtn) : '取不到');
  rep.check('刷新走的是主进程那条通道（api.refreshData 是个函数），且按钮有悬停说明',
    !!refreshBtn && refreshBtn.api === 'function' && /跳蚤价/.test(refreshBtn.title || ''),
    refreshBtn ? `${refreshBtn.api} / ${refreshBtn.title}` : '取不到');

  await screenshot(ws, path.join(ART, 'verify-library.png')).then(
    (p) => rep.check('截图已保存', true, p),
    (e) => rep.check('截图已保存', false, String(e.message).slice(0, 120)),
  );

  rep.summary();
  process.exitCode = rep.failed.length ? 1 : 0;
})();
